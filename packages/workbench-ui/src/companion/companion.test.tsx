// @vitest-environment happy-dom
// Comprehensive Companion v2.0 UI integration tests:
// CompanionAvatar SVG engine, Unified Marketplace (fuzzy search, categories, icons, preflight/conflict, install, export, drag-drop),
// Plans All/Workbench/Companion source filter, Companion list, right sidebar panel,
// Outbox & silent reconnect grace, CompanionStream virtualizer & published progress, and Settings registry boundaries.
import type { CompanionLocalDraft, CompanionOutboxItem } from "@ramulus/client";
import { createHostStore } from "@ramulus/client";
import { COMPANION_ACCESSORIES, COMPANION_SPECIES } from "@ramulus/companion";
import {
  CompanionPublicMessage,
  type CompanionStreamPhase,
  type CompanionTurn,
  DEFAULT_COMPANION_APPEARANCE,
  DEFAULT_COMPANION_PERSONA,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { plansDestination } from "../destinations/plans.tsx";
import { createFixtureClient, createFixtureState, type FixtureClient } from "../fixtures/index.ts";
import { HostProvider, useHostTree } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import { isSettingPageId, searchSettings } from "../settings/registry.ts";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { createGroup } from "../state/layout.ts";
import { defaultShortcutPrefs, setShortcutChords } from "../state/shortcuts.ts";
import { createUiStore, UiContext, useUi } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { compactActivity } from "./CompanionActivityLabel.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionCapabilitiesView } from "./CompanionCapabilitiesView.tsx";
import { CompanionComposer } from "./CompanionComposer.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { CompanionList } from "./CompanionList.tsx";
import { CompanionMattersView, matterBody } from "./CompanionMattersView.tsx";
import { CompanionPanel } from "./CompanionPanel.tsx";
import { CompanionPatBubble } from "./CompanionPatBubble.tsx";
import { CompanionSettingsView } from "./CompanionSettingsView.tsx";
import { CompanionStream } from "./CompanionStream.tsx";
import { CompanionTalkCapsule } from "./CompanionTalkCapsule.tsx";
import { CompanionTurnDetailView } from "./CompanionTurnDetailView.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { createTailMotion } from "./companion-tail-motion.ts";
import { normalizeCompanionTraceEntries } from "./companion-trace.ts";
import {
  companionOpening,
  companionProgressLabel,
  companionReplyKey,
  findCompanionMessageMatches,
} from "./companion-transcript.ts";
import {
  foregroundCompanionTurn,
  resolveCompanionDisplayStatus,
  resolveForegroundPhase,
  turnActionKey,
  workerDisplayStatus,
} from "./display-status.ts";
import { MobileCompanionHeader } from "./MobileCompanionHeader.tsx";
import {
  useCompanionActions,
  useCompanionPendingQuestions,
  useCompanionStream,
  useCompanionVoice,
} from "./use-companion.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  while (disposers.length) disposers.pop()?.();
});

function mountWithShell(
  renderBody: (ctx: {
    host: ReturnType<typeof createHostStore>;
    ui: ReturnType<typeof createUiStore>;
    api: ShellApi;
  }) => ReactNode,
  locale: "en" | "zh-CN" = "zh-CN",
  prepare?: (fixture: FixtureClient) => void,
) {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  prepare?.(fixture);
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ prefs: { ...s.prefs, locale }, companionPreviewAccepted: true }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();
  const openSettings = vi.fn();
  const openExternal = vi.fn();

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web", openExternal },
      actions: {
        newAgent: vi.fn(),
        addWorkspace: vi.fn(),
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go,
      openTab,
      setRtab,
      setRight,
      openSettings,
      activeKey: () => "plans:overview",
      group: () => createGroup([]),
      dests: { workbench: {}, companion: companionDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <FormTierContext.Provider value="wide">{renderBody({ host, ui, api })}</FormTierContext.Provider>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  disposers.push(() => {
    utils.unmount();
    host.stop();
    fixture.dispose();
  });

  return { ...utils, host, ui, fixture, go, openTab, openExternal, setRight, setRtab, openSettings };
}

it("localizes the default opening without replacing custom greetings or addressing renamed companions as Ramulus", () => {
  const { name, greeting, tone } = DEFAULT_COMPANION_PERSONA;
  expect(companionOpening("en", name, greeting, tone)).toEqual({
    greeting: "Hi, I'm Ramulus. Tell me what you'd like to do whenever you're ready.",
    tone: "Brief, warm",
  });
  expect(companionOpening("zh-TW", name, greeting, "Custom")).toMatchObject({ tone: "Custom" });
  expect(companionOpening("en", "Mimi", greeting, tone).greeting).toBeUndefined();
  expect(companionOpening("en", name, "你好呀", "亲切")).toEqual({ greeting: "你好呀", tone: "亲切" });
});

it("keeps capability selection local to the open Companion", async () => {
  const ctx = mountWithShell(() => <CompanionCapabilitiesView />);

  await screen.findByRole("heading", { name: "能力" });
  const playwright = await screen.findByRole("switch", { name: "playwright" });
  expect(playwright.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(playwright);
  await waitFor(() => {
    expect(
      ctx.host
        .getState()
        .companionConfigs?.["companion-ramulus"]?.libraryBindings.find(
          (binding) => binding.entryId === "lib-mcp-playwright",
        )?.mode,
    ).toBe("disable");
  });

  fireEvent.click(screen.getByRole("switch", { name: "playwright" }));
  await waitFor(() => {
    expect(
      ctx.host
        .getState()
        .companionConfigs?.["companion-ramulus"]?.libraryBindings.find(
          (binding) => binding.entryId === "lib-mcp-playwright",
        )?.mode,
    ).toBe("enable");
  });

  const row = screen.getByRole("switch", { name: "playwright" }).closest(".companion-capability-item");
  expect(row).not.toBeNull();
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "默认" }));
  await waitFor(() => {
    expect(
      ctx.host
        .getState()
        .companionConfigs?.["companion-ramulus"]?.libraryBindings.some(
          (binding) => binding.entryId === "lib-mcp-playwright",
        ),
    ).toBe(false);
  });
});

describe("Companion hidden subscriptions", () => {
  it("pauses derived Companion listeners while a keep-alive panel is hidden", async () => {
    let setHidden: ((value: boolean) => void) | null = null;
    function ProbeContent() {
      const { questions } = useCompanionPendingQuestions("companion-ramulus");
      return <output data-testid="pending-count">{questions.length}</output>;
    }
    function Probe() {
      const [hidden, updateHidden] = useState(true);
      setHidden = updateHidden;
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <ProbeContent />
        </TabVisibilityContext.Provider>
      );
    }

    const { host } = mountWithShell(() => <Probe />);
    const subscribe = vi.spyOn(host, "subscribeCompanion");
    await waitFor(() => expect(screen.getByTestId("pending-count").textContent).toBe("0"));
    expect(subscribe).not.toHaveBeenCalled();

    act(() => setHidden?.(false));
    await waitFor(() => expect(subscribe).toHaveBeenCalledWith("companion-ramulus", expect.any(Function), false));
  });
});

describe("Companion note ownership", () => {
  it("keeps the body, including user dividers, and removes only the generated header", () => {
    const body = "# One\n\n---\n\nTwo\n";
    expect(matterBody(`---\nid: "1"\nslug: "a"\ntitle: "Original"\n---\n\n${body}`)).toBe(body);
    expect(matterBody(body)).toBe(body);
  });

  it("keeps an edit pinned across both kinds of navigation, without retargeting the talk draft", async () => {
    const { ui, host, container } = mountWithShell(() => <CompanionMattersView />);
    ui.getState().set(() => ({
      dest: "companion",
      companionView: "matters",
      companionTalkTargets: { "companion-ramulus": "release-readiness" },
    }));
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const edit = await screen.findByRole("button", { name: "编辑" }, { timeout: 5000 });
    const update = vi.spyOn(host, "command");
    fireEvent.click(edit);
    const area = () => container.querySelector<HTMLTextAreaElement>(".companion-note-editor textarea");
    const choices = () => container.querySelectorAll<HTMLButtonElement>(".companion-matter-item");
    expect(choices()[0]?.querySelector('.companion-work-avatar[data-status="active"] .companion-avatar')).toBeTruthy();
    expect(
      choices()[1]?.querySelector(
        '.companion-work-avatar[data-status="blocked"] .companion-avatar[data-state="waiting"]',
      ),
    ).toBeTruthy();
    fireEvent.change(area()!, { target: { value: "Only for A" } });
    fireEvent.click(choices()[0]!);
    expect(area()?.value).toBe("Only for A");
    fireEvent.click(choices()[1]!);
    expect(area()).toBeNull();
    expect(ui.getState().companionTalkTargets["companion-ramulus"]).toBe("release-readiness");
    expect(update).not.toHaveBeenCalledWith("companion.matter.update", expect.anything(), expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(area()).toBeNull();
    await act(async () => ui.getState().set(() => ({ matterPreview: { "companion-ramulus": "release-readiness" } })));
    await waitFor(() => expect(area()?.value).toBe("Only for A"));
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(container.querySelector(".companion-matter-md-box")?.textContent).toContain("Only for A"),
    );
    const writes = update.mock.calls.filter(([type]) => type === "companion.matter.update");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[1]).toMatchObject({
      matterId: host.getState().companionMatters?.["companion-ramulus"]?.find((m) => m.slug === "release-readiness")
        ?.matterId,
      notes: "Only for A",
      expectedVersion: expect.any(String),
    });
  });
});

describe("Companion executor settings", () => {
  it("uses a Host pin for inherited roles without materializing a Companion override", async () => {
    const { host } = mountWithShell(
      () => <CompanionSettingsView />,
      "en",
      (fixture) => {
        const snapshot = fixture.snapshot;
        fixture.snapshot = async (...args) => {
          const snap = await snapshot(...args);
          snap.host.compatibility = {
            protocol: 1,
            minClientProtocol: 1,
            features: ["preferences-v1", "companion-model-pins-v1"],
          };
          return snap;
        };
      },
    );
    const worker = await screen.findByRole("group", { name: "New matters executor" });
    await within(worker).findByRole("button", { name: /GPT-5-Codex/ });
    await act(async () => {
      await host.client.patchPreferences?.({
        version: 1,
        updatedAt: 1,
        data: {
          composer: { executorDefaults: { codex: { model: "gpt-5", effort: "high", fast: false, updatedAt: 1 } } },
        },
      });
    });
    await waitFor(() => expect(worker.querySelector(".chip.model .mn")?.textContent).toBe("GPT-5"));
    expect(within(worker).queryByRole("button", { name: "Use defaults" })).toBeNull();
    expect(host.getState().companionConfigs?.["companion-ramulus"]?.workerExec.mode).toBe("inherit");
    await act(async () => {
      await host.client.patchPreferences?.({ version: 1, updatedAt: 2, data: { composer: { executorDefaults: {} } } });
    });
    await waitFor(() => expect(worker.querySelector(".chip.model .mn")?.textContent).toBe("GPT-5-Codex"));
  });

  it("saves a worker model independently and restores its inherited selection", async () => {
    const { host } = mountWithShell(() => <CompanionSettingsView />, "en");
    const worker = await screen.findByRole("group", { name: "New matters executor" });
    const model = await within(worker).findByRole("button", { name: /GPT-5-Codex/ });
    await waitFor(() => expect(model.matches(":disabled")).toBe(false));
    fireEvent.click(model);
    fireEvent.click(await screen.findByRole("button", { name: /^Switch model/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^GPT-5 gpt-5$/i }));
    const config = () => host.getState().companionConfigs?.["companion-ramulus"];
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "override", executor: "codex", model: "gpt-5" }),
    );
    expect(config()?.mainExec.mode).toBe("inherit");
    expect(host.getState().companionDefaults?.workerModel).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    const reset = within(worker).getByRole("button", { name: "Use defaults" });
    await waitFor(() => expect(reset.matches(":disabled")).toBe(false));
    fireEvent.click(reset);
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "inherit", executor: null, model: null, effort: null }),
    );
    expect(within(worker).getByRole("button", { name: /GPT-5-Codex/ })).toBeTruthy();
  });
});

describe("CompanionAvatar layered SVG engine", () => {
  it("renders animated head SVG for Ramulus by default and across all 17 animal species with colorways and accessories", () => {
    const { container, rerender } = render(
      <CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="idle" size={64} />,
    );
    expect(container.querySelector(".companion-avatar.is-svg")?.getAttribute("data-species")).toBe("ramulus");
    expect(container.querySelector("svg.companion-svg")).not.toBeNull();

    for (const species of COMPANION_SPECIES) {
      rerender(
        <CompanionAvatar
          appearance={{
            ...DEFAULT_COMPANION_APPEARANCE,
            speciesId: species.id,
            colorwayId: species.colorways[1]?.id ?? species.defaultColorwayId,
            accessoryId: COMPANION_ACCESSORIES[2]?.id ?? "tangerine",
          }}
          state="wave"
          size={80}
          glow
        />,
      );
      const svg = container.querySelector("svg.companion-svg");
      expect(svg).not.toBeNull();
      expect(container.querySelector(".companion-avatar.is-svg")?.getAttribute("data-species")).toBe(species.id);
    }
  });
});

it("reveals results once for the same live delegation, never on history or a failed handoff", () => {
  const task = createFixtureState().companionDelegations["companion-ramulus"]!.find((d) => d.status === "completed")!;
  const original = Element.prototype.animate;
  const animated: string[] = [];
  Element.prototype.animate = function () {
    if (this instanceof HTMLElement && this.closest(".companion-del-card")) animated.push(this.className);
    return { cancel: () => {}, finished: Promise.resolve() } as unknown as Animation;
  };
  try {
    function Card() {
      const [status, setStatus] = useState(task.status);
      return (
        <>
          {(["running", "failed", "completed"] as const).map((next) => (
            <button type="button" key={next} onClick={() => setStatus(next)}>
              {next}
            </button>
          ))}
          <CompanionDelegationCard
            currentCompanionId="companion-ramulus"
            delegation={status === "completed" ? task : { ...task, status, resultSummary: null, resultArtifacts: [] }}
          />
        </>
      );
    }
    mountWithShell(() => <Card />);
    const change = (label: string) => fireEvent.click(screen.getByRole("button", { name: label }));
    expect(animated).toEqual([]);
    change("running");
    change("failed");
    expect(animated).toEqual([]);
    change("running");
    change("completed");
    expect(animated.filter((name) => name === "companion-del-result")).toHaveLength(1);
    expect(animated.filter((name) => name === "companion-del-artifacts")).toHaveLength(1);
    expect(animated.some((name) => name.includes("companion-avatar"))).toBe(true);
  } finally {
    Element.prototype.animate = original;
  }
});

it("keeps the owner's portrait while each task follows its own state", () => {
  const companion = {
    companionId: "companion-owl",
    appearance: { ...DEFAULT_COMPANION_APPEARANCE, speciesId: "owl", colorwayId: "pinecone" },
  };
  const { container, rerender } = render(<CompanionWorkAvatar companion={companion} status="failed" />);
  const portrait = () => container.querySelector('.companion-avatar[data-species="owl"]');
  expect(portrait()?.getAttribute("data-state")).toBe("failed");
  rerender(<CompanionWorkAvatar companion={companion} status="unreported" />);
  expect(portrait()?.getAttribute("data-state")).toBe("waiting");
  expect(container.querySelector(".companion-work-done")).toBeNull();
  rerender(<CompanionWorkAvatar companion={companion} status="idle" />);
  expect(portrait()?.getAttribute("data-state")).toBe("idle");
  expect(container.querySelector(".companion-work-done")).toBeTruthy();
});

describe("Plans destination All / Workbench / Companion source filter", () => {
  it("renders Companion schedules and filters between All, Workbench, and Companion cleanly", async () => {
    // Load the lazy Plans module before mounting the source-filter interaction.
    await import("../destinations/plans-views.tsx");
    const SidebarBody = plansDestination.SidebarBody;
    const OverviewRender = plansDestination.tabs?.Render;
    if (!SidebarBody || !OverviewRender) throw new Error("Expected plansDestination views");

    const ctx = mountWithShell(
      () => (
        <div>
          <aside data-testid="plans-sidebar">
            <SidebarBody />
          </aside>
          <main data-testid="plans-main">
            <OverviewRender tabKey="plans:overview" paneId="p1" />
          </main>
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().schedules.length).toBeGreaterThanOrEqual(2));
    const main = screen.getByTestId("plans-main");
    await waitFor(() => expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy());
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();

    // Filter to Companion only
    fireEvent.click(within(main).getByRole("button", { name: "伙伴" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("companion");
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
    expect(within(main).queryByText("夜间主分支回归巡检")).toBeNull();

    // Filter to Workbench only
    fireEvent.click(within(main).getByRole("button", { name: "工作台" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("workbench");
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).queryByText("Ramulus 每日晨报简报")).toBeNull();

    // Reset to All
    fireEvent.click(within(main).getByRole("button", { name: "全部" }));
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
  });
});

describe("Companion status, list, header, right sidebar panel & Settings search anchors", () => {
  it("keeps the foreground chat ahead of workers and new queue entries", () => {
    const active: CompanionTurn = {
      companionId: "one",
      turnId: "a",
      sourceKind: "chat",
      priority: "P0",
      status: "running",
      startedAt: 11,
      queuedAt: 10,
      endedAt: null,
      activeTool: "read",
      toolCount: 1,
      inputPreview: "",
      publicDelivery: null,
      silenceReason: null,
      nativeSessionId: null,
      executor: null,
      model: null,
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: null,
      runtimeRevision: null,
      sessionResetReason: null,
      error: null,
      traceRelPath: null,
    };
    const worker: CompanionTurn = { ...active, turnId: "worker", sourceKind: "internal_wake", priority: "P3" };
    const queued: CompanionTurn = { ...active, turnId: "b", queuedAt: 20, status: "queued", startedAt: null };
    const queue = [{ ...queued, turnId: "c", queuedAt: 21 }, worker, queued];
    expect(foregroundCompanionTurn([...queue, active])).toBe(active);
    const answer = CompanionPublicMessage.parse({
      companionId: active.companionId,
      turnId: active.turnId,
      messageId: "reply-1",
      seq: 1,
      hostId: "local",
      role: "companion",
      intent: "answer",
      sourceKind: "chat",
      sourceLabel: null,
      matterId: null,
      text: "First result",
      createdAt: 12,
    });
    const second = { ...answer, messageId: "reply-2", seq: 2 };
    const question = { ...second, intent: "question" as const };
    expect(foregroundCompanionTurn([...queue, active], [answer, second])).toBe(active);
    expect(companionReplyKey(active.turnId, [answer])).toBe(answer.messageId);
    expect(companionReplyKey(active.turnId, [answer, second])).toBe(second.messageId);
    expect(foregroundCompanionTurn([...queue, active], [answer, question])).toBe(queued);
    expect(foregroundCompanionTurn([active], [question])).toBeNull();
    expect(foregroundCompanionTurn([active], [{ ...question, turnId: worker.turnId }])).toBe(active);
    expect(foregroundCompanionTurn([{ ...active, status: "cancelled" }], [answer])).toBeNull();
    expect(foregroundCompanionTurn(queue)).toBe(queued);
    expect(foregroundCompanionTurn([worker, { ...active, status: "completed" }])).toBeNull();
    const signal: CompanionStreamPhase = {
      type: "companion.phase",
      companionId: "one",
      turnId: "a",
      phase: "waiting",
      startedAt: 14,
    };
    expect(resolveForegroundPhase(active, signal)).toBe(signal);
    expect(resolveForegroundPhase(active, { ...signal, turnId: "worker" })).toMatchObject({
      turnId: "a",
      phase: "working",
    });
    expect(resolveForegroundPhase(active, { ...signal, phase: "queued" })).toMatchObject({
      turnId: "a",
      phase: "working",
    });
    expect(resolveForegroundPhase(queued, signal)).toMatchObject({ turnId: "b", phase: "queued" });
    expect(resolveForegroundPhase(null, signal)).toBeNull();
  });

  it("keeps short public updates intact and falls back to a complete phase for longer text", () => {
    expect(compactActivity("在整理两段光影", "思考中")).toBe("在整理两段光影");
    expect(compactActivity("正在阅读工作区的全部文件和说明", "执行中")).toBe("执行中");
    expect(compactActivity("Finding light", "Working")).toBe("Finding light");
    expect(compactActivity("Checking the last detail", "Working")).toBe("Working");
  });

  it("labels queued and running work as progress and keeps past messages inspectable", () => {
    for (const status of ["queued", "running"] as const) expect(turnActionKey(status)).toBe("companion.turn.progress");
    for (const status of ["completed", "failed", "cancelled", "unknown", undefined] as const) {
      expect(turnActionKey(status)).toBe("companion.turn.detail");
    }
  });

  it("reuses an existing progress tab when revisiting the same reply", () => {
    const key = "companion-turn:one|first";
    const group = createGroup(["companion-talk:one", key]);
    function History() {
      const { peekRun } = useCompanionActions();
      return (
        <>
          <button type="button" onClick={() => peekRun("first", "one")}>
            Revisit
          </button>
          <button type="button" onClick={() => peekRun("second", "one")}>
            Open another
          </button>
        </>
      );
    }
    const ctx = mountWithShell(({ api }) => {
      api.group = () => group;
      return <History />;
    });
    fireEvent.click(screen.getByText("Revisit"));
    expect(ctx.openTab).toHaveBeenLastCalledWith(key, { dest: "companion", beside: false });
    fireEvent.click(screen.getByText("Open another"));
    expect(ctx.openTab).toHaveBeenLastCalledWith("companion-turn:one|second", { dest: "companion", beside: true });
  });

  it("opens the current pane's conversation menu from the portrait and scopes details to the active turn", async () => {
    const search = vi.fn();
    function Talk() {
      const companion = useHostTree((s) => s.companions[0]);
      const [busy, setBusy] = useState(false);
      if (!companion) return null;
      return (
        <>
          <CompanionTalkCapsule
            companion={{ ...companion, blockingCount: 0, activeWorkerCount: 0, activeDelegationCount: 0 }}
            turns={[]}
            phase={
              busy
                ? {
                    type: "companion.phase",
                    phase: "thinking",
                    companionId: companion.companionId,
                    turnId: "turn-capsule",
                    startedAt: Date.now(),
                  }
                : null
            }
            hostState={{ connection: "live" }}
            quiet={false}
            pendingPermissions={0}
            onSearch={search}
          />
          <button type="button" onClick={() => setBusy(true)}>
            start
          </button>
        </>
      );
    }
    const ctx = mountWithShell(() => <Talk />);
    const capsule = await screen.findByRole("button", { name: /Ramulus/ });
    expect(capsule.getAttribute("aria-haspopup")).toBe("menu");
    expect(capsule.textContent).toContain("Ramulus");
    expect(capsule.querySelector(".companion-avatar")?.getAttribute("style")).toContain("--pw: 32px");
    fireEvent.click(capsule.querySelector(".companion-avatar")!);
    const find = await screen.findByRole("menuitem", { name: "搜索对话" });
    expect(screen.queryByRole("menuitem", { name: /查看进度/ })).toBeNull();
    fireEvent.click(find);
    expect(search).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("start"));
    expect(capsule.querySelector('.companion-avatar[data-state="thinking"]')).toBeTruthy();
    fireEvent.click(capsule);
    fireEvent.click(await screen.findByRole("menuitem", { name: /查看进度/ }));
    expect(ctx.openTab).toHaveBeenCalledWith(expect.stringContaining("turn-capsule"), { dest: "companion" });
  });

  it("replaces the name with the public phase and keeps tool details out of the conversation", async () => {
    const backToInbox = vi.fn();
    const search = vi.fn();
    function Header() {
      const companion = useHostTree((s) => s.companions[0]);
      const voice = useCompanionVoice();
      const [busy, setBusy] = useState(true);
      if (!companion) return null;
      return (
        <>
          <button type="button" onClick={() => setBusy(false)}>
            finish
          </button>
          <MobileCompanionHeader
            turns={[]}
            companion={{ ...companion, blockingCount: 0, activeWorkerCount: 0, activeDelegationCount: 0 }}
            phase={
              busy
                ? {
                    type: "companion.phase",
                    companionId: companion.companionId,
                    turnId: "t",
                    phase: "thinking",
                    startedAt: Date.now(),
                    toolTitle: "A tool label",
                    detail: "Private detail",
                  }
                : null
            }
            hostState={{ connection: "live" }}
            pendingPermissions={0}
            quiet={false}
            voice={voice}
            messages={[]}
            onBack={backToInbox}
            onSearch={search}
          />
        </>
      );
    }
    const ctx = mountWithShell(() => <Header />);
    await waitFor(() =>
      expect(ctx.container.querySelector('.companion-mobile-identity [data-phase="thinking"]')).not.toBeNull(),
    );
    const pill = ctx.container.querySelector(".companion-mobile-identity")!;
    expect(pill.textContent).toBe("思考中");
    expect(ctx.container.textContent).not.toMatch(/Private detail|A tool label/);
    expect(ctx.container.querySelector(".companion-mobile-portrait .companion-avatar")).not.toBeNull();
    const back = screen.getByRole("button", { name: "返回" });
    expect(back.querySelector('svg[data-ic="back"]')).toBeTruthy();
    expect(back.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(back);
    expect(backToInbox).toHaveBeenCalledOnce();
    const inspector = screen.getByRole("button", { name: "工作区与详情" });
    expect(inspector.getAttribute("data-act")).toBe("toggle-right");
    expect(inspector.querySelector('svg[data-ic="panelR"]')).not.toBeNull();
    expect(inspector.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(inspector);
    expect(ctx.setRight).toHaveBeenCalledWith(true);
    act(() => ctx.ui.getState().set(() => ({ rightSheet: true })));
    expect(inspector.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(inspector);
    expect(ctx.setRight).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByText("finish"));
    expect(pill.textContent).toBe("Ramulus");
    fireEvent.click(pill);
    fireEvent.click(await screen.findByRole("menuitem", { name: "语音与朗读" }));
    expect(ctx.openSettings).toHaveBeenCalledWith("voice");
    expect(ctx.container.querySelector('.companion-mobile-portrait [data-state="celebrate"]')).toBeNull();
  });

  it("resolves one consistent status tone, announcement flag, and avatar pose across every Companion state", () => {
    const base = {
      companionId: "p1",
      hostId: "h1",
      dataEpoch: "e1",
      slug: "ramulus",
      name: "Ramulus",
      isPrimary: true,
      pinned: false,
      status: "active" as const,
      nativeSessionState: "dormant" as const,
      hasNativeSession: false,
      lastReadSeq: 0,
      appearance: DEFAULT_COMPANION_APPEARANCE,
      workspacePath: "~/.ramulus/companions/ramulus",
      isCustomDirectory: false,
      workspaceUnavailableReason: null,
      runtimeRevision: null,
      memoryRevision: null,
      activeWorkerCount: 0,
      activeDelegationCount: 0,
      unreadCount: 0,
      blockingCount: 0,
      latestActivityAt: null,
      latestMessage: null,
      updatedAt: 0,
    };

    expect(
      resolveCompanionDisplayStatus(base, {
        phase: {
          type: "companion.phase",
          companionId: base.companionId,
          turnId: "queued",
          phase: "queued",
          startedAt: 1,
        },
      }),
    ).toMatchObject({ labelKey: "companion.phase.queued", pose: "idle", live: false });
    expect(resolveCompanionDisplayStatus(base)).toMatchObject({ tone: "ready", announce: false, pose: "idle" });
    expect(resolveCompanionDisplayStatus(base, { quiet: true })).toMatchObject({
      tone: "ready",
      announce: false,
      pose: "sleeping",
    });
    for (const connection of ["connecting", "reconnecting"] as const) {
      expect(resolveCompanionDisplayStatus(base, { connection })).toMatchObject({
        tone: "muted",
        labelKey: "companion.host.reconnecting",
        pose: "idle",
      });
    }
    expect(
      resolveCompanionDisplayStatus(base, { connection: "reconnecting", silentReconnectGrace: true }),
    ).toMatchObject({
      announce: false,
    });
    expect(resolveCompanionDisplayStatus(base, { connection: "offline" })).toMatchObject({
      tone: "offline",
      announce: true,
      pose: "sleeping",
    });
    expect(resolveCompanionDisplayStatus({ ...base, status: "workspace_unavailable" })).toMatchObject({
      tone: "error",
      announce: true,
      pose: "failed",
    });
    expect(resolveCompanionDisplayStatus({ ...base, status: "paused" })).toMatchObject({
      tone: "attention",
      announce: true,
      pose: "sleeping",
    });
    expect(resolveCompanionDisplayStatus({ ...base, blockingCount: 2, activeWorkerCount: 1 })).toMatchObject({
      tone: "attention",
      announce: true,
      live: true,
      pose: "waiting",
    });
    expect(resolveCompanionDisplayStatus({ ...base, activeWorkerCount: 2 })).toMatchObject({
      tone: "working",
      announce: true,
      live: true,
      pose: "running",
      labelValues: { n: 2 },
    });
  });

  it("recovers a rejected inbox pin and keeps pinned search results unique", async () => {
    const ctx = mountWithShell(() => <CompanionList inbox />);
    const shelf = await screen.findByRole("list", { name: "已置顶" });
    expect(shelf.querySelectorAll(".companion-pin-item")).toHaveLength(1);
    const rowCount = () => ctx.container.querySelectorAll(".companion-row").length;
    expect(rowCount()).toBe(2);
    const command = vi.spyOn(ctx.host, "command").mockRejectedValueOnce(new Error("Pin rejected"));
    const pin = async () => {
      fireEvent.click(ctx.container.querySelector(".companion-row-touch-more")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "置顶伙伴" }));
    };
    await pin();
    expect(await screen.findByText("切换置顶失败")).toBeTruthy();
    expect(command).toHaveBeenCalledWith(
      "companion.configure",
      expect.objectContaining({ patch: { pinned: true } }),
      undefined,
    );
    expect(rowCount()).toBe(2);
    await pin();
    await waitFor(() => expect(shelf.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    expect(rowCount()).toBe(1);
    const name = shelf.querySelectorAll(".companion-pin-name")[1]!.textContent;
    const search = screen.getByRole("textbox", { name: "搜索伙伴" });
    expect(search.closest(".sb-filter.lead")).toBeNull();
    fireEvent.change(search, { target: { value: name } });
    expect(screen.queryByRole("list", { name: "已置顶" })).toBeNull();
    expect(rowCount()).toBe(1);
    expect(ctx.container.querySelector(".companion-row-name")?.textContent).toBe(name);
    fireEvent.change(search, { target: { value: "nothing-matches" } });
    expect(screen.getByText("无匹配").getAttribute("role")).toBe("status");
    fireEvent.change(search, { target: { value: "" } });
    expect(ctx.container.querySelectorAll(".companion-pin-item")).toHaveLength(2);
    await waitFor(() => expect(ctx.host.getState().companions.find((c) => c.name === name)?.pinned).toBe(true));
    fireEvent.click(ctx.container.querySelectorAll(".companion-pin-act.is-more")[1]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => expect(rowCount()).toBe(2));
    expect(ctx.openTab).not.toHaveBeenCalled();
  });

  it("keeps the swipe action local to a conversation, including cancellation", async () => {
    const ctx = mountWithShell(() => <CompanionList inbox />);
    await screen.findByRole("list", { name: "已置顶" });
    const row = ctx.container.querySelector<HTMLElement>(".companion-list .swipe-row")!;
    const content = row.querySelector(".swipe-content")!;
    function swipe(id: number, cancel: boolean) {
      const p = { pointerId: id, pointerType: "touch", isPrimary: true, clientX: 235, clientY: 90 };
      fireEvent.pointerDown(content, p);
      fireEvent.pointerMove(content, { ...p, clientX: 163 });
      fireEvent[cancel ? "pointerCancel" : "pointerUp"](content, { ...p, clientX: 163 });
    }
    swipe(32, true);
    expect(row.dataset.swipeOpen).toBeUndefined();
    swipe(33, false);
    expect(row.dataset.swipeOpen).toBe("right");
    fireEvent.click(within(row).getByRole("button", { name: "置顶伙伴" }));
    await waitFor(() => expect(ctx.container.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    expect(ctx.openTab).not.toHaveBeenCalled();
  });

  it("lists Companions by Host with status and previews, switches Companions, renders Workbench-native Crumb/TopActions, and reuses Workbench FilesPanel in CompanionPanel", async () => {
    const Crumb = companionDestination.Crumb;
    const TopActions = companionDestination.TopActions;
    function Harness() {
      const tab = useUi((s) => s.rtab.companion ?? "activity");
      const companions = useHostTree((s) => s.companions);
      const selectedRef = useUi((s) => s.selectedCompanionRef);
      const active = companions.find((p) => p.companionId === selectedRef?.companionId) ?? companions[0] ?? null;
      const activeTabKey = active ? `companion-talk:${active.companionId}` : null;
      return (
        <div>
          <div className="sbb">
            <CompanionList />
          </div>
          <Crumb tabKey={activeTabKey} />
          {TopActions ? <TopActions tabKey={activeTabKey} /> : null}
          <CompanionPanel tab={tab} activeKey={activeTabKey} seat="dock" />
        </div>
      );
    }
    const ctx = mountWithShell(() => <Harness />, "zh-CN");

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThanOrEqual(3));

    // Pinned Companions render in the top portrait showcase; unpinned Companions render as Host rows with 1-click Pin & More triggers.
    const pinnedTile = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    expect(pinnedTile).toBeTruthy();
    expect(document.querySelector(".companion-pin-shelf")).not.toBeNull();
    const owlRow = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    expect(owlRow.querySelector('.companion-avatar[data-state="running"][data-motion="calm"]')).not.toBeNull();
    expect(owlRow.querySelector(".companion-row-preview-text")?.textContent?.trim()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Otter · 值守官" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Owl · 代码审阅 · 更多操作" }).length).toBeGreaterThanOrEqual(1);

    // 1-click pinning promotes any Companion into the top showcase; Primary Companion can also unpin freely.
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(1));
    // Re-pin Ramulus and unpin Owl to verify round-trip stability
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(1));

    // Switching Companions clears stale peeked turn IDs.
    const owlRowAgain = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    const pinnedRamulus = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    const list = owlRowAgain.closest<HTMLElement>(".companion-list")!;
    const highlight = list.querySelector<HTMLElement>(".companion-selection")!;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 40, 280, 400));
    vi.spyOn(owlRowAgain.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 240, 280, 56));
    vi.spyOn(pinnedRamulus.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(99, 90, 102, 118));
    ctx.ui.getState().set(() => ({ companionPeekRunId: "pt-ram-1" }));
    fireEvent.click(owlRowAgain);
    await waitFor(() => expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-owl"));
    expect(ctx.ui.getState().companionPeekRunId).toBeNull();
    expect(owlRowAgain.getAttribute("aria-current")).toBe("page");
    expect(highlight.dataset.ready).toBe("true");
    expect(highlight.dataset.pinned).toBeUndefined();
    expect(highlight.style.getPropertyValue("--ty")).toBe("200px");
    expect(highlight.style.getPropertyValue("--tw")).toBe("280px");
    expect(owlRowAgain.querySelector('[data-state="running"] .companion-puppet-rig')).not.toBeNull();
    fireEvent.click(pinnedRamulus);
    await waitFor(() => expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-ramulus"));
    expect(list.querySelector(".companion-selection")).toBe(highlight);
    expect(list.dataset.animated).toBe("true");
    expect(highlight.dataset.pinned).toBe("true");
    expect(highlight.style.getPropertyValue("--tx")).toBe("89px");
    expect(highlight.style.getPropertyValue("--th")).toBe("118px");
    expect(owlRowAgain.querySelector(".companion-puppet-rig")).toBeNull();
    const filter = within(list).getByRole("textbox");
    fireEvent.change(filter, { target: { value: "no-match" } });
    expect(highlight.dataset.ready).toBeUndefined();
    fireEvent.change(filter, { target: { value: "" } });

    // TopActions open Look Studio and Settings as real Companion Stage tabs.
    const studioBtn = screen.getAllByRole("button", { name: "形象工坊" })[0]!;
    fireEvent.click(studioBtn);
    expect(ctx.openTab).toHaveBeenCalledWith("companion-studio:companion-ramulus", { dest: "companion", beside: true });

    // Extra details use the Overview stack rather than adding more tabs.
    expect(companionDestination.right?.tabs.map((tab) => tab.id)).toEqual([
      "overview",
      "work",
      "files",
      "capabilities",
    ]);

    // Overview: Compact Companion header + Needs you leads (with live Delegation Handoff Card), then In progress with Workers.
    await screen.findByText("需要你");
    await screen.findByText("审阅发布前中英文文档对齐");
    expect(await screen.findByText("E2E 日志分诊")).toBeTruthy();

    // Work & Delegations tab exposes Matters, Workers, Outbound & Inbound Delegations flatly.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "work" } }));
    await screen.findByText("发出的委派");

    // Memory & Watches tab exposes strictly private Memory + 4 KiB budget + friendly Watches directly.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "memory" } }));
    await screen.findByText("仅此伙伴私有");

    // Files: reuses Workbench `<FilesPanel>` directly on virtual `companionfs_<companionId>` and opens files into Companion Stage tabs.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "files" } }));
    await screen.findByText("AGENTS.md");
    await screen.findByText("SOUL.md");
    const filterInput = screen.getByLabelText("搜索工作区");
    fireEvent.change(filterInput, { target: { value: "SOUL" } });
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: "SOUL.md" })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: "AGENTS.md" })).toBeNull();
    });
    fireEvent.change(filterInput, { target: { value: "" } });
    const agentsRow = await screen.findByRole("treeitem", { name: "AGENTS.md" });
    fireEvent.click(agentsRow);
    expect(ctx.openTab).toHaveBeenCalledWith(
      "file:companionfs_companion-ramulus:AGENTS.md",
      expect.objectContaining({ dest: "companion" }),
    );

    // Capabilities tab: Computer is a default capability summary, without a separate control group.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "capabilities" } }));
    expect(screen.queryByRole("switch", { name: /电脑操控/ })).toBeNull();
    expect(document.querySelector(".companion-computer-pane")).toBeNull();
    expect(screen.queryByText(/次\/分/)).toBeNull();

    // Capabilities stays a focused summary without exposing implementation-level workspace grant clutter.
    await screen.findByRole("button", { name: "能力" });
    expect(document.querySelector(".companion-capability-summary-hero")).toBeNull();
    expect(screen.queryByText("ramulus-companion-main")).toBeNull();
    expect(screen.queryByText("工作区访问权限")).toBeNull();
  });

  it("omits the redundant bottom New Companion button in the sidebar and allows deleting any Companion (including Default Companion) with auto-succession and 0-Companion empty state", async () => {
    const ctx = mountWithShell(
      () => (
        <div className="sbb">
          <CompanionList />
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThanOrEqual(3));

    const filter = await screen.findByRole("textbox", { name: "筛选伙伴…" });
    expect(filter.closest(".sb-filter.lead")).toBeTruthy();

    // Sidebar list should not render the redundant bottom `+ 创建新伙伴` button (header `+` and Host section `+` already exist).
    expect(document.querySelector(".companion-list-add-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "创建新伙伴" })).toBeNull();

    // Default Companion (Ramulus) menu allows direct deletion without blocking.
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 更多操作" }));
    const defaultDeleteItem = await screen.findByRole("menuitem", { name: "删除" });
    expect(defaultDeleteItem.getAttribute("aria-disabled")).toBeNull();
    ctx.ui.getState().set((s) => ({
      selectedCompanionRef: { hostId: "local", dataEpoch: "epoch-fixture", companionId: "companion-ramulus" },
      groups: { ...s.groups, "companion@companion-ramulus": createGroup(["companion-talk:companion-ramulus"]) },
    }));
    fireEvent.click(defaultDeleteItem);

    // Confirmation dialog explains auto-transfer of Default Companion status and deletes on confirm.
    const defaultDialog = await screen.findByRole("dialog", { name: "删除「Ramulus」？" });
    expect(defaultDialog.textContent).toContain("系统会将另一位伙伴设为默认伙伴");
    fireEvent.click(within(defaultDialog).getByRole("button", { name: "删除" }));

    await waitFor(() =>
      expect(ctx.host.getState().companions.some((p) => p.companionId === "companion-ramulus")).toBe(false),
    );
    expect(ctx.host.getState().primaryCompanionId).toBe("companion-owl");
    expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-owl");
    expect(ctx.ui.getState().groups["companion@companion-ramulus"]).toBeUndefined();
    expect(await screen.findByText("已删除「Ramulus」")).toBeTruthy();

    // Delete remaining Companions down to 0 -> primaryCompanionId and selectedCompanionRef both clear cleanly.
    for (const remaining of [...ctx.host.getState().companions]) {
      const menuBtn = screen.getAllByRole("button", { name: `${remaining.name} · 更多操作` })[0]!;
      fireEvent.click(menuBtn);
      const delItem = await screen.findByRole("menuitem", { name: "删除" });
      fireEvent.click(delItem);
      const dlg = await screen.findByRole("dialog", { name: `删除「${remaining.name}」？` });
      fireEvent.click(within(dlg).getByRole("button", { name: "删除" }));
      await waitFor(() =>
        expect(ctx.host.getState().companions.some((p) => p.companionId === remaining.companionId)).toBe(false),
      );
    }
    expect(ctx.host.getState().companions).toEqual([]);
    expect(ctx.host.getState().primaryCompanionId).toBeNull();
    expect(ctx.ui.getState().selectedCompanionRef).toBeNull();
  });

  it("does not expose a redundant global Settings Companion tab or legacy set.companion.* search anchors", () => {
    const zhI18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(zhI18n, key, values);
    const baseCtx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };
    expect(isSettingPageId("companion")).toBe(false);
    const companionHits = searchSettings("companion", baseCtx);
    expect(companionHits.some((h) => h.target?.startsWith("set.companion."))).toBe(false);
    expect(companionHits.some((h) => h.target === "set.notify.section")).toBe(true);
    expect(companionHits.some((h) => h.target === "set.rail.section")).toBe(true);
  });
});

describe("CompanionStream virtualizer, published progress & Outbox / silent reconnect grace", () => {
  it("distinguishes a missing final report from a reported result without changing slot state", () => {
    expect(workerDisplayStatus({ status: "idle", reportSummary: null })).toBe("unreported");
    expect(workerDisplayStatus({ status: "idle", reportSummary: "Done" })).toBe("idle");
    expect(workerDisplayStatus({ status: "running", reportSummary: "Partial" })).toBe("running");
  });

  it("renders virtualized public rows, keeps each update and restarts the dots for its next reply, and displays Outbox & silent reconnect grace banner", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const origScrollH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");

    HTMLElement.prototype.getBoundingClientRect = function getRectMock() {
      return {
        width: 640,
        height: this.classList?.contains("companion-stream-scroll") ? 600 : 120,
        top: 0,
        left: 0,
        right: 640,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 120 });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.classList.contains("companion-msg-body") ? 720 : 600;
      },
    });

    const onReconcile = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);

    try {
      const baseMessages: CompanionPublicMessage[] = [
        {
          messageId: "pm-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: null,
          urgency: "normal",
          matterId: null,
          turnId: null,
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Summarize today's CI checks",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 20_000,
        },
        {
          messageId: "pm-prog-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 2,
          role: "companion",
          intent: "progress",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Collected 14 test suites from CI runner",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 15_000,
        },
        {
          messageId: "pm-ans-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 3,
          role: "companion",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "All 14 suites passed cleanly.",
          choices: [],
          artifacts: [],
          refs: [{ kind: "file", workspaceId: "w-main", path: "README.md" }],
          execSummary: {
            durationMs: 420,
            toolCount: 2,
            workerCount: 0,
            delegationCount: 0,
            publicDelivery: "published",
          },
          createdAt: Date.now() - 10_000,
        },
      ];

      const outboxItems: CompanionOutboxItem[] = [
        {
          commandId: "cmd-outbox-1",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          createdAt: Date.now() - 2_000,
          updatedAt: Date.now() - 1_000,
          payload: { text: "Queued follow-up check" },
          status: "unconfirmed",
          attemptCount: 2,
          errorCode: null,
          errorMessage: "Connection interrupted",
          receipt: null,
          reconciledAt: null,
          canExplicitRetry: true,
        },
      ];

      function StreamHarness() {
        const stream = useCompanionStream("companion-ramulus");
        const voice = useCompanionVoice();
        const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
        const [showDisconnect, setShowDisconnect] = useState(false);
        const [step, setStep] = useState(0);
        const [reading, setReading] = useState(false);
        const companions = step === 0 ? stream.messages : baseMessages.slice(0, step);
        if (!summary) return null;
        return (
          <div>
            <button type="button" onClick={() => setShowDisconnect((v) => !v)}>
              trigger-reconnect-notice
            </button>
            <button type="button" onClick={() => setStep((current) => current + 1)}>
              advance-reply
            </button>
            <button type="button" onClick={() => setReading((v) => !v)}>
              switch-phase
            </button>
            <CompanionStream
              hostId="local"
              companion={summary}
              messages={companions}
              status="ready"
              error={null}
              hasOlder={false}
              hasNewer={false}
              loadingOlder={false}
              loadingNewer={false}
              loadOlder={stream.loadOlder}
              loadNewer={stream.loadNewer}
              reload={stream.reload}
              scrollAnchorSeq={null}
              setScrollAnchorSeq={stream.setScrollAnchorSeq}
              activity={step === 4 ? null : reading ? "reading_memory" : "thinking"}
              replyTurnId={step === 0 ? "previous" : "pt-1"}
              outbox={step === 0 ? outboxItems : []}
              disconnectNoticeVisible={showDisconnect}
              voice={voice}
              onAnswerChoice={stream.answerChoice}
              onReconcileOutbox={onReconcile}
              onRetryOutbox={onRetry}
              onDismissOutbox={onDismiss}
              onUsePrompt={() => {}}
            />
          </div>
        );
      }

      const ctx = mountWithShell(() => <StreamHarness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

      // Progress uses the same virtualized message rows as the final reply.
      await waitFor(() => expect(document.querySelectorAll(".companion-vrow").length).toBeGreaterThanOrEqual(2));
      expect(document.querySelector(".companion-stream-wrap .jump.is-live")?.textContent).toBe(
        "Replying · jump to latest",
      );
      const feedback = document.querySelector(".companion-reply-status");
      expect(feedback?.querySelector(".companion-avatar")).toBeNull();
      expect(feedback?.querySelectorAll(".companion-typing-bubble .companion-stream-dots > span")).toHaveLength(3);
      expect(feedback?.closest(".companion-vrow")).toBeNull();
      expect(document.querySelector(".companion-milestones")).toBeNull();
      expect(document.querySelector(".companion-milestones-toggle")).toBeNull();
      await waitFor(() => expect(document.querySelector('[data-row-key="pm-ram-2"]')).toBeTruthy());
      const card = await screen.findByRole("group", { name: "E2E 日志分诊" });
      expect(card.querySelector('.companion-avatar[data-species="ramulus"][data-state="running"]')).toBeTruthy();
      expect(card.closest(".companion-vrow")?.getAttribute("data-row-key")).toBe("pm-ram-2");
      expect(document.querySelectorAll(".companion-worker-card")).toHaveLength(1);
      expect(card.textContent).not.toContain("超时日志");
      expect(card.textContent).not.toContain("滚动延迟样本");
      expect(within(card).getByRole("status").textContent).toBe("Running");
      fireEvent.click(within(card).getByRole("button", { name: /E2E 日志分诊/ }));
      expect(ctx.setRtab).toHaveBeenCalledWith("work");
      expect(ctx.ui.getState().companionWorkerTarget).toEqual({
        companionId: "companion-ramulus",
        workerId: "wrk-e2e-triage",
      });
      const command = vi.spyOn(ctx.host, "command");
      expect(within(card).queryByRole("button", { name: "Stop worker" })).toBeNull();
      const more = within(card).getByRole("button", { name: "More actions" });
      fireEvent.click(more);
      const instruction = await screen.findByLabelText("Send instruction");
      expect(instruction.closest("form")?.textContent).toContain("Running in background");
      expect(instruction.closest("form")?.querySelector('.companion-avatar[data-state="running"]')).toBeTruthy();
      expect(document.activeElement).toBe(instruction);
      const submit = screen.getByRole("button", { name: "Send" });
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.change(instruction, { target: { value: "  " } });
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.change(instruction, { target: { value: "Check the last batch" } });
      fireEvent.keyDown(instruction, { key: "Enter", isComposing: true, keyCode: 229 });
      expect(command).not.toHaveBeenCalledWith("companion.worker.send", expect.anything(), expect.anything());
      fireEvent.keyDown(instruction, { key: "Enter" });
      await waitFor(() =>
        expect(command).toHaveBeenCalledWith(
          "companion.worker.send",
          {
            companionId: "companion-ramulus",
            workerId: "wrk-e2e-triage",
            text: "Check the last batch",
          },
          expect.any(String),
        ),
      );
      await waitFor(() => expect(instruction.isConnected).toBe(false));
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("button", { name: "Stop worker" }));
      const stopped = await screen.findByText("Stopped");
      expect(
        stopped.closest(".companion-worker-card")?.querySelector('.companion-avatar[data-state="sleeping"]'),
      ).toBeTruthy();
      expect(stopped.closest(".companion-vrow")?.getAttribute("data-row-key")).toBe("pm-ram-2");
      expect(stopped.closest(".companion-worker-card")?.querySelector("button")).toBeNull();
      expect(command).toHaveBeenCalledWith(
        "companion.worker.stop",
        {
          companionId: "companion-ramulus",
          workerId: "wrk-e2e-triage",
        },
        undefined,
      );
      command.mockRestore();
      expect(document.querySelector('[data-row-key="pm-ram-3"]')).toBeTruthy();
      expect(screen.getByText(/已完成主工作区巡检|Workspace looks clean/)).toBeTruthy();
      for (const selector of [".companion-msg-user-bubble", ".companion-msg-body"]) {
        const message = document.querySelector(selector)!;
        const press = new PointerEvent("contextmenu", { bubbles: true, cancelable: true, pointerType: "touch" });
        expect(fireEvent(message, press)).toBe(true);
        expect(screen.queryByRole("menu")).toBeNull();
      }

      const nextProgress = { ...baseMessages[1]!, messageId: "next-progress", seq: 3, text: "Checking CI logs" };
      const milestones = [baseMessages[1]!, nextProgress];
      expect(findCompanionMessageMatches(milestones, "ci")).toEqual(["pm-prog-1", "next-progress"]);
      expect(companionReplyKey("pt-1", milestones)).toBe(nextProgress.messageId);
      expect(companionReplyKey("pt-1", [...milestones, { ...nextProgress, turnId: "bg", messageId: "wake" }])).toBe(
        nextProgress.messageId,
      );
      expect(companionReplyKey("pt-1", [{ ...nextProgress, text: "Replayed" }])).toBe(nextProgress.messageId);
      const question = { ...baseMessages[1]!, choices: [{ id: "pick", label: "Keep", chosen: false }], seq: 4 };
      const phase: CompanionStreamPhase = {
        type: "companion.phase",
        companionId: "companion-ramulus",
        turnId: "pt-1",
        phase: "thinking",
        startedAt: 1,
      };
      const progress = { ...baseMessages[1]!, text: "**Checking**\nreports" };
      const followUp = { ...baseMessages[0]!, turnId: "next", seq: 6 };
      expect(companionProgressLabel(phase, [baseMessages[1]!, progress, followUp])).toBe("Checking reports");
      expect(companionProgressLabel({ ...phase, phase: "queued" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, companionId: "other" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, turnId: "other" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, phase: "waiting" }, [progress])).toBe("");
      expect(companionProgressLabel(phase, [progress, question])).toBe("");
      expect(companionProgressLabel(phase, [progress, baseMessages[2]!, followUp])).toBe("");

      // Outbox card exposes Reconcile, Retry, and Dismiss actions
      expect(screen.getByText("Queued follow-up check")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
      expect(onReconcile).toHaveBeenCalledWith("cmd-outbox-1");
      fireEvent.click(screen.getByRole("button", { name: "Retry send" }));
      expect(onRetry).toHaveBeenCalledWith("cmd-outbox-1");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(onDismiss).toHaveBeenCalledWith("cmd-outbox-1");

      const advance = screen.getByRole("button", { name: "advance-reply" });
      const switchPhase = screen.getByRole("button", { name: "switch-phase" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const tick = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      fireEvent.click(advance);
      const initialDots = document.querySelector(".companion-typing-bubble")!;
      tick(1999);
      expect(initialDots.textContent).toBe("");
      expect(initialDots.querySelector(".shine")).toBeNull();
      tick(1);
      expect(initialDots.textContent).toBe("Thinking");
      const highlight = initialDots.querySelector('.companion-typing-label .shine > [aria-hidden="true"]');
      expect(highlight?.getAttribute("data-label")).toBe("Thinking");
      fireEvent.click(switchPhase);
      tick(500);
      fireEvent.click(switchPhase);
      tick(1000);
      expect(initialDots.textContent).toBe("Thinking");
      fireEvent.click(switchPhase);
      tick(800);
      expect(initialDots.textContent).toBe("Reading memory");
      expect(highlight?.getAttribute("data-label")).toBe("Reading memory");
      expect(document.querySelector(".companion-typing-bubble")).toBe(initialDots);
      fireEvent.click(advance);
      vi.useRealTimers();
      const progressRow = await screen.findByText(baseMessages[1]!.text);
      expect(progressRow.closest(".companion-msg-bubble")?.getAttribute("data-intent")).toBe("progress");
      const nextDots = document.querySelector(".companion-typing-bubble");
      expect(nextDots).not.toBe(initialDots);
      expect(nextDots?.querySelectorAll(".companion-stream-dots > span")).toHaveLength(3);
      expect(nextDots?.textContent).toBe("");
      expect(progressRow.compareDocumentPosition(nextDots!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const body = progressRow.closest(".companion-msg-body")!;
      const fold = body.parentElement!.querySelector("button.user-fold-btn")!;
      expect(body.hasAttribute("data-progress-preview")).toBe(true);
      expect(fold.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(fold);
      expect(body.hasAttribute("data-progress-preview")).toBe(false);
      expect(fold.getAttribute("aria-expanded")).toBe("true");
      expect(body.textContent?.trim()).toBe(baseMessages[1]!.text);
      fireEvent.click(fold);
      expect(body.hasAttribute("data-progress-preview")).toBe(true);
      expect(document.querySelector(".companion-typing-bubble")).toBe(nextDots);

      // silent reconnect grace: hidden during brief disconnect, shown when disconnectNoticeVisible becomes true
      expect(screen.queryByText("Reconnecting to Host… showing cached messages")).toBeNull();
      expect(typeof ctx.host.getState().silentReconnectGrace).toBe("boolean");
      expect(
        document.querySelector(".companion-typing-row, .companion-phase-row, .companion-typing-cancel-btn"),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "trigger-reconnect-notice" }));
      expect(screen.getByText("Reconnecting to Host… showing cached messages")).toBeTruthy();
      expect(document.querySelector(".companion-reply-status")).toBeNull();
      expect(screen.getByText(baseMessages[1]!.text)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "trigger-reconnect-notice" }));
      expect(document.querySelector(".companion-reply-status")).toBeTruthy();
      const beforeAnswer = document.querySelector(".companion-typing-bubble");
      fireEvent.click(advance);
      expect(await screen.findByText(baseMessages[2]!.text)).toBeTruthy();
      expect(document.querySelector('[data-intent="answer"] .user-fold-btn')).toBeNull();
      expect(document.querySelector('[data-intent="answer"] [data-progress-preview]')).toBeNull();
      expect(screen.getAllByText(baseMessages[1]!.text)).toHaveLength(1);
      expect(document.querySelectorAll(".companion-typing-bubble .companion-stream-dots > span")).toHaveLength(3);
      expect(document.querySelector(".companion-typing-bubble")).not.toBe(beforeAnswer);
      expect(document.querySelector(".companion-typing-label")).toBeNull();
      fireEvent.click(advance);
      expect(document.querySelector(".companion-reply-status")).toBeNull();
    } finally {
      vi.useRealTimers();
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
      if (origScrollH) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollH);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    }
  });

  it("hands off plain text immediately, protects the next draft and restores unsubmitted text on error", async () => {
    let confirm!: () => void;
    const delayed = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const onSend = vi.fn(() => delayed);

    function CompanionComposerHarness() {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [draft, setDraftState] = useState<CompanionLocalDraft | null>(null);
      if (!summary) return null;
      return (
        <CompanionComposer
          companion={summary}
          companions={companions}
          matters={[]}
          activeMatter={null}
          draft={draft}
          setDraft={(text, opts) =>
            setDraftState({
              companionId: "companion-ramulus",
              text,
              matterId: opts?.matterId ?? null,
              mode: opts?.mode ?? "queue",
              updatedAt: Date.now(),
            })
          }
          clearDraft={async () => setDraftState(null)}
          voice={voice}
          onClearMatter={() => {}}
          onSend={onSend}
        />
      );
    }

    const ctx = mountWithShell(() => <CompanionComposerHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".composer .composer-editor")).not.toBeNull());

    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "帮我整理今天的待办事项" }));
    await waitFor(() => expect(editor.textContent).toBe("帮我整理今天的待办事项"));
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(editor.textContent).toBe(""));
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "下一条消息" }));
    expect(document.querySelector<HTMLButtonElement>(".composer .send.morph")?.disabled).toBe(false);
    confirm();
    await waitFor(() => expect(document.querySelector(".composer .send.morph .spin")).toBeNull());
    expect(editor.textContent).toBe("下一条消息");

    let fail!: (error: Error) => void;
    onSend.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(editor.textContent).toBe(""));
    fail(new Error("Outbox unavailable"));
    await waitFor(() => expect(editor.textContent).toBe("下一条消息"));
    expect(document.querySelector(".composer .blocked-note")).toBeTruthy();

    onSend.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(editor.textContent).toBe(""));
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "保留新草稿" }));
    fail(new Error("Still unavailable"));
    await waitFor(() => expect(document.querySelector(".composer .send.morph .spin")).toBeNull());
    expect(editor.textContent).toBe("保留新草稿");
  });

  it("keeps the phone empty state folded, then reveals Agent and model pickers after focus", async () => {
    const stop = vi.fn(async () => {});
    const send = vi.fn(async () => true);
    function PhoneComposer() {
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [turn, setTurn] = useState("a");
      if (!companions[0]) return null;
      return (
        <FormTierContext.Provider value="mobile">
          <button type="button" onClick={() => setTurn("b")}>
            next turn
          </button>
          <CompanionComposer
            companion={companions[0]}
            companions={companions}
            matters={[]}
            activeMatter={null}
            runningTurnId={turn}
            onStop={stop}
            onConfigureExec={async () => {}}
            onConfigurePermission={async () => {}}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={send}
          />
        </FormTierContext.Provider>
      );
    }
    const ctx = mountWithShell(() => <PhoneComposer />);
    const add = await screen.findByRole("button", { name: "添加" });
    expect(ctx.container.querySelector(".companion-composer[data-compact=auto]")).toBeTruthy();
    expect(ctx.container.querySelector(".cbar-strip .chip.model")).toBeTruthy();
    expect(ctx.container.querySelector(".companion-agent-pick")).toBeNull();
    expect(ctx.container.querySelector(".companion-model-pick")).toBeNull();
    expect(ctx.container.querySelector(".companion-composer .perm-chip")).toBeNull();
    const editor = ctx.container.querySelector<HTMLElement>(".companion-composer .composer-editor")!;
    act(() => editor.focus());
    await waitFor(() =>
      expect(ctx.container.querySelector(".companion-composer")?.getAttribute("data-expanded")).toBe("true"),
    );
    const agent = ctx.container.querySelector<HTMLButtonElement>(".cbar-strip .companion-exec-chip")!;
    expect(agent.getAttribute("aria-haspopup")).toBe("menu");
    const model = ctx.container.querySelector<HTMLButtonElement>(".cbar-strip .companion-model-chip")!;
    expect(model.getAttribute("aria-haspopup")).toBe("dialog");
    expect(model.getAttribute("aria-label")).toBeTruthy();
    expect(model.querySelector(".mn")).toBeTruthy();
    const stopButton = ctx.container.querySelector<HTMLButtonElement>(".companion-composer .stopb")!;
    fireEvent.click(stopButton);
    expect(stopButton.disabled).toBe(true);
    fireEvent.click(screen.getByText("next turn"));
    expect(stopButton.disabled).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(model);
    await waitFor(() => expect(document.querySelector(".model-pop .mv-trigger")).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-pin")).toBeTruthy();
    fireEvent.click(document.querySelector(".model-pop .mv-trigger")!);
    await waitFor(() => expect(document.querySelector('.model-pop .mv-row[aria-checked="true"]')).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-search")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "使用 Agent 默认模型" })).toBeNull();
    expect(document.querySelector(".model-pop .mv-exec-count")).toBeTruthy();
    fireEvent.click(add);
    expect(await screen.findByRole("menuitem", { name: "选择执行器" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "执行权限" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "模型" }));
    await waitFor(() => expect(document.querySelector(".model-pop .mv-trigger")).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-trigger-sub")?.textContent).not.toContain("原生");
  });

  it("starts the empty tablet Companion composer in regular multiline mode", async () => {
    function TabletComposer() {
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const companion = companions[0];
      if (!companion) return null;
      return (
        <FormTierContext.Provider value="medium-sheet">
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[]}
            activeMatter={null}
            onConfigureExec={async () => {}}
            onConfigurePermission={async () => {}}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={async () => {}}
          />
        </FormTierContext.Provider>
      );
    }

    const ctx = mountWithShell(() => <TabletComposer />);
    const composer = await waitFor(() => {
      const el = ctx.container.querySelector<HTMLElement>(".companion-composer");
      if (!el) throw new Error("Expected Companion composer");
      return el;
    });
    expect(composer.dataset.compact).toBe("off");
    expect(composer.dataset.companionCapsule).toBeUndefined();
    expect(composer.querySelector(".cbar")?.getAttribute("data-mobile")).toBeNull();
    expect(composer.querySelector(".composer-editor")).not.toBeNull();
    expect(composer.querySelector(".companion-exec-chip")).not.toBeNull();
    expect(composer.querySelector(".companion-model-chip")).not.toBeNull();
    const mention = composer.querySelector<HTMLElement>("[data-composer-mention]")!;
    vi.spyOn(mention, "getBoundingClientRect").mockReturnValue(new DOMRect(44, 0, 44, 44));
    vi.spyOn(mention.closest(".l")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 180, 44));
    fireEvent.click(composer.querySelector("[data-composer-add]")!);
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(document.querySelector('[data-attach-act="mention"]')).toBeNull();
    expect(document.querySelector('[data-attach-act="tools"]')).toBeNull();
  });

  it("reuses Workbench ComposerEditor, ComposerTriggerPop, Exec/Model chips, and a single steer action while running", async () => {
    const onSend = vi.fn(async () => true);
    const onStop = vi.fn(async () => true);
    const onConfigureExec = vi.fn(async () => true);

    function Harness() {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [running, setRunning] = useState(false);
      if (!summary) return null;
      return (
        <div>
          <button type="button" onClick={() => setRunning((v) => !v)}>
            toggle-running
          </button>
          <CompanionComposer
            companion={summary}
            companions={companions}
            matters={[
              {
                matterId: "mat-release",
                companionId: summary.companionId,
                slug: "release-check",
                title: "发布巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/release-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={null}
            runningTurnId={running ? "active" : null}
            onStop={onStop}
            onConfigureExec={onConfigureExec}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={onSend}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".dock.companion-composer-dock .composer")).not.toBeNull());

    // Idle state: circular .send.morph (no always-visible queue/steer segmented toggle) + ExecChip + ModelChip
    expect(document.querySelector(".composer .send.morph")).not.toBeNull();
    expect(document.querySelector(".composer .send-split")).toBeNull();
    expect(document.querySelector(".composer .stopb")).toBeNull();
    expect(document.querySelector(".composer .chip.prof")).not.toBeNull();
    expect(document.querySelector(".composer .chip.model")).not.toBeNull();

    act(() => {
      ctx.ui.getState().set((state) => ({
        prefs: { ...state.prefs, shortcuts: setShortcutChords(state.prefs.shortcuts, "cycle-effort", ["F8"]) },
      }));
    });
    expect(document.querySelector(".composer .chip.model")?.getAttribute("data-kbd")).toBe("F8");
    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    await act(async () => {
      fireEvent.keyDown(editor, { key: "F8" });
    });
    expect(onConfigureExec).toHaveBeenCalledWith(expect.objectContaining({ mode: "override", effort: "high" }));
    fireEvent.keyDown(editor, { key: "F8" });
    expect(onConfigureExec).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "override", effort: "low" }));

    // Clicking @ opens shared ComposerTriggerPop with Matters, Workspaces & sibling Companions
    fireEvent.click(document.querySelector(".composer .chip.mention-toggle")!);
    const pop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer .pop.mention-pop.trigger-pop");
      if (!el) throw new Error("Expected shared ComposerTriggerPop");
      return el;
    });
    expect(within(pop).getByText("发布巡检")).toBeTruthy();

    // Selecting a Matter inserts an atomic inline token and sends structured CompanionMessageRef
    fireEvent.click(within(pop).getByText("发布巡检"));
    await waitFor(() => {
      expect(document.querySelector('.composer .inline-material[data-token-ref="matter:mat-release"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "steer",
        refs: [expect.objectContaining({ kind: "matter", matterId: "mat-release", slug: "release-check" })],
      }),
    );

    // Running state retains Stop until there is content to send.
    fireEvent.click(screen.getByRole("button", { name: "toggle-running" }));
    await waitFor(() => expect(document.querySelector(".composer .stopb")).not.toBeNull());
    expect(document.querySelector(".composer .send-split")).toBeNull();

    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "先聚焦移动端断点" }));
    await waitFor(() => expect(document.querySelector(".composer .send.morph")).toBeTruthy());
    expect(document.querySelector(".composer .send-split, .composer .send-alt")).toBeNull();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, metaKey: true });
    await waitFor(() =>
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "先聚焦移动端断点", mode: "steer" })),
    );
    fireEvent.click(document.querySelector(".composer .stopb")!);
    await waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
  });

  it("defaults CompanionComposer to a resting capsule and keeps it single-line on focus", async () => {
    function CapsuleHarness() {
      const companions = useHostTree((s) => s.companions);
      const [companionIdx, setCompanionIdx] = useState(0);
      const [isEmpty, setIsEmpty] = useState(true);
      const companion = companions[companionIdx] ?? companions[0] ?? null;
      const voice = useCompanionVoice();
      if (!companion) return null;
      return (
        <div>
          <button type="button" onClick={() => setIsEmpty((v) => !v)}>
            toggle-empty
          </button>
          <button type="button" onClick={() => setCompanionIdx((i) => (i + 1) % Math.max(1, companions.length))}>
            switch-companion
          </button>
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[
              {
                matterId: "mat-cap",
                companionId: companion.companionId,
                slug: "capsule-check",
                title: "胶囊形态巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/capsule-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={{
              matterId: "mat-cap",
              companionId: companion.companionId,
              slug: "capsule-check",
              title: "胶囊形态巡检",
              status: "active",
              coordinationId: null,
              linkedWorkerIds: [],
              linkedAgentRefs: [],
              linkedDelegationIds: [],
              fileRelPath: "matters/capsule-check.md",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }}
            stageContexts={[
              {
                key: "file:w-1:README.md",
                tabKey: "file:w-1:README.md",
                label: "README.md",
                icon: "file",
                ref: { kind: "file", workspaceId: "w-1", path: "README.md" },
              },
            ]}
            isEmpty={isEmpty}
            draft={{
              companionId: companion.companionId,
              text: "Unfocused draft stays capsule",
              matterId: "mat-cap",
              mode: "queue",
              updatedAt: 1000,
            }}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={async () => true}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <CapsuleHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer.companion-composer");
      if (!el) throw new Error("Expected .composer.companion-composer");
      return el;
    });

    // Empty chat with activeMatter + passive stageContext + unfocused saved draft still defaults to capsule!
    expect(composer.dataset.companionCapsule).toBe("true");
    expect(composer.dataset.companionExpanded).toBeUndefined();
    expect(composer.dataset.empty).toBe("true");
    expect(composer.dataset.hasDraft).toBe("true");
    expect(composer.dataset.hasMaterials).toBeUndefined();
    expect(composer.querySelector(".composer-surface")).not.toBeNull();

    // Non-empty chat also defaults to capsule
    fireEvent.click(screen.getByRole("button", { name: "toggle-empty" }));
    await waitFor(() => expect(composer.dataset.empty).toBeUndefined());
    expect(composer.dataset.companionCapsule).toBe("true");
    expect(composer.dataset.companionExpanded).toBeUndefined();

    // Focusing the editor keeps the capsule resting. Content overflow is the
    // signal that promotes it into the multiline composer.
    const editor = composer.querySelector<HTMLElement>(".composer-editor")!;
    fireEvent.focusIn(editor);
    expect(composer.dataset.companionExpanded).toBeUndefined();

    // A line that exceeds the editor's real available width promotes the
    // composer. The measurement includes the space left after right-side
    // controls because it reads the editor's rendered clientWidth.
    const line = editor.querySelector<HTMLElement>("p")!;
    Object.defineProperties(line, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 130 },
    });
    Object.defineProperties(editor, {
      clientHeight: { configurable: true, value: 30 },
      scrollHeight: { configurable: true, value: 30 },
    });
    expect(line.clientWidth).toBe(120);
    expect(line.scrollWidth).toBe(130);
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "This line needs another row" }));
    fireEvent.input(editor);
    await waitFor(() => expect(composer.dataset.companionExpanded).toBe("true"));

    // Clearing the draft releases the automatic promotion and returns to the
    // quiet resting capsule.
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "" }));
    await waitFor(() => expect(composer.dataset.companionExpanded).toBeUndefined());

    // Clicking Send directly on the resting capsule does not prematurely jolt/expand it
    const sendBtn = composer.querySelector<HTMLElement>(".send.morph")!;
    fireEvent.focusIn(sendBtn);
    expect(composer.dataset.companionExpanded).toBeUndefined();
  });
});

describe("Companion mode UX overhaul regressions", () => {
  it("coalesces fragmented trace deltas, pairs tool calls, aggregates tokens, filters semantically, and gates Raw JSON behind toggle", async () => {
    const normalized = normalizeCompanionTraceEntries([
      { ts: 1000, type: "reasoning.delta", key: "r1", delta: "Checking " },
      { ts: 1010, type: "reasoning.delta", key: "r1", delta: "workspace files." },
      {
        ts: 1020,
        type: "tool.started",
        callId: "c1",
        toolKind: "read",
        title: "Read SOUL.md",
        input: { path: "SOUL.md" },
      },
      { ts: 1250, type: "tool.done", callId: "c1", status: "ok", output: "# Soul notes" },
      { ts: 1300, type: "text.delta", key: "t1", delta: "Everything looks " },
      { ts: 1320, type: "text.delta", key: "t1", delta: "healthy." },
      { ts: 1330, type: "text.done", key: "t1", text: "Everything looks healthy." },
      { ts: 1340, type: "error", code: "warn", message: "Non-fatal cache notice" },
      { ts: 1350, type: "usage", inputTokens: 420, outputTokens: 180, cachedTokens: 100, costUsd: 0.0024 },
    ]);

    expect(normalized.steps.map((s) => s.kind)).toEqual(["thinking", "tool", "reply", "error"]);
    const toolStep = normalized.steps[1];
    expect(toolStep?.kind).toBe("tool");
    if (toolStep?.kind === "tool") {
      expect(toolStep.durationMs).toBe(230);
      expect(toolStep.title).toBe("Read SOUL.md");
      expect(toolStep.outputText).toContain("# Soul notes");
    }
    expect(normalized.usage?.inputTokens).toBe(420);
    expect(normalized.usage?.outputTokens).toBe(180);

    // Semantic trace cleanup: `cat <abs>/SOUL.md` becomes a readable `read` tool entry with clean relative title;
    // `"$RAMULUS_CLI_BIN" ...` collapses into `ramulus ...`.
    const { buildCompanionTurnThreadEntries } = await import("./companion-trace.ts");
    const semanticNorm = normalizeCompanionTraceEntries([
      {
        ts: 1000,
        type: "tool.started",
        callId: "c-cat",
        toolKind: "execute",
        title: "cat /Users/dev/.ramulus/companions/shiba/SOUL.md",
      },
      { ts: 1200, type: "tool.done", callId: "c-cat", status: "completed", output: "# Shiba" },
      {
        ts: 1300,
        type: "tool.started",
        callId: "c-cli",
        name: "bash",
        input: { command: '"$RAMULUS_CLI_BIN" companion status --json' },
      },
      { ts: 1600, type: "tool.done", callId: "c-cli", status: "completed", output: "{}" },
    ]);
    const built = buildCompanionTurnThreadEntries({
      turn: {
        turnId: "turn-sem",
        companionId: "companion-shiba",
        priority: "P0",
        sourceKind: "chat",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: null,
        status: "completed",
        publicDelivery: "published",
        silenceReason: null,
        executor: "codex",
        model: null,
        nativeSessionId: null,
        sessionResetReason: null,
        runtimeRevision: null,
        memoryRevision: null,
        inputPreview: "hello",
        traceRelPath: null,
        toolCount: 2,
        error: null,
        queuedAt: 900,
        startedAt: 950,
        endedAt: 1700,
      },
      steps: semanticNorm.steps,
      usage: semanticNorm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/shiba",
    });
    const toolEntries = built.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(toolEntries[0]?.toolKind).toBe("read");
    expect(toolEntries[0]?.title).toBe("SOUL.md");
    expect(toolEntries[0]?.locations?.[0]?.path).toBe("SOUL.md");
    expect(toolEntries[1]?.title).toBe("ramulus companion status --json");

    let releasePage!: () => void;
    const nextPage = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    // Mount CompanionTurnDetailView against fixture client (turn-1)
    const ctx = mountWithShell(
      () => (
        <CompanionTurnDetailView
          companionId="companion-ramulus"
          turn={{
            turnId: "turn-1",
            companionId: "companion-ramulus",
            priority: "P0",
            sourceKind: "chat",
            triggerId: null,
            triggerRunId: null,
            untrustedSource: false,
            grantCap: null,
            status: "completed",
            publicDelivery: "published",
            silenceReason: null,
            executor: "claude",
            model: "claude-sonnet-4-6",
            nativeSessionId: null,
            sessionResetReason: null,
            runtimeRevision: null,
            memoryRevision: null,
            inputPreview: "请巡检发布前文档对齐情况",
            traceRelPath: null,
            toolCount: 2,
            error: null,
            queuedAt: Date.now() - 4000,
            startedAt: Date.now() - 3900,
            endedAt: Date.now() - 1200,
          }}
        />
      ),
      "en",
      (fixture) => {
        const client = fixture.companion!;
        const read = client.turnTrace.bind(client);
        vi.spyOn(client, "turnTrace").mockImplementation(async (id, turn, options) => {
          const page = await read(id, turn, options);
          if (options?.offset) await nextPage;
          return { ...page, hasMore: !options?.offset };
        });
      },
    );
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const streamRegion = await screen.findByRole("region", { name: "Execution trace" });
    expect(streamRegion.classList.contains("conv")).toBe(true);
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).not.toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line, .m.prose")).not.toBeNull();
    });

    const more = await screen.findByRole("button", { name: "Load more trace entries" });
    fireEvent.click(more);
    await waitFor(() => expect(more.querySelector(".loading-dots")).toBeTruthy());
    expect(streamRegion.querySelector(".m.user")).not.toBeNull();
    expect(document.querySelector(".surface-pending")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" }).querySelector(".spin")).toBeNull();
    await act(async () => releasePage());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load more trace entries" })).toBeNull());

    // Raw JSON is off by default
    expect(screen.queryByRole("region", { name: "Raw JSON" })).toBeNull();

    // Filtering to Tools focuses strictly on tool activity (hiding user prompt & prose replies)
    fireEvent.click(screen.getByRole("button", { name: /^Tools/ }));
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).toBeNull();
      expect(streamRegion.querySelector(".m.prose")).toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line")).not.toBeNull();
    });

    // Toggling Raw JSON reveals raw events cleanly
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/ }));
    expect(await screen.findByRole("region", { name: "Raw JSON" })).toBeTruthy();
  });

  it("hides settled Accepted outbox duplicates and restricts Received receipt to the trailing unanswered user turn", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    HTMLElement.prototype.getBoundingClientRect = () => ({
      width: 640,
      height: 480,
      top: 0,
      left: 0,
      bottom: 480,
      right: 640,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 480 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 64 });

    try {
      const messages: CompanionPublicMessage[] = [
        {
          messageId: "m-user-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: "cmd-hello-1",
          sourceKind: "chat",
          sourceLabel: null,
          text: "hello",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_400_000,
        },
        {
          messageId: "m-companion-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 2,
          role: "companion",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "汪！我是小柴，今天有什么想一起搞定的？",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_399_000,
        },
      ];
      const staleAcceptedOutbox: CompanionOutboxItem[] = [
        {
          commandId: "cmd-hello-1",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          payload: { text: "hello", mode: "queue" },
          status: "accepted",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now() - 86_400_000,
          updatedAt: Date.now() - 86_400_000,
          receipt: {
            commandId: "cmd-hello-1",
            status: "accepted",
            result: { messageId: "m-user-1" },
            error: null,
            at: 1,
          },
          reconciledAt: null,
          canExplicitRetry: false,
        },
        {
          commandId: "cmd-pending-2",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          payload: { text: "still sending now", mode: "queue" },
          status: "sending",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          receipt: null,
          reconciledAt: null,
          canExplicitRetry: false,
        },
      ];

      function Harness() {
        const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
        const stream = useCompanionStream("companion-ramulus");
        const voice = useCompanionVoice();
        if (!summary) return null;
        return (
          <CompanionStream
            hostId="local"
            companion={summary}
            messages={messages}
            status="ready"
            error={null}
            hasOlder={false}
            hasNewer={false}
            loadingOlder={false}
            loadingNewer={false}
            loadOlder={stream.loadOlder}
            loadNewer={stream.loadNewer}
            reload={stream.reload}
            scrollAnchorSeq={null}
            setScrollAnchorSeq={stream.setScrollAnchorSeq}
            outbox={staleAcceptedOutbox}
            disconnectNoticeVisible={false}
            voice={voice}
            onAnswerChoice={stream.answerChoice}
            onReconcileOutbox={stream.reconcileOutbox}
            onRetryOutbox={stream.retryOutbox}
            onDismissOutbox={stream.dismissOutbox}
            onUsePrompt={() => {}}
          />
        );
      }

      const ctx = mountWithShell(() => <Harness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getByText("汪！我是小柴，今天有什么想一起搞定的？")).toBeTruthy());

      // Stale "Accepted" duplicate for "hello" MUST be pruned; only ONE "hello" appears, and no dangling "Received"
      expect(screen.getAllByText("hello")).toHaveLength(1);
      expect(screen.queryByText("Received")).toBeNull();
      expect(document.querySelector(".companion-outbox-card")).toBeNull();
      expect(document.querySelector(".companion-msg-delivered.is-outbox")).toBeNull();

      // Active sending outbox renders as a unified right-aligned user bubble
      expect(screen.getByText("still sending now")).toBeTruthy();
      expect(document.querySelector(".companion-msg.is-user.companion-outbox-entry")).not.toBeNull();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
    }
  });

  it("keeps the overview scroller while inspecting recent turns and releases the detail on Back", async () => {
    const { container } = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    const history = await waitFor(() => {
      const link = container.querySelector<HTMLButtonElement>(".companion-turns-card .companion-panel-card-link");
      expect(link).toBeTruthy();
      return link!;
    });
    const overview = history.closest<HTMLElement>(".companion-activity")!;
    overview.scrollTop = 120;
    fireEvent.click(history);
    expect(overview.closest("[inert]")).not.toBeNull();
    fireEvent.click(container.querySelector(".companion-page-bar button")!);
    expect(container.querySelector(".companion-page")).toBeNull();
    expect(container.querySelector(".companion-activity")).toBe(overview);
    expect(overview.closest("[inert]")).toBeNull();
    expect(overview.scrollTop).toBe(120);
  });

  it("keeps pat text through exit and cancels dismissal when the portrait is tapped again", () => {
    vi.useFakeTimers();
    try {
      const { rerender, container } = render(<CompanionPatBubble line="First" />);
      const bubble = screen.getByRole("status");
      rerender(<CompanionPatBubble line={null} />);
      expect(bubble.dataset.state).toBe("closing");
      expect(bubble.textContent).toBe("First");
      expect(screen.queryByRole("status")).toBeNull();
      rerender(<CompanionPatBubble line="Second" />);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByRole("status")).toBe(bubble);
      expect(bubble.textContent).toBe("Second");
      rerender(<CompanionPatBubble line={null} />);
      act(() => vi.advanceTimersByTime(300));
      expect(container.childElementCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders CompanionPanel (compact header, zero 2x2 Bento, live Delegation card, inline Recent Turns) and redesigned CompanionSettingsView with tone presets, standing rules, Library bindings, and Host Defaults switches", async () => {
    const ctx = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Compact Companion Header + ZERO 2x2 Bento tiles + Recent Turns card
    expect(document.querySelector(".companion-hero-card.is-compact")).not.toBeNull();
    expect(document.querySelectorAll(".companion-bento-tile")).toHaveLength(0);
    expect(document.querySelector(".companion-turns-card")).not.toBeNull();

    cleanup();

    // Hold the configuration behind a retry so a fast edit cannot be overwritten by initial hydration.
    let releaseConfig!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const settingsCtx = mountWithShell(
      () => <CompanionSettingsView />,
      "en",
      (fixture) => {
        const companion = fixture.companion!;
        const get = companion.get.bind(companion);
        vi.spyOn(companion, "get")
          .mockRejectedValueOnce(new Error("Companion config interrupted"))
          .mockImplementationOnce(async (...args) => {
            await pending;
            return get(...args);
          });
      },
    );
    await waitFor(() => expect(settingsCtx.host.getState().connection).toBe("live"));
    const configError = await screen.findByRole("alert");
    expect(configError.textContent).toContain("Companion config interrupted");
    expect(document.querySelector(".companion-cfg-preset-chip")).toBeNull();
    fireEvent.click(within(configError).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(document.querySelector(".companion-cfg-preset-chip")).toBeNull();
    releaseConfig();
    await waitFor(() => expect(document.querySelector(".companion-cfg-hero")).not.toBeNull());

    // Streamlined Companion Settings: grouped tabs, one session reset row, and no Projects & Worktrees controls
    expect(document.querySelectorAll(".companion-cfg-nav-pill")).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Reset session" })).toHaveLength(1);
    expect(screen.queryByText("Workspace access")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow all workspaces" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Projects & Worktrees" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Capabilities" }).length).toBeGreaterThanOrEqual(1);

    // Reuses shared PermissionModeCards radio group (read-only / ask / auto / full)
    const permGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
    expect(within(permGroup).getAllByRole("radio")).toHaveLength(4);

    // Clicking a Tone preset activates dirty Save state
    const presetChip = document.querySelector<HTMLButtonElement>(".companion-cfg-preset-chip");
    if (!presetChip) throw new Error("Expected tone preset chip");
    fireEvent.click(presetChip);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Adding a Standing Rule appends a new interactive rule row
    const beforeRules = document.querySelectorAll(".companion-rule-item").length;
    const ruleInput = screen.getByPlaceholderText("One clear rule to follow across conversations.");
    fireEvent.change(ruleInput, { target: { value: "Prefer concrete examples" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a rule" }));
    expect(document.querySelectorAll(".companion-rule-item")).toHaveLength(beforeRules + 1);

    // Switch to Host Defaults tab: default executors and shared permission mode cards
    fireEvent.click(screen.getAllByRole("button", { name: "Host defaults" })[0]!);
    await waitFor(() => {
      const hostPermGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
      expect(within(hostPermGroup).getAllByRole("radio")).toHaveLength(4);
    });
    expect(screen.queryByText("Default workspace access")).toBeNull();
    expect(screen.queryByRole("button", { name: "All workspaces" })).toBeNull();
    expect(screen.queryByRole("button", { name: "5 min" })).toBeNull();
  });

  it("keeps permission approval cards separate from the streamlined Companion composer", async () => {
    const onConfigPerm = vi.fn().mockResolvedValue(undefined);
    const onAnswerPerm = vi.fn().mockResolvedValue(undefined);
    const { CompanionPermissionCard } = await import("./CompanionPermissionCard.tsx");
    const { CompanionComposer } = await import("./CompanionComposer.tsx");

    function Harness() {
      const companions = useHostTree((s) => s.companions);
      const companion = companions[0];
      const companionDefaults = useHostTree((s) => s.companionDefaults);
      const voice = useCompanionVoice();
      if (!companion) return null;
      return (
        <div>
          <CompanionPermissionCard
            permission={{
              requestId: "req-1",
              companionId: companion.companionId,
              turnId: "turn-1",
              action: "Run pnpm test",
              toolName: "shell",
              command: "pnpm test",
              detail: "Execute test runner",
              allowAlways: true,
              createdAt: Date.now(),
            }}
            onAnswer={onAnswerPerm}
          />
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[]}
            activeMatter={null}
            hostDefaults={companionDefaults}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onConfigurePermission={onConfigPerm}
            onClearMatter={() => {}}
            onSend={async () => {}}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Shared ApprovalRequestCard renders unified `.card.ask.approval-card` with Disclosure technical detail
    const card = document.querySelector<HTMLElement>(".card.ask.approval-card");
    expect(card).not.toBeNull();
    expect(card?.querySelector("details.approval-tech")).not.toBeNull();
    fireEvent.click(within(card!).getByRole("button", { name: "仅允许本次" }));
    await waitFor(() => expect(onAnswerPerm).toHaveBeenCalledWith("turn-1", "req-1", "allow"));

    // Permission changes stay in Companion settings and approval cards, keeping the Composer row focused on editing.
    expect(screen.queryByRole("button", { name: /^权限：/ })).toBeNull();
    expect(onConfigPerm).not.toHaveBeenCalled();
  });

  it("stays in Companion history on phone focus and follows the new message on send", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const ctx = mountWithShell(() => (
      <FormTierContext.Provider value="mobile">
        <CompanionTalkView />
      </FormTierContext.Provider>
    ));
    await waitFor(() => {
      const companionId = ctx.host.getState().companions[0]?.companionId;
      expect(companionId && ctx.host.getState().companionConversations?.[companionId]?.messages.length).toBeGreaterThan(
        0,
      );
    });
    expect(ctx.container.querySelector(".companion-composer[data-compact=auto]")).toBeTruthy();
    const scroll = ctx.container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const editor = ctx.container.querySelector<HTMLElement>(".composer-editor")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 1800 },
    });
    await waitFor(() => {
      scroll.scrollTop = 900;
      fireEvent.scroll(scroll);
      expect(scroll.dataset.pin).toBe("reading");
    });
    act(() => editor.focus());
    await waitFor(() => expect(editor.closest(".composer")?.getAttribute("data-expanded")).toBe("true"));
    expect(scroll.dataset.pin).toBe("reading");
    expect(scroll.scrollTop).toBe(900);
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "接着检查" }));
    await waitFor(() => expect(editor.textContent).toBe("接着检查"));
    fireEvent.click(ctx.container.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(scroll.dataset.pin).toBe("latest"));
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(1300);
  });

  it("keeps a live loopback Companion usable when the device loses Internet access", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host, container } = mountWithShell(
      () => <CompanionTalkView />,
      "zh-CN",
      (fixture) => {
        Object.defineProperty(fixture, "baseUrl", { value: "http://127.0.0.1:4317" });
      },
    );
    await waitFor(() => expect(container.querySelector(".companion-talk-stage")).toBeTruthy());
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const original = Object.getOwnPropertyDescriptor(navigator, "onLine");
    try {
      Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
      fireEvent(window, new Event("offline"));
      expect(host.getState().connection).toBe("live");
      expect(container.querySelector(".companion-offline-banner")).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, "onLine", original);
      else Reflect.deleteProperty(navigator, "onLine");
      fireEvent(window, new Event("online"));
    }
  });

  it("keeps the Companion reading position through focus and draft edits, then follows a submitted message", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host } = mountWithShell(() => <CompanionTalkView />);
    await waitFor(() => expect(host.getState().companionConversations?.["companion-ramulus"]?.status).toBe("ready"));
    const scroll = document.querySelector<HTMLElement>(".companion-stream-host .companion-stream-scroll")!;
    const editor = document.querySelector<HTMLElement>(".companion-composer .composer-editor")!;
    const jump = document.querySelector<HTMLButtonElement>(".companion-stream-wrap .jump-target")!;
    let top = 800;
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1200 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 800);
        },
      },
    });
    fireEvent.scroll(scroll);
    top = 445;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    expect(jump.disabled).toBe(false);
    expect(jump.textContent).toBe("回到底部");
    act(() => editor.focus());
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Follow up about that earlier answer" }));
    await waitFor(() =>
      expect(document.querySelector(".companion-composer")?.getAttribute("data-companion-expanded")).toBeNull(),
    );
    expect(fireEvent.pointerDown(jump)).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(scroll.scrollTop).toBe(445);
    expect(scroll.dataset.pin).toBe("reading");
    fireEvent.click(document.querySelector<HTMLButtonElement>(".companion-composer .send.morph")!);
    await waitFor(() => expect(scroll.dataset.pin).toBe("latest"));
    expect(scroll.scrollTop).toBe(800);
    expect(jump.disabled).toBe(true);

    // The reply may arrive within the programmatic scroll guard. A small
    // manual upward move still takes precedence over the next commit.
    top = 790;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    fireEvent.click(jump);
    expect(scroll.scrollTop).toBe(800);
    expect(scroll.dataset.pin).toBe("latest");
  });

  it("ingests a file dropped inside the composer only once as it bubbles to the stage", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host, container } = mountWithShell(() => <CompanionTalkView />);
    await waitFor(() => expect(host.getState().companionConversations?.["companion-ramulus"]?.status).toBe("ready"));
    const upload = vi.spyOn(host.client.companion!, "uploadAttachment");
    const file = new File(["sample"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(container.querySelector(".companion-composer")!, {
      dataTransfer: { files: [file], types: ["Files"] },
    });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("omits the floating top-right search/export toolbar in CompanionTalkView while preserving Cmd+F search", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const ctx = mountWithShell(() => (
      <>
        <CompanionTalkView />
        <TabVisibilityContext.Provider value={true}>
          <CompanionTalkView />
        </TabVisibilityContext.Provider>
      </>
    ));

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await waitFor(() => {
      const companionId = ctx.host.getState().companions[0]?.companionId;
      expect(
        companionId && (ctx.host.getState().companionConversations?.[companionId]?.messages.length ?? 0),
      ).toBeGreaterThan(0);
    });

    expect(document.querySelector(".companion-talk-stage")).not.toBeNull();
    expect(document.querySelector(".companion-talk-tools-float")).toBeNull();
    expect(document.querySelector(".companion-talk-tools-pill")).toBeNull();
    expect(document.querySelector(".companion-talk-tool-btn")).toBeNull();

    // Keyboard Cmd+F still opens the in-conversation search bar cleanly.
    fireEvent.keyDown(window, { key: "f", ...primaryModifier() });
    await waitFor(() => expect(document.querySelectorAll(".companion-search-bar")).toHaveLength(1));
    const input = screen.getByRole("searchbox");
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "Ramulus" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.closest("[inert]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "f", ...primaryModifier() });
    expect(screen.getByRole("searchbox")).toBe(input);
    expect((input as HTMLInputElement).value).toBe("");
    expect(input.closest("[inert]")).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".companion-search-bar")).toBeNull());
  });

  it("places turn footer on the published Companion reply instead of pre-tool commentary, prevents duplicate tool-arg previews, and handles multi-step usage & keyless deltas", async () => {
    const { buildCompanionTurnThreadEntries } = await import("./companion-trace.ts");
    const { toolInputPreview } = await import("../workbench/model/entries.ts");

    // Replay the exact Codex dual-plane trace sequence: pre-tool narration -> 4 shell calls -> empty text.done -> 5 usage snapshots.
    const rawTrace: Record<string, unknown>[] = [
      { ts: 1000, type: "text.delta", key: "msg_1", delta: "I'm checking the companion's reply " },
      {
        ts: 1020,
        type: "text.done",
        key: "msg_1",
        text: "I'm checking the companion's reply and publishing instructions.",
      },
      {
        ts: 1100,
        type: "tool.started",
        callId: "c1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/companions/companion-apii/.agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 1300, type: "tool.done", callId: "c1", status: "completed", exitCode: 0, output: "# Skill" },
      { ts: 1310, type: "usage", inputTokens: 26443, outputTokens: 254, cacheReadTokens: 24000, costUsd: null },
      { ts: 1400, type: "reasoning.delta", key: "rs_1", delta: "**Checking operation context**" },
      { ts: 1450, type: "reasoning.done", key: "rs_1", text: "**Checking operation context**" },
      {
        ts: 1500,
        type: "tool.started",
        callId: "c2",
        toolKind: "execute",
        title: "/bin/zsh -lc '\"$RAMULUS_CLI_BIN\" companion turn context --json'",
      },
      { ts: 1700, type: "tool.done", callId: "c2", status: "completed", exitCode: 0, output: '{"ok":true}' },
      { ts: 1710, type: "usage", scope: "context", inputTokens: 27657, outputTokens: 0 },
      {
        ts: 1800,
        type: "tool.started",
        callId: "c3",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/companions/companion-apii/.agents/skills/ramulus-companion-main/references/publication-and-turns.md'",
      },
      { ts: 2100, type: "tool.done", callId: "c3", status: "completed", exitCode: 0, output: "# Pub" },
      {
        ts: 2200,
        type: "tool.started",
        callId: "c4",
        toolKind: "execute",
        title: '/bin/zsh -lc \'"$RAMULUS_CLI_BIN" companion publish --id hello-1 --intent answer "汪！我是小柴"\'',
      },
      {
        ts: 2500,
        type: "tool.done",
        callId: "c4",
        status: "completed",
        exitCode: 0,
        output: "Published answer (cmsg-1)",
      },
      { ts: 2600, type: "text.done", key: "msg_2", text: "" },
      { ts: 2610, type: "usage", inputTokens: 29578, outputTokens: 442, cacheReadTokens: 28000, costUsd: null },
      { ts: 2620, type: "turn.done", status: "completed", message: null },
    ];

    const norm = normalizeCompanionTraceEntries(rawTrace);
    // Latest non-context usage wins (no 5x prompt summation, context-only ignored once turn/both arrives).
    expect(norm.usage).toEqual({
      inputTokens: 29578,
      outputTokens: 442,
      cachedTokens: 28000,
      costUsd: null,
    });

    const baseTurn = {
      turnId: "cturn-oiwwxx",
      companionId: "companion-apii",
      priority: "P0" as const,
      sourceKind: "chat" as const,
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard" as const,
      status: "completed" as const,
      publicDelivery: "published" as const,
      silenceReason: null,
      executor: "codex" as const,
      model: null,
      nativeSessionId: null,
      sessionResetReason: null,
      runtimeRevision: null,
      memoryRevision: null,
      inputPreview: "hello",
      traceRelPath: null,
      toolCount: 4,
      error: null,
      queuedAt: 900,
      startedAt: 950,
      endedAt: 2620,
    };

    // 1. Without publishedMessages: pre-tool commentary MUST NOT carry the turn footer above tools.
    const withoutPub = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: norm.steps,
      usage: norm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/companion-apii",
    });
    const preToolProse = withoutPub.find((e) => e.k === "prose");
    expect(preToolProse?.k).toBe("prose");
    if (preToolProse?.k === "prose") {
      expect(preToolProse.foot).toBeNull();
    }

    // 2. Every shell tool call avoids duplicating the raw command into `toolInputPreview`.
    const toolItems = withoutPub.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(toolItems).toHaveLength(4);
    for (const tool of toolItems) {
      expect(toolInputPreview(tool), `expected no duplicated arg preview for ${tool.title}`).toBeNull();
    }
    expect(toolItems[2]?.toolKind).toBe("read");
    expect(toolItems[2]?.title).toBe(".agents/skills/ramulus-companion-main/references/publication-and-turns.md");

    // 3. With publishedMessages: published Companion reply appears AFTER all tools and carries the closing foot + cached usage.
    const pubMsg: CompanionPublicMessage = {
      messageId: "cmsg-1",
      companionId: "companion-apii",
      hostId: "local",
      seq: 2,
      role: "companion",
      intent: "answer",
      urgency: "normal",
      matterId: null,
      turnId: "cturn-oiwwxx",
      clientCommandId: null,
      sourceKind: "chat",
      sourceLabel: null,
      text: "汪！我是小柴，今天有什么想一起搞定的？交给我就好！",
      choices: [],
      artifacts: [],
      refs: [],
      execSummary: null,
      createdAt: 2550,
    };
    const echo = rawTrace.map((e) => (e.type === "text.done" && e.key === "msg_2" ? { ...e, text: pubMsg.text } : e));
    const reconciled = normalizeCompanionTraceEntries(echo, baseTurn, [pubMsg]);
    expect(reconciled.counts.replies).toBe(2); // earlier narration and the published answer
    expect(reconciled.steps.filter((s) => s.text === pubMsg.text).map((s) => s.id)).toEqual(["pub:cmsg-1"]);
    expect(echo.some((e) => e.type === "text.done" && e.text === pubMsg.text)).toBe(true);
    const other = { ...pubMsg, messageId: "cmsg-other" };
    expect(normalizeCompanionTraceEntries(echo, baseTurn, [other]).counts.replies).toBe(3);
    expect(normalizeCompanionTraceEntries(echo, baseTurn, [{ ...other, seq: 1 }, pubMsg]).counts.replies).toBe(3);
    expect(
      normalizeCompanionTraceEntries(echo, { ...baseTurn, publicDelivery: "fallback_published" }, [pubMsg]).counts
        .replies,
    ).toBe(2);
    const filtered = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: reconciled.steps,
      filterKind: "replies",
      query: pubMsg.text,
    });
    expect(filtered).toHaveLength(1);
    const withPub = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: normalizeCompanionTraceEntries(rawTrace, baseTurn, [pubMsg]).steps,
      usage: norm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/companion-apii",
    });
    const lastEntry = withPub.at(-1);
    expect(lastEntry?.k).toBe("prose");
    if (lastEntry?.k === "prose") {
      expect(lastEntry.item.text).toContain("汪！我是小柴");
      expect(lastEntry.foot?.usage?.inputTokens).toBe(29578);
      expect(lastEntry.foot?.usage?.cacheReadTokens).toBe(28000);
    }
    const firstProse = withPub.find((e) => e.k === "prose");
    if (firstProse?.k === "prose") {
      expect(firstProse.foot).toBeNull();
    }

    // 4. Keyless deltas across tool boundaries must produce separate reply steps rather than coalescing backwards.
    const keyless = normalizeCompanionTraceEntries([
      { ts: 100, type: "text.delta", delta: "Before tool" },
      { ts: 200, type: "tool.started", callId: "tk1", toolKind: "execute", title: "echo hi" },
      { ts: 300, type: "tool.done", callId: "tk1", status: "completed", exitCode: 0, output: "hi" },
      { ts: 400, type: "text.delta", delta: "After tool" },
    ]);
    expect(keyless.steps.map((s) => s.kind)).toEqual(["reply", "tool", "reply"]);
    expect(keyless.steps[0]?.text).toBe("Before tool");
    expect(keyless.steps[2]?.text).toBe("After tool");

    // 5. Non-/Users workspace paths containing "/home/" must relativize cleanly instead of corrupting mid-path with "~/".
    const extWsNorm = normalizeCompanionTraceEntries([
      {
        ts: 100,
        type: "tool.started",
        callId: "ext1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Volumes/Data/dev/home/companions/ramulus/.agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 200, type: "tool.done", callId: "ext1", status: "completed", exitCode: 0, output: "ok" },
    ]);
    const extEntries = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: extWsNorm.steps,
      companionWorkspacePath: "/Volumes/Data/dev/home/companions/ramulus",
    });
    const extTools = extEntries.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(extTools[0]?.title).toBe("cat .agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md");
  });
});

describe("CompanionStream live updates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeCompanionMessage(seq: number, text: string): CompanionPublicMessage {
    return {
      messageId: `cmsg-${seq}`,
      companionId: "companion-ramulus",
      hostId: "local",
      seq,
      role: "companion",
      intent: "answer",
      urgency: "normal",
      matterId: null,
      turnId: `cturn-${seq}`,
      clientCommandId: null,
      sourceKind: "chat",
      sourceLabel: null,
      text,
      choices: [],
      artifacts: [],
      refs: [],
      execSummary: null,
      createdAt: 1_700_000_000_000 + seq * 1_000,
    };
  }

  function liveStream() {
    const onMarkRead = vi.fn(async () => {});
    let pushNextMessage!: (msg: CompanionPublicMessage) => void;

    function Harness() {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const stream = useCompanionStream("companion-ramulus");
      const voice = useCompanionVoice();
      const [msgs, setMsgs] = useState<CompanionPublicMessage[]>(() => [
        makeCompanionMessage(1, "First reply"),
        makeCompanionMessage(2, "Second unread reply"),
      ]);
      pushNextMessage = (msg) => setMsgs((prev) => [...prev.filter((m) => m.messageId !== msg.messageId), msg]);
      if (!summary) return null;
      return (
        <CompanionStream
          hostId="local"
          companion={{ ...summary, lastReadSeq: 1 }}
          messages={msgs}
          status="ready"
          error={null}
          hasOlder={false}
          hasNewer={false}
          loadingOlder={false}
          loadingNewer={false}
          loadOlder={stream.loadOlder}
          loadNewer={stream.loadNewer}
          reload={stream.reload}
          scrollAnchorSeq={null}
          setScrollAnchorSeq={stream.setScrollAnchorSeq}
          outbox={[]}
          disconnectNoticeVisible={false}
          voice={voice}
          onAnswerChoice={stream.answerChoice}
          onMarkRead={onMarkRead}
          onReconcileOutbox={stream.reconcileOutbox}
          onRetryOutbox={stream.retryOutbox}
          onDismissOutbox={stream.dismissOutbox}
          onUsePrompt={() => {}}
        />
      );
    }

    return { Harness, onMarkRead, pushNextMessage: (msg: CompanionPublicMessage) => pushNextMessage(msg) };
  }

  function mediaFile(name: string, sizeBytes = 128) {
    return {
      artifactId: `cart-${name}`,
      companionId: "companion-ramulus",
      messageId: "cmsg-3",
      turnId: "cturn-3",
      name,
      sizeBytes,
      mime: "application/octet-stream",
      sourceRelPath: null,
      immutableRelPath: `artifacts/${name}`,
      sha256: "0".repeat(64),
      createdAt: 1_700_000_000_000,
    };
  }

  it("places local media once at its own link, retaining prose, code, other files and download actions", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const msg = makeCompanionMessage(
      3,
      [
        "See [report](artifact:report.pdf) and [movie](artifact:clip.mp4).",
        "[Watch](ramulus://artifact/clip.mp4)",
        "Between",
        "![cover](artifact:my%20cover.png)",
        "After",
        "",
        "```text",
        "[example](artifact:workflow.mmd)",
        "```",
      ].join("\n"),
    );
    msg.artifacts = ["clip.mp4", "my cover.png", "report.pdf", "workflow.mmd"].map((name) => mediaFile(name));
    act(() => pushNextMessage(msg));
    const bubble = container.querySelector(".companion-inline-card")?.closest(".companion-msg-bubble");
    expect(bubble).toBeTruthy();
    expect(bubble?.querySelectorAll('[data-kind="video"].companion-inline-card')).toHaveLength(1);
    expect(bubble?.querySelectorAll(".companion-artifact-media")).toHaveLength(1);
    expect(bubble?.querySelectorAll(".companion-inline-card[data-kind=mermaid]")).toHaveLength(1);
    expect(bubble?.textContent).toMatch(/movie.*clip\.mp4.*Between.*After.*example.*workflow\.mmd/s);
    expect(bubble?.querySelector('[aria-label="Download clip.mp4"]')).toBeTruthy();
    expect(bubble?.querySelector(".companion-artifact-file[data-kind=pdf]")).toBeNull();
    expect(container.querySelector(".companion-artifact-file[data-kind=pdf]")).toBeTruthy();
  });

  it("defers large movies until play and keeps the original file accessible on failure", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, pushNextMessage } = liveStream();
    const load = vi.fn().mockRejectedValue(new Error("offline"));
    const { container } = mountWithShell(
      () => <Harness />,
      "en",
      (client) => {
        if (client.companion) client.companion.artifact = load;
      },
    );
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const msg = makeCompanionMessage(3, "[Other](ramulus://artifact/clip.mp4?companion=other)");
    msg.artifacts = [mediaFile("clip.mp4", 40 * 1024 * 1024), mediaFile("large.mmd", 90_000)];
    act(() => pushNextMessage(msg));
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector(".companion-inline-card[data-kind=mermaid]")).toBeNull();
    expect(container.querySelector(".companion-msg-bubble a")?.textContent).toContain("Other");
    fireEvent.click(screen.getByRole("button", { name: "Play clip.mp4" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Download clip.mp4" })).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });

  it("keeps the velocity of interrupted line growth and settles without overshoot at either refresh rate", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    let tick!: FrameRequestCallback;
    const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      tick = cb;
      return 1;
    });
    const inner = document.createElement("div");
    for (const step of [1000 / 60, 1000 / 120]) {
      const motion = createTailMotion();
      motion.grow(inner, 20, false);
      now += 32;
      tick(now);
      const moving = motion.offset;
      const count = schedule.mock.calls.length;
      motion.grow(inner, 12, false);
      expect(schedule).toHaveBeenCalledTimes(count);
      expect(motion.offset).toBeCloseTo(moving + 12);
      // A new ease from rest would barely move during the next millisecond.
      now += 1;
      tick(now);
      expect(moving + 12 - motion.offset).toBeGreaterThan(0.2);
      for (let i = 0; i < 40 && motion.offset; i++) {
        const previous = motion.offset;
        now += step;
        tick(now);
        expect(motion.offset).toBeLessThan(previous);
        expect(motion.offset).toBeGreaterThanOrEqual(0);
      }
      expect(motion.offset).toBe(0);
      expect(inner.style.translate).toBe("");
      motion.grow(inner, 400, true);
      expect(motion.offset).toBe(26);
      motion.cancel();
      expect(inner.style.translate).toBe("");
    }
  });

  it("uses only the available gap above a new bubble and releases prior virtual rows on interruption", () => {
    const inner = document.createElement("div");
    const previous = document.createElement("div");
    const incoming = document.createElement("div");
    previous.className = "companion-vrow";
    incoming.className = "companion-outbox-entry";
    previous.style.paddingBottom = incoming.style.paddingTop = "10px";
    inner.append(previous, incoming);
    document.body.append(inner);
    const motion = createTailMotion();
    try {
      motion.grow(inner, 56, false, incoming);
      expect(motion.offset).toBe(36);
      expect(previous.style.translate).toBe("0 14px");
      expect(incoming.style.translate).toBe("");
      motion.cancel();
      expect(previous.style.translate).toBe("");
      previous.style.paddingBottom = incoming.style.paddingTop = "2px";
      motion.grow(inner, 56, false, incoming);
      expect(previous.style.translate).toBe("");
    } finally {
      motion.cancel();
      inner.remove();
    }
  });

  it("eases only live growth, cancels on scroll and skips reduced motion", async () => {
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const inner = container.querySelector<HTMLElement>(".companion-stream-inner")!;
    let height = 1200;

    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
      scrollTop: { value: 800, writable: true },
    });
    fireEvent.scroll(scroll);
    const update = (text: string) => act(() => pushNextMessage(makeCompanionMessage(2, text)));
    // The browser may clamp the offset while a multiline composer folds.
    scroll.scrollTop = 720;
    height += 25;
    update("A longer second line");
    expect(scroll.scrollTop).toBe(825);
    expect(inner.style.translate).toBe("0 25px");
    update("A longer second line");
    expect(inner.style.translate).toBe("0 25px");
    height += 25;
    update("New final line");
    const offset = Number.parseFloat(inner.style.translate.split(" ")[1]!);
    expect(offset).toBeGreaterThanOrEqual(25);
    expect(offset).toBeLessThanOrEqual(36);
    expect(scroll.scrollTop).toBe(850);
    fireEvent.wheel(scroll, { deltaY: -15 });
    expect(inner.style.translate).toBe("");
    expect(scroll.scrollTop).toBeCloseTo(850 - offset);
    scroll.scrollTop = 795;
    fireEvent.scroll(scroll);
    height += 25;
    update("While reading");
    expect(scroll.scrollTop).toBe(795);
    scroll.scrollTop = 875;
    fireEvent.scroll(scroll);
    const query = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((s) =>
      s.includes("reduced-motion") ? ({ ...query(s), matches: true } as MediaQueryList) : query(s),
    );
    height += 25;
    update("Reduced motion");
    expect(scroll.scrollTop).toBe(900);
    expect(inner.style.translate).toBe("");
  });
  it("suppresses onMarkRead while window is unfocused or hidden and fires immediately upon focus/visibility recovery", async () => {
    let focused = false;
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    const { Harness, onMarkRead, pushNextMessage } = liveStream();
    const ctx = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await act(async () => {
      await Promise.resolve();
    });

    // Unfocused window suppresses onMarkRead
    expect(onMarkRead).not.toHaveBeenCalled();

    // Regaining window focus fires onMarkRead(2) immediately
    act(() => {
      focused = true;
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(1));
    expect(onMarkRead).toHaveBeenLastCalledWith(2);

    // Hiding document suppresses onMarkRead for new messages until visible again
    act(() => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      pushNextMessage(makeCompanionMessage(3, "Arrived while hidden"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    act(() => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(2));
    expect(onMarkRead).toHaveBeenLastCalledWith(3);
  });

  it("suppresses onMarkRead while Settings or Onboarding overlay is open and fires immediately on close", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { Harness, onMarkRead, pushNextMessage } = liveStream();
    let seededSettings = false;
    const ctx = mountWithShell(({ ui }) => {
      if (!seededSettings) {
        seededSettings = true;
        ui.getState().set(() => ({ settings: "general" }));
      }
      return <Harness />;
    }, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).not.toHaveBeenCalled();

    // Close Settings -> onMarkRead(2) fires immediately
    act(() => {
      ctx.ui.getState().set(() => ({ settings: null }));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(1));
    expect(onMarkRead).toHaveBeenLastCalledWith(2);

    // Open Onboarding -> new message does NOT auto-markRead until Onboarding closes
    act(() => {
      ctx.ui.getState().set(() => ({ onboarding: true }));
    });
    act(() => {
      pushNextMessage(makeCompanionMessage(3, "Unread during onboarding"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    act(() => {
      ctx.ui.getState().set(() => ({ onboarding: false }));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(2));
    expect(onMarkRead).toHaveBeenLastCalledWith(3);
  });
});
