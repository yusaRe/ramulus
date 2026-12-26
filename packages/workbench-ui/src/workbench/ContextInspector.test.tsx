import { createHostStore } from "@ramulus/client";
import type { AgentContextDetail } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { ContextInspector } from "./ContextInspector.tsx";
import { ContextRing } from "./ContextRing.tsx";
import { agentKey, contextKey, fileKey } from "./keys.ts";
import { ContextInspector as ContextInspectorSurface } from "./lazy-surfaces.ts";
import { consumeConversationJump } from "./model/conversation-jump.ts";

afterEach(() => {
  cleanup();
});

function makeHarness(opts?: {
  locale?: "en" | "zh-CN";
  overrideDetail?: (agentId: string) => Promise<AgentContextDetail>;
}) {
  const client = createFixtureClient({ script: false });
  if (opts?.overrideDetail) {
    client.agentContextDetail = opts.overrideDetail;
  }
  const host = createHostStore(client);
  const i18n = createI18n(opts?.locale ?? "en");
  const ui = createUiStore(null);
  const openTab = vi.fn();
  const go = vi.fn();

  function ShellInner({ children }: { children: React.ReactNode }) {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      platform: webPlatform(),
      overlays,
      t: i18n.t,
      openTab,
      go,
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        {children}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  function ShellHarness({ children }: { children: React.ReactNode }) {
    return (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <OverlayProvider>
            <ShellInner>{children}</ShellInner>
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>
    );
  }

  async function startReady() {
    host.start();
    await waitFor(() => expect(host.getState().agents.length).toBeGreaterThan(0));
  }

  return { host, i18n, ui, openTab, go, ShellHarness, startReady };
}

describe("L1 + L2 Split-pane ContextInspector & one-click entry points", () => {
  it("renders L1 occupancy, drift banner, L2 rules/capabilities/trajectory/consumers, and wires click-to-open & click-to-jump", async () => {
    const { host, openTab, ShellHarness, startReady } = makeHarness({ locale: "en" });
    await startReady();
    try {
      const coord = host.getState().agents.find((a) => a.id === "a-wiki");
      expect(coord).toBeDefined();

      render(
        <ShellHarness>
          <ContextInspector wsId={coord?.workspaceId ?? null} agentId={coord?.id ?? null} />
        </ShellHarness>,
      );

      // L1 hero readout (no noisy top-level drift callout banner)
      await waitFor(() => expect(screen.getByRole("heading", { name: coord?.title ?? "" })).toBeTruthy());
      await waitFor(() => expect(document.querySelector(".ctxi-seg-bar")).not.toBeNull());
      expect(document.querySelector(".ctxi-drift")).toBeNull();

      // Interactive segmented bar scales proportionally to contextWindow (not 100% full), dims siblings on hover,
      // and clicking external runtime unfolds formula tray
      const usedTrack = document.querySelector<HTMLElement>(".ctxi-seg-used");
      expect(usedTrack).not.toBeNull();
      expect(Number.parseFloat(usedTrack?.style.width ?? "100")).toBeLessThan(80);
      const segButtons = document.querySelectorAll<HTMLButtonElement>(".ctxi-seg");
      expect(segButtons.length).toBeGreaterThanOrEqual(3);
      const segment = segButtons[0] as HTMLButtonElement;
      fireEvent.pointerOver(segment, { pointerType: "touch" });
      fireEvent.mouseEnter(segment);
      expect(document.querySelector(".ctxi-legend-item.is-lit, .ctxi-seg.is-dim")).toBeNull();
      fireEvent.pointerOver(segment, { pointerType: "mouse" });
      expect(segButtons[1]?.classList.contains("is-dim")).toBe(true);
      fireEvent.pointerOut(segment, { pointerType: "mouse" });
      expect(segButtons[1]?.classList.contains("is-dim")).toBe(false);
      const extSeg = document.querySelector<HTMLButtonElement>('.ctxi-seg[data-seg="external"]');
      expect(extSeg).not.toBeNull();
      fireEvent.click(extSeg as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector(".ctxi-runtime-tray")).not.toBeNull());

      // L2 startup rules: clicking AGENTS.md expands concentric preview drawer; clicking Open file opens file tab
      const agentsMdBtn = await waitFor(() => {
        const btn = Array.from(document.querySelectorAll<HTMLButtonElement>("button.ctxi-row.is-acc")).find((b) =>
          b.textContent?.includes("AGENTS.md"),
        );
        expect(btn).toBeTruthy();
        return btn as HTMLButtonElement;
      });
      fireEvent.click(agentsMdBtn);
      await waitFor(() => expect(document.querySelector(".ctxi-drawer .ctxi-preview")).not.toBeNull());
      const openFileBtn = screen.getByRole("button", { name: "Open file" });
      fireEvent.click(openFileBtn);
      expect(openTab).toHaveBeenCalledWith(fileKey(coord?.workspaceId ?? "", "AGENTS.md"), { dest: "workbench" });

      // L2 capabilities: clicking a Skill chip opens glass popover in place instead of abruptly leaving Workbench
      const skillChip = screen.getByRole("button", { name: "release-checklist" });
      fireEvent.click(skillChip);
      await waitFor(() => expect(document.querySelector(".ctxi-pop")).not.toBeNull());
      expect(document.querySelector(".ctxi-pop")?.textContent).toContain("release-checklist");

      // L2 capabilities: ramulus-env Disclosure uses styled .rm-disc with outline chevron (zero raw triangles)
      const disc = document.querySelector<HTMLDetailsElement>(".rm-disc.ctxi-disc");
      expect(disc).not.toBeNull();
      expect(disc?.querySelector(".rm-disc-chev")).not.toBeNull();
      const discSummary = disc?.querySelector("summary");
      expect(discSummary).not.toBeNull();
      fireEvent.click(discSummary as HTMLElement);
      await waitFor(() => expect(disc?.querySelector(".ctxi-chip-wrap")).not.toBeNull());

      // L2 MCP server row expands inline drawer showing exposed tool chips
      const githubMcpBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button.ctxi-row.is-acc")).find(
        (b) => b.textContent?.includes("github"),
      );
      expect(githubMcpBtn).toBeTruthy();
      fireEvent.click(githubMcpBtn as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector(".ctxi-tool-chip")).not.toBeNull());

      // L2 Hook row expands inline drawer showing command preview
      const hookBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button.ctxi-row.is-acc")).find((b) =>
        b.textContent?.includes("biome-after-edit"),
      );
      expect(hookBtn).toBeTruthy();
      fireEvent.click(hookBtn as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector(".ctxi-preview.is-compact")).not.toBeNull());

      // L2 Turn Trajectory sparkline: clicking a turn point schedules conversation jump and focuses Conversation tab
      const sparkHits = document.querySelectorAll<HTMLButtonElement>(".ctxi-spark-hit");
      expect(sparkHits.length).toBeGreaterThanOrEqual(2);
      fireEvent.click(sparkHits[0] as HTMLButtonElement);
      expect(openTab).toHaveBeenCalledWith(agentKey("a-wiki"), { dest: "workbench" });
      const jumpFromSpark = consumeConversationJump("a-wiki");
      expect(jumpFromSpark?.turnIndex).toBeGreaterThanOrEqual(1);

      // L2 Top Consumers: category filter pills slice consumers and clicking jumps to adjacent Conversation pane
      const toolsTab = document.querySelector<HTMLButtonElement>('.ctxi-filter-pill[role="tab"]:nth-child(2)');
      if (toolsTab) {
        fireEvent.click(toolsTab);
        expect(toolsTab.getAttribute("aria-selected")).toBe("true");
      }
      openTab.mockClear();
      const consumerBtn = document.querySelector<HTMLButtonElement>(".ctxi-consumer-wrap > button.ctxi-row");
      expect(consumerBtn).not.toBeNull();
      fireEvent.click(consumerBtn as HTMLButtonElement);
      expect(openTab).toHaveBeenCalledWith(agentKey("a-wiki"), { dest: "workbench" });
      const jumpFromConsumer = consumeConversationJump("a-wiki");
      expect(jumpFromConsumer).not.toBeNull();
    } finally {
      host.stop();
    }
  });

  it.each([null, 6198])("uses the live compaction result (%s) over a stale window and cache", async (after) => {
    const { host, ShellHarness, startReady } = makeHarness();
    await startReady();
    try {
      const agent = host.getState().agents.find((a) => a.id === "a-wiki")!;
      agent.lastContextUsage = {
        inputTokens: after ?? 0,
        outputTokens: 0,
        contextTokens: after,
        contextWindow: 475000,
        breakdownAvailable: false,
        compaction: { tokensBefore: 387521 },
        updatedAt: Date.now(),
      };
      render(
        <ShellHarness>
          <ContextInspector agentId={agent.id} wsId={agent.workspaceId} />
          <ContextRing agentId={agent.id} contextUsage={agent.lastContextUsage} canCompact />
        </ShellHarness>,
      );
      const ring = document.querySelector<HTMLButtonElement>("button.ring")!;
      fireEvent.click(ring);
      const status = after === null ? /Waiting for updated usage/ : /387.5k → 6.2k/;
      await waitFor(() => expect(document.querySelector(".ctxi-hero")?.textContent).toMatch(status));
      await waitFor(() => expect(document.querySelector(".ctx-pop")?.textContent).toMatch(status));
      expect(document.querySelector(".ctxi-seg-bar, .ctx-bar-seg, .ctxi-hero-note.is-warn, .ring.is-warn")).toBeNull();
      expect(document.querySelector(".ctxi-hero")?.textContent).not.toMatch(/Cache/);
      expect(!!document.querySelector(".ctx-bar")).toBe(after !== null);
      expect(ring.textContent).toBe(after === null ? "—" : "1%");
      expect(document.querySelector(".ctxi-hero-num")?.textContent).toBe(after === null ? undefined : "6.2k");
    } finally {
      host.stop();
    }
  });

  it("opens split-pane ContextInspector directly from ContextRing popover and via modifier-click", async () => {
    const { host, openTab, ShellHarness, startReady } = makeHarness({ locale: "en" });
    await startReady();
    try {
      const coord = host.getState().agents.find((a) => a.id === "a-wiki");
      expect(coord).toBeDefined();

      render(
        <ShellHarness>
          <ContextRing
            {...(coord?.id ? { agentId: coord.id } : {})}
            usage={coord?.usage ?? null}
            {...(coord?.lastContextUsage !== undefined ? { contextUsage: coord.lastContextUsage } : {})}
            canCompact
          />
        </ShellHarness>,
      );

      const ringBtn = document.querySelector<HTMLButtonElement>("button.ring");
      expect(ringBtn).not.toBeNull();

      // 1. Modifier-click jumps straight into split-pane Context Inspector
      fireEvent.click(ringBtn as HTMLButtonElement, { metaKey: true });
      expect(openTab).toHaveBeenCalledWith(contextKey("a-wiki"), { dest: "workbench", beside: true });
      openTab.mockClear();

      // 2. Normal click opens popover -> clicking Inspect full context opens split-pane and closes popover
      fireEvent.click(ringBtn as HTMLButtonElement);
      const inspectBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".ctx-pop .ctx-inspect-btn");
        expect(el).not.toBeNull();
        return el as HTMLButtonElement;
      });
      fireEvent.click(inspectBtn);
      expect(openTab).toHaveBeenCalledWith(contextKey("a-wiki"), { dest: "workbench", beside: true });
      await waitFor(() => expect(document.querySelector(".ctx-pop")).toBeNull());
    } finally {
      host.stop();
    }
  });

  it("renders workspace-only fallback when opened without an Agent and recovers from fetch errors", async () => {
    let attempts = 0;
    const baseClient = createFixtureClient({ script: false });
    const { host, ShellHarness, startReady } = makeHarness({
      locale: "zh-CN",
      overrideDetail: async (agentId) => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary network blip");
        const fn = baseClient.agentContextDetail;
        if (!fn) throw new Error("missing");
        return fn.call(baseClient, agentId);
      },
    });
    await startReady();
    try {
      const ws = host.getState().workspaces[0];
      const agent = host.getState().agents[0];
      expect(ws).toBeDefined();
      expect(agent).toBeDefined();

      // 1. Workspace-only fallback
      const { rerender } = render(
        <ShellHarness>
          <ContextInspector wsId={ws?.id ?? null} agentId={null} />
        </ShellHarness>,
      );
      expect(screen.getByText("工作区上下文")).toBeTruthy();

      // 2. Error state followed by Retry recovery
      rerender(
        <ShellHarness>
          <ContextInspector wsId={agent?.workspaceId ?? null} agentId={agent?.id ?? null} />
        </ShellHarness>,
      );
      const retryBtn = await waitFor(() => screen.getByRole("button", { name: "重试" }));
      fireEvent.click(retryBtn);
      await waitFor(() => expect(document.querySelector(".ctxi-hero")).not.toBeNull());
      expect(attempts).toBeGreaterThanOrEqual(2);
    } finally {
      host.stop();
    }
  });

  it("opens split-pane ContextInspector beside the active Conversation from the Right Inspector", async () => {
    await ContextInspectorSurface.preload();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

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

      const inspectHeroBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".struct-hero-acts .struct-inspect-btn");
        expect(el).not.toBeNull();
        return el as HTMLButtonElement;
      });
      fireEvent.click(inspectHeroBtn);

      await waitFor(() => expect(document.querySelectorAll(".stage .pane")).toHaveLength(2));
      await waitFor(() => {
        const detail = document.querySelector(".ctxi-hero")?.closest(".pane");
        const conversation = document.querySelector(".composer button.ring")?.closest(".pane");
        expect(detail?.querySelector(".ctxi-seg-bar")).toBeTruthy();
        expect(conversation).toBeTruthy();
        expect(detail).not.toBe(conversation);
      });
    } finally {
      store.stop();
    }
  });

  it("omits pane header context button, renders quiet zero-usage icon trigger, supports queued compact in ContextInspector, and formats compact range toast", async () => {
    const { host, openTab, ShellHarness, startReady } = makeHarness({ locale: "en" });
    await startReady();
    try {
      // 1. Zero-usage agent renders a quiet icon-only .ctx-entry-pill (no text label) in Composer and opens split-pane ContextInspector directly
      const { unmount } = render(
        <ShellHarness>
          <ContextRing agentId="a-wiki" paneId="p-main" usage={null} contextUsage={null} />
        </ShellHarness>,
      );
      const idleBtn = document.querySelector<HTMLButtonElement>("button.ctx-entry-pill");
      expect(idleBtn).not.toBeNull();
      expect(idleBtn?.querySelector(".ring-val")).toBeNull();
      fireEvent.click(idleBtn as HTMLButtonElement);
      expect(openTab).toHaveBeenCalledWith(contextKey("a-wiki"), {
        dest: "workbench",
        beside: { paneId: "p-main" },
      });
      unmount();

      // 2. External Claude agent displays native system-prompt delivery badge and workspace rules without exposing disconnected built-in engine
      expect(host.getState().executors.some((e) => e.id === "ramulus" || e.kind === "builtin")).toBe(false);
      const ws0 = host.getState().workspaces[0];
      expect(ws0).toBeDefined();
      const created = await host.command("agent.create", {
        workspaceId: ws0!.id,
        executor: "claude",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Inspect external agent context delivery",
        mentions: [],
      });
      const claudeAgentId = created.result?.agentId ?? null;
      expect(claudeAgentId).toBeTruthy();
      await waitFor(() => expect(host.getState().agents.some((a) => a.id === claudeAgentId)).toBe(true));
      render(
        <ShellHarness>
          <ContextInspector wsId={ws0?.id ?? null} agentId={claudeAgentId} />
        </ShellHarness>,
      );
      await waitFor(() => expect(document.body.textContent).toContain("Native system append"));
    } finally {
      host.stop();
    }

    cleanup();

    // 3. Full Workbench pane .tacts MUST NOT render a Context pill; open ContextInspector via ContextRing popover
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

      await waitFor(() => expect(document.querySelector(".composer button.ring")).not.toBeNull());
      expect(document.querySelector('.stage .pane .tacts [data-act="inspect-context"]')).toBeNull();

      // Open ContextInspector side-by-side via ContextRing popover
      fireEvent.click(document.querySelector<HTMLButtonElement>(".composer button.ring")!);
      const inspectBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".ctx-pop .ctx-inspect-btn");
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(inspectBtn);

      await waitFor(() => expect(document.querySelectorAll(".stage .pane")).toHaveLength(2));
      await waitFor(() => expect(document.querySelector(".ctxi-hero")).not.toBeNull());

      // While running, Compact inside ContextInspector is ENABLED and queues compaction optimistically
      const compactBtnRunning = screen.getByRole("button", { name: "压缩上下文" }) as HTMLButtonElement;
      expect(compactBtnRunning.disabled).toBe(false);
      fireEvent.click(compactBtnRunning);
      await waitFor(() => expect(document.querySelector('.queue-dock .qrow[data-action="compact"]')).not.toBeNull());
      const queuedBtn = await waitFor(() => screen.getByRole("button", { name: "已排队压缩" }));
      // Clicking queued button withdraws it cleanly
      fireEvent.click(queuedBtn);
      await waitFor(() => expect(document.querySelector('.queue-dock .qrow[data-action="compact"]')).toBeNull());

      // Stop the running turn via real stop button, then click Compact inside ContextInspector for immediate compaction
      const stopBtn = document.querySelector<HTMLButtonElement>(".composer .stopb");
      if (stopBtn) fireEvent.click(stopBtn);
      const compactBtn = await waitFor(() => {
        const btn = screen.getByRole("button", { name: "压缩上下文" }) as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
        return btn;
      });
      fireEvent.click(compactBtn);
      await waitFor(() => expect(document.body.textContent).toMatch(/上下文已压缩（.*→.*tokens）/));
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
