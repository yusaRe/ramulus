// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostStore } from "@ramulus/client";
import type { GenuiSurfaceDocument } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Window as TestWindow } from "happy-dom";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { Markdown, stabilizeStreamingMarkdown } from "../../markdown.tsx";
import { webPlatform } from "../../platform.ts";
import { createShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../actions.tsx";
import {
  formatChatAsHtml,
  formatChatAsMarkdown,
  markdownToPlainText,
  markdownToRichHtml,
  stripMarkdownForSpeech,
} from "../export-chat.ts";
import { workbenchDest } from "../index.tsx";
import {
  buildGenuiSrcDoc,
  buildGenuiStreamingShellDoc,
  buildStandaloneGenuiExportHtml,
  GENUI_MAX_INLINE_HEIGHT,
  GENUI_OFFLINE_CSP,
  inferGenuiLibs,
  readRamulusVisualSnapshot,
  subscribeRamulusVisualTheme,
} from "./genui-kit.ts";
import { loadOfflineGenuiLibs } from "./genui-libs.ts";
import { patchGenuiSurfaceState, readGenuiSurfaceState, resetGenuiSurfaceStateStoreForTests } from "./genui-state.ts";
import { ImageLightboxProvider } from "./ImageLightbox.tsx";
import { bytesToBase64, InlineGenui } from "./InlineGenui.tsx";
import * as InlineMermaidMod from "./InlineMermaid.tsx";
import { MediaPreviewProvider, preloadMediaPreviewModal } from "./MediaPreviewOverlay.tsx";
import { buildReactSandboxDoc } from "./react-sandbox.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderInWorkbench(
  ui: React.ReactNode,
  client = createFixtureClient({ script: false, latencyMs: 0 }),
  platform = webPlatform(),
) {
  const i18n = createI18n("zh-CN");
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const uiStore = createUiStore(null);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui: uiStore,
      host: store,
      overlays,
      platform,
      dests: { workbench: workbenchDest() } as never,
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <ImageLightboxProvider>
          <MediaPreviewProvider>
            {ui}
            <OverlayLayer />
          </MediaPreviewProvider>
        </ImageLightboxProvider>
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={uiStore}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  return {
    ...utils,
    client,
    store,
    dispose: () => {
      store.stop();
      client.dispose();
    },
  };
}

describe("ramulus-genui Workbench rendering, live theme kit, security invariants & bridge", () => {
  it.each(["light", "dark"] as const)("uses Workbench defaults before %s CSS is ready", (appearance) => {
    const snapshot = readRamulusVisualSnapshot({ appearance });
    expect(snapshot.glassSurface).toBe(0);
    expect(snapshot.glass).toBe("off");
    expect(snapshot.tokens["--glass-blur"]).toBe("none");
    expect(snapshot.tokens["--stage-tl"]).toBe("0");
    expect(snapshot.tokens["--stage-card"]).toContain("var(--raised)");
  });

  it("passes the shell's effective safe areas to fullscreen video controls", () => {
    const style = document.documentElement.style;
    const before = style.cssText;
    const insets = { "--sat-eff": "28px", "--sar": "12px", "--sab-eff": "34px", "--sal": "16px" };
    try {
      for (const [key, value] of Object.entries(insets)) style.setProperty(key, value);
      expect(readRamulusVisualSnapshot().tokens).toMatchObject(insets);
      style.setProperty("--sab-eff", "20px");
      expect(readRamulusVisualSnapshot().tokens["--sab-eff"]).toBe("20px");
    } finally {
      style.cssText = before;
    }
  });

  it("resizes inline video when the shell height changes without changing the layout tier", async () => {
    const root = document.documentElement;
    const notify = vi.fn();
    const unsubscribe = subscribeRamulusVisualTheme(notify);
    try {
      root.dataset.tier = "medium-dock";
      root.dataset.vhBand = "tall";
      const height = () => readRamulusVisualSnapshot().tokens["--rm-media-max-height"];
      expect(height()).toBe("480px");
      await waitFor(() => expect(notify).toHaveBeenCalled());
      notify.mockClear();
      root.dataset.vhBand = "tight";
      expect(height()).toBe("400px");
      await waitFor(() => expect(notify).toHaveBeenCalled());
      root.dataset.tier = "mobile";
      expect(height()).toBe("240px");
      expect(readRamulusVisualSnapshot().tokens["--rm-media-layout"]).toBe("compact");
      root.dataset.vhBand = "tall";
      expect(height()).toBe("480px");
      expect(readRamulusVisualSnapshot().tokens["--rm-media-layout"]).toBe("auto");
    } finally {
      unsubscribe();
      delete root.dataset.tier;
      delete root.dataset.vhBand;
    }
  });

  it("updates the sandbox's system bar insets when the device rotates", () => {
    const { style } = document.documentElement;
    const before = style.cssText;
    try {
      style.setProperty("--sat", "24px");
      style.setProperty("--sab", "48px");
      expect(readRamulusVisualSnapshot().tokens).toMatchObject({ "--sat": "24px", "--sab": "48px" });
      style.setProperty("--sab", "0px");
      style.setProperty("--sar", "48px");
      expect(readRamulusVisualSnapshot().tokens).toMatchObject({ "--sab": "0px", "--sar": "48px" });
    } finally {
      style.cssText = before;
    }
  });

  it("updates embedded cards when native transparency or the backdrop changes without inline style edits", async () => {
    const root = document.documentElement;
    root.style.setProperty("--glass-surface", "0.75");
    const notify = vi.fn();
    const unsubscribe = subscribeRamulusVisualTheme(notify);
    try {
      const initial = readRamulusVisualSnapshot();
      root.dataset.backdropActive = "true";
      expect(readRamulusVisualSnapshot()).not.toBe(initial);
      await waitFor(() => expect(notify).toHaveBeenCalled());
      root.dataset.nativeReducedTransparency = "true";
      await waitFor(() =>
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ glass: "off", glassSurface: 0, reducedTransparency: true }),
        ),
      );
      const solid = readRamulusVisualSnapshot();
      expect(solid.tokens["--stage-tl"]).toBe("0");
      expect(solid.tokens["--glass-bnav"]).toBe("var(--raised)");
      expect(solid.tokens["--code-fill"]).toBe("var(--code-surface)");
      expect(solid.tokens["--stage-inset"]).toBe("var(--inset)");
      expect(solid.tokens["--control-fill"]).toBe("var(--raised)");
      delete root.dataset.nativeReducedTransparency;
      await waitFor(() =>
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ glassSurface: 0.75, reducedTransparency: false }),
        ),
      );
    } finally {
      unsubscribe();
      root.style.removeProperty("--glass-surface");
      delete root.dataset.nativeReducedTransparency;
      delete root.dataset.backdropActive;
    }
  });

  it("refreshes live frames when a custom palette is edited in place or the backdrop changes", async () => {
    const root = document.documentElement;
    const notify = vi.fn();
    const unsubscribe = subscribeRamulusVisualTheme(notify);
    const style = document.createElement("style");
    try {
      root.dataset.customTheme = "true";
      root.dataset.customThemeRev = "1";
      root.dataset.backdrop = "aurora";
      style.textContent = ":root { --brand-accent: #367456; --source-keyword: #623687; }";
      document.head.appendChild(style);
      const first = readRamulusVisualSnapshot();
      expect(first.chartColors[0]).toBe("#367456");
      expect(first.tokens["--source-keyword"]).toBe("#623687");
      await waitFor(() => expect(notify).toHaveBeenCalled());
      notify.mockClear();

      style.textContent = ":root { --brand-accent: #984265; }";
      root.dataset.customThemeRev = "2";
      expect(readRamulusVisualSnapshot().tokens["--chart-1"]).toBe("#984265");
      await waitFor(() => expect(notify).toHaveBeenCalled());
      expect(notify.mock.lastCall?.[0].chartColors[0]).toBe("#984265");
      notify.mockClear();

      root.dataset.backdrop = "custom";
      await waitFor(() => expect(notify).toHaveBeenCalled());
    } finally {
      unsubscribe();
      style.remove();
      delete root.dataset.customTheme;
      delete root.dataset.customThemeRev;
      delete root.dataset.backdrop;
    }
  });

  it("keeps code on the reading stage when only the window chrome is opaque", () => {
    const root = document.documentElement;
    try {
      root.style.setProperty("--stage-tl", "0.4");
      root.dataset.glass = "off";
      const stageOnly = readRamulusVisualSnapshot();
      expect(stageOnly.tokens["--control-fill"]).toBe("var(--raised)");
      expect(stageOnly.tokens["--code-fill"]).toContain("--stage-tl-curve");
      expect(stageOnly.tokens["--stage-inset"]).toContain("--stage-tl-curve");
      delete root.dataset.glass;
      root.style.setProperty("--glass-surface", "0.75");
      root.dataset.stageGlass = "off";
      const chromeOnly = readRamulusVisualSnapshot();
      expect(chromeOnly.tokens["--code-fill"]).toBe("var(--code-surface)");
      expect(chromeOnly.tokens["--stage-inset"]).toBe("var(--inset)");
      expect(chromeOnly.tokens["--control-fill"]).toContain("--glass-surface-curve");
    } finally {
      root.style.removeProperty("--glass-surface");
      root.style.removeProperty("--stage-tl");
      delete root.dataset.glass;
      delete root.dataset.stageGlass;
    }
  });

  it("builds strict offline byte-0 CSP srcDoc with native Ramulus tokens, .rm-* kit, and window.ramulus bridge", () => {
    document.documentElement.dataset.theme = "ramulus";
    document.documentElement.dataset.appearance = "dark";
    const snap = readRamulusVisualSnapshot();
    expect(snap.palette).toBe("ramulus");
    expect(snap.appearance).toBe("dark");
    expect(snap.chartColors).toHaveLength(6);

    const doc = buildGenuiSrcDoc('<div class="rm-card"><div class="rm-title">Hello</div></div>', {
      nonce: "test-nonce-1",
      snapshot: snap,
    });
    expect(doc.indexOf(GENUI_OFFLINE_CSP)).toBeGreaterThan(0);
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf('<div class="rm-card">'));
    expect(doc).toContain("connect-src 'none'");
    expect(doc).toContain("--chart-1:");
    expect(doc).toContain("--glass-sheen-pop:");
    expect(doc).toContain("--glass-highlight:");
    expect(doc).toContain("--glass-lens-bg:");
    expect(doc).toContain("--stage-rim:");
    expect(doc).toContain("--stage-card:");
    expect(doc).toContain("--stage-inset:");
    expect(doc).toMatch(/:where\(\.rm-card\)\s*\{[^}]*--rm-block-fill:var\(--stage-inset/);
    expect(doc).toContain("--control-fill:");
    expect(doc).toContain("--code-fill:");
    expect(doc).toMatch(/\.rm-code-card,\.rm-diff-card\s*\{[^}]*background:var\(--rm-code-fill\)/);
    expect(doc).not.toMatch(/\.rm-code-scroll,\.rm-diff-scroll\s*\{[^}]*background:/);
    expect(doc).toContain("color:var(--source-keyword,var(--brand-accent))");
    expect(doc).toContain(".rm-card{");
    expect(doc).toContain("background:var(--stage-card,var(--raised));");
    expect(doc).toContain(".rm-glass{");
    expect(doc).toContain(".rm-glass-pill{");
    expect(doc).toContain(".rm-glass-sheet{");
    expect(doc).toContain(".rm-media-stage:focus:not(:focus-visible){box-shadow:none;}");
    expect(doc).toMatch(/\.rm-media-stage,\.rm-audio-inline[^}]+user-select:none;[^}]+tap-highlight-color:transparent/);
    expect(doc).toContain(".rm-media-cover:focus-visible");
    expect(doc).toContain(".rm-media-hud .rm-media-scrub:focus-visible{box-shadow:inset 0 0 0 2px var(--text)");
    expect(doc).toContain(".rm-media-hud .rm-media-scrub-fill{background:var(--text);box-shadow:none;}");
    expect(doc).not.toContain("0 0 10px color-mix(in oklab,var(--brand-accent) 34%,transparent)");
    expect(doc).toContain(".rm-media-hud-btn:focus:not(:focus-visible){outline:none;box-shadow:none;}");
    expect(doc).toContain("global.ramulus");
    expect(doc).toContain("ramulus:theme");
    expect(doc).toContain("renderIconSvg");
    expect(doc).toContain("data-rm-ic");
    expect(doc).toContain('"branch":');
    expect(doc).toContain("unhandledrejection");
    expect(doc).toContain("is-zoomable");
    expect(doc).toContain("hydrateZoomableMedia");
    expect(doc).toContain("serializeSvgElement");
    expect(doc).toContain("XMLSerializer");
    expect(doc).toContain("measureContentHeight");
    expect(doc).toContain("lockUntil");
    expect(doc).toContain(':root[data-tier="mobile"] .rm-card');
    // Every injected <script> block in buildGenuiSrcDoc must parse as valid JS (catches template-literal escape bugs)
    const scriptMatches = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }

    // Standalone export embeds captured Mermaid SVGs instead of falling back to plain <pre>
    const exported = buildStandaloneGenuiExportHtml(
      { title: "Arch Export", html: '<div id="g"></div>', libs: [] },
      snap,
      undefined,
      { mermaidSvgs: new Map([["flowchart LR; A-->B", '<svg data-exported="mmd-ok"></svg>']]) },
    );
    expect(exported).toContain('data-exported=\\"mmd-ok\\"');

    // Collapsing glass to "off" collapses all Liquid Glass tokens to solid opaque defaults
    document.documentElement.dataset.glass = "off";
    const solidSnap = readRamulusVisualSnapshot();
    expect(solidSnap.glass).toBe("off");
    expect(solidSnap.glassSurface).toBe(0);
    expect(solidSnap.tokens["--glass-blur"]).toBe("none");
    expect(solidSnap.tokens["--glass-highlight"]).toBe("none");
    expect(solidSnap.tokens["--glass-pop"]).toBe("var(--raised)");
    delete document.documentElement.dataset.glass;
  });

  it("keeps GenUI reading cards stage-adaptive and restores a solid card when stage transparency is disabled", () => {
    const root = document.documentElement;
    root.style.setProperty("--stage-tl", "0.4");
    const initial = readRamulusVisualSnapshot();
    expect(initial.tokens["--stage-card"]).toContain("var(--raised)");
    expect(initial.tokens["--stage-card"]).toContain("var(--stage-tl-curve)");

    root.dataset.stageGlass = "off";
    const solid = readRamulusVisualSnapshot();
    expect(solid.tokens["--stage-card"]).toBe("var(--raised)");
    expect(solid.tokens["--stage-panel"]).toBe("var(--surface)");
    delete root.dataset.stageGlass;
    root.style.removeProperty("--stage-tl");
  });

  it("lazily loads all 6 offline GenUI libraries with syntactically valid JS and without network fetches", async () => {
    const scripts = await loadOfflineGenuiLibs(["chart", "d3", "katex", "marked", "react", "three"]);
    expect(scripts.chart).toContain("ramulusAnnotations");
    expect(scripts.d3).toContain("ramulus.d3");
    expect(scripts.katex).toContain('output: "mathml"');
    expect(scripts.marked).toContain("ramulus.markdown");
    expect(scripts.react).toContain("createRoot");
    expect(scripts.three).toContain("global.THREE");
    expect(scripts.three).toContain("ramulus.three");
    expect(scripts.three).toContain("resetCamera");
    expect(scripts.three).toContain("isDragging");
    for (const [name, src] of Object.entries(scripts)) {
      expect(() => new Function(src!), `offline GenUI bundle "${name}" must parse cleanly`).not.toThrow();
    }
  });

  it("pauses and resumes a retained GenUI document without changing its source or iframe", () => {
    function Card() {
      const [hidden, setHidden] = useState(false);
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <button type="button" onClick={() => setHidden(!hidden)}>
            Switch tab
          </button>
          <InlineGenui
            directive={{ id: "gen_motion", title: "Live chart" }}
            documentOverride={{
              id: "gen_motion",
              ownerKind: "agent",
              ownerId: "a-1",
              workspaceId: "w-1",
              turnId: null,
              title: "Live chart",
              summary: "",
              kind: "diagram",
              libs: [],
              heightHint: 240,
              sha256: "test",
              sizeBytes: 20,
              createdAt: 1,
              ref: '::genui{id="gen_motion" title="Live chart"}',
              html: "<div>Chart</div>",
            }}
          />
        </TabVisibilityContext.Provider>
      );
    }
    const view = renderInWorkbench(<Card />);
    try {
      const frame = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame")!;
      const doc = frame.getAttribute("srcdoc")!;
      const nonce = /"nonce":"([^"]+)"/.exec(doc)?.[1];
      expect(nonce).toBeTruthy();
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      const button = view.getByText("Switch tab");
      for (const hidden of [true, false]) {
        fireEvent.click(button);
        expect(post).toHaveBeenCalledWith({ __ramulusGenuiMotion: true, nonce, hidden }, "*");
        expect(view.container.querySelector("iframe.genui-frame")).toBe(frame);
        expect(frame.getAttribute("srcdoc")).toBe(doc);
      }
    } finally {
      view.dispose();
    }
  });

  it("authenticates Mermaid Host RPC bridge calls by nonce and returns sanitized SVG", async () => {
    const mermaidSpy = vi
      .spyOn(InlineMermaidMod, "renderMermaidSvgForGenui")
      .mockResolvedValue('<svg data-test="mermaid-ok"><path d="M0 0h10"/></svg>');

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_mermaid_rpc",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Architecture Graph",
      summary: "Client to Host",
      kind: "diagram",
      libs: [],
      heightHint: 240,
      sha256: "def",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_mermaid_rpc" title="Architecture Graph"}',
      html: '<div class="rm-card"><div id="g"></div></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui directive={{ id: "gen_mermaid_rpc", title: "Architecture Graph" }} documentOverride={docOverride} />,
    );

    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).not.toBeNull();
      const srcDoc = iframe!.getAttribute("srcdoc") ?? "";
      const nonce = /"nonce":"([^"]+)"/.exec(srcDoc)?.[1] ?? "";
      expect(nonce).toBeTruthy();

      const postSpy = vi.spyOn(iframe!.contentWindow!, "postMessage");

      // Wrong nonce MUST be ignored
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiRpc: true,
            nonce: "bad-nonce",
            callId: "rpc-bad",
            method: "mermaid",
            payload: { code: "flowchart LR; A-->B" },
          },
        }),
      );
      expect(mermaidSpy).not.toHaveBeenCalled();

      // Valid nonce triggers Host Mermaid renderer and replies to iframe with nonce + callId
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiRpc: true,
            nonce,
            callId: "rpc-1",
            method: "mermaid",
            payload: { code: "flowchart LR; A-->B" },
          },
        }),
      );

      await waitFor(() => {
        expect(mermaidSpy).toHaveBeenCalledWith("flowchart LR; A-->B");
        expect(postSpy).toHaveBeenCalledWith(
          {
            __ramulusGenuiRpcResult: true,
            nonce,
            callId: "rpc-1",
            ok: true,
            svg: '<svg data-test="mermaid-ok"><path d="M0 0h10"/></svg>',
          },
          "*",
        );
      });
    } finally {
      view.dispose();
    }
  });

  it("renders ::genui{...} inside Markdown via HostClient with sandbox='allow-scripts' (never allow-same-origin) and enforces streaming stability", async () => {
    expect(stabilizeStreamingMarkdown('Intro\n::genui{id="gen_1')).toBe("Intro\n");

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snap = await client.snapshot();
    const agentId = snap.agents[0]!.id;
    const published = await client.publishAgentGenui!(agentId, {
      title: "Latency Breakdown",
      kind: "card",
      summary: "US-East 42ms, EU 68ms",
      libs: [],
      html: '<div class="rm-card"><div class="rm-title">Latency Breakdown</div></div>',
    });

    const view = renderInWorkbench(
      <Markdown text={`Summary:\n\n${published.ref}\n\nNext steps.`} agentId={agentId} />,
      client,
    );
    try {
      await waitFor(() => {
        const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
        expect(iframe?.getAttribute("allow")).toBe("fullscreen");
        expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
        expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
        expect(iframe?.getAttribute("srcdoc")).toContain("Latency Breakdown");
      });

      // Toggle Source view and back to Preview
      const initialFrame = view.container.querySelector("iframe.genui-frame");
      expect(initialFrame).not.toBeNull();
      const sourceBtn = screen.getByRole("button", { name: "查看源码" });
      fireEvent.click(sourceBtn);
      expect(view.container.querySelector(".genui-source-wrap")).not.toBeNull();
      expect(view.container.querySelector("iframe.genui-frame")).toBe(initialFrame);
      expect(view.container.querySelector(".genui-source-surface.is-active")).not.toBeNull();
      const previewBtn = screen.getByRole("button", { name: "返回视图" });
      fireEvent.click(previewBtn);
      expect(view.container.querySelector("iframe.genui-frame")).toBe(initialFrame);
      expect(view.container.querySelector(".genui-preview-surface.is-active")).not.toBeNull();

      // Open Fullscreen Studio Modal and close via Escape
      fireEvent.click(screen.getByRole("button", { name: "全屏查看" }));
      expect(screen.getByRole("dialog", { name: "Latency Breakdown" })).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Latency Breakdown" })).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it("authenticates window.ramulus bridge messages by nonce + source window and dispatches native actions", async () => {
    const onOpenFile = vi.fn();
    const onOpenDiff = vi.fn();
    const onFillComposer = vi.fn();
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_bridge_1",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Interactive Explorer",
      summary: "Explores modules",
      kind: "interactive",
      libs: [],
      heightHint: 280,
      sha256: "abc",
      sizeBytes: 42,
      createdAt: Date.now(),
      ref: '::genui{id="gen_bridge_1" title="Interactive Explorer"}',
      html: '<div class="rm-card">Bridge test</div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_bridge_1", title: "Interactive Explorer" }}
        workspaceId="w-1"
        knownFiles={new Set(["src/app.ts"])}
        onOpenFile={onOpenFile}
        onOpenDiff={onOpenDiff}
        onFillComposer={onFillComposer}
        documentOverride={docOverride}
      />,
    );

    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).not.toBeNull();
      const srcDoc = iframe!.getAttribute("srcdoc") ?? "";
      const nonceMatch = /"nonce":"([^"]+)"/.exec(srcDoc);
      expect(nonceMatch?.[1]).toBeTruthy();
      const nonce = nonceMatch![1]!;

      // Spoofed wrong nonce MUST be ignored
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce: "wrong-nonce",
            action: "fillComposer",
            payload: { text: "spoof" },
          },
        }),
      );
      expect(onFillComposer).not.toHaveBeenCalled();

      // Valid nonce + source window dispatches fillComposer, openFile (validated against knownFiles), and openDiff
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "fillComposer",
            payload: { text: "Adopt option B", append: false },
          },
        }),
      );
      expect(onFillComposer).toHaveBeenCalledWith("Adopt option B", { append: false });

      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openFile",
            payload: { path: "src/app.ts", line: 42 },
          },
        }),
      );
      expect(onOpenFile).toHaveBeenCalledWith("src/app.ts", 42, {});

      // Explicit openFile still opens valid workspace files even when knownFiles is stale
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openFile",
            payload: { path: "src/newly-created.ts", line: 7 },
          },
        }),
      );
      expect(onOpenFile).toHaveBeenCalledWith("src/newly-created.ts", 7, {});

      // Traversal path MUST still be rejected
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openFile",
            payload: { path: "../../../etc/passwd" },
          },
        }),
      );
      expect(onOpenFile).toHaveBeenCalledTimes(2);

      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openDiff",
            payload: { path: "./src/app.ts" },
          },
        }),
      );
      expect(onOpenDiff).toHaveBeenCalledWith("src/app.ts");

      // Height update adjusts iframe height cleanly
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: { __ramulusGenuiHeight: true, nonce, height: 412 },
        }),
      );
      await waitFor(() => {
        expect(iframe!.style.height).toBe("412px");
      });
    } finally {
      view.dispose();
    }
  });

  it("cleanly degrades ::genui{...} directives and fenced ```genui blocks in chat export and speech synthesis", () => {
    const md = [
      "Intro.",
      "",
      '::genui{id="gen_01" title="Revenue Q4"}',
      "",
      '```genui title="Latency Breakdown" kind=chart libs=chart',
      '<div class="rm-card"><canvas id="c"></canvas></div>',
      "```",
      "",
      "```genui",
      '<div class="rm-card"><div class="rm-title">Inferred Heading</div></div>',
      "```",
      "",
      "Done.",
    ].join("\n");
    const plain = markdownToPlainText(md);
    expect(plain).toContain("[Visual: Revenue Q4]");
    expect(plain).toContain("[Visual: Latency Breakdown]");
    expect(plain).toContain("[Visual: Inferred Heading]");
    expect(plain).not.toContain("::genui");
    expect(plain).not.toContain("<canvas");
    const speech = stripMarkdownForSpeech(md);
    expect(speech).toContain("Revenue Q4");
    expect(speech).toContain("Latency Breakdown");
    expect(speech).toContain("Inferred Heading");
    expect(speech).not.toContain("gen_01");
    expect(speech).not.toContain("canvas");
    const rich = markdownToRichHtml(md);
    expect(rich).toContain("Revenue Q4");
    expect(rich).toContain("Latency Breakdown");
    expect(rich).toContain("Inferred Heading");
    expect(rich).not.toContain("::genui");
    expect(rich).not.toContain("<canvas");
  });

  it("renders zero-friction fenced ```genui blocks progressively in a strict nonce-CSP shell and settles cleanly", async () => {
    const preContentMd = [
      "Here is a visual comparison:",
      "",
      '```genui title="Cache Comparison" kind=card height=300',
      "<style>.cmp{display:grid;gap:8px",
    ].join("\n");
    const streamingMd = [
      "Here is a visual comparison:",
      "",
      '```genui title="Cache Comparison" kind=card height=300',
      '<div class="rm-card"><div class="rm-title">Cache Comparison</div>',
    ].join("\n");

    const settledMd = `${streamingMd}\n<p>Redis vs SQLite</p></div>\n\`\`\``;
    let setState!: (next: { text: string; streaming: boolean }) => void;
    function Harness() {
      const [s, setS] = useState({ text: preContentMd, streaming: true });
      setState = setS;
      return <Markdown text={s.text} streaming={s.streaming} />;
    }

    const view = renderInWorkbench(<Harness />);
    try {
      // Before any renderable body content arrives, stay calmly on the skeleton without flashing an empty iframe
      await waitFor(() => {
        expect(view.container.querySelector('[data-genui-streaming="true"]')).toBeTruthy();
      });
      expect(view.container.querySelector("iframe.genui-frame")).toBeNull();
      expect(view.container.textContent).toContain("Cache Comparison");
      expect(view.container.textContent).toContain("正在构建");

      // Once renderable HTML arrives mid-stream, mount the persistent nonce-CSP streaming shell with a status line
      act(() => {
        setState({ text: streamingMd, streaming: true });
      });
      await waitFor(() => {
        expect(view.container.querySelector("iframe.genui-frame.is-streaming-frame")).toBeTruthy();
      });
      const streamFrame = view.container.querySelector("iframe.genui-frame.is-streaming-frame") as HTMLIFrameElement;
      expect(streamFrame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
      expect(streamFrame.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(streamFrame.getAttribute("srcdoc")).toMatch(/script-src 'nonce-rmgs-[^']+'/);
      expect(view.container.textContent).toContain("65 B");
      expect(view.container.querySelector(".genui-skel-prog")).toBeNull();

      // Simulate live browser shell boot + patch acknowledgment (Track 1 zero-reload settle for zero-script cards)
      const streamNonce = /"nonce":"(rmgs-[^"]+)"/.exec(streamFrame.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      expect(streamNonce).toBeTruthy();
      const postSpy = vi.fn();
      Object.defineProperty(streamFrame, "contentWindow", {
        configurable: true,
        value: { postMessage: postSpy },
      });
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamFrame.contentWindow,
            data: { __ramulusGenuiShellReady: true, nonce: streamNonce },
          }),
        );
      });
      expect(postSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          __ramulusGenuiStreamPatch: true,
          nonce: streamNonce,
          final: false,
        }),
        "*",
      );
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamFrame.contentWindow,
            data: { __ramulusGenuiStreamAck: true, nonce: streamNonce, seq: 1, height: 4100, final: false },
          }),
        );
      });

      expect(streamFrame.style.height).toBe("4100px");
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamFrame.contentWindow,
            data: { __ramulusGenuiHeight: true, nonce: streamNonce, height: 290 },
          }),
        );
      });
      expect(streamFrame.style.height).toBe("290px");

      // Settle the same mounted Markdown instance cleanly — zero-script card keeps the SAME iframe and sends final: true!
      act(() => {
        setState({ text: settledMd, streaming: false });
      });

      // The chrome can settle before the effect posts the final content to the iframe.
      await waitFor(() => {
        expect(view.container.querySelector('[data-genui-streaming="true"]')).toBeNull();
        expect(postSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            __ramulusGenuiStreamPatch: true,
            nonce: streamNonce,
            final: true,
            bodyHtml: expect.stringContaining("Redis vs SQLite"),
          }),
          "*",
        );
      });
      expect(view.container.querySelector("iframe.genui-frame")).toBe(streamFrame);
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamFrame.contentWindow,
            data: { __ramulusGenuiStreamAck: true, nonce: streamNonce, seq: 2, height: 3850, final: true },
          }),
        );
      });
      expect(streamFrame.style.height).toBe("3850px");
      expect(view.container.querySelector(".genui-frame-wrap")?.getAttribute("style")).toBeNull();
      const shell = view.container.querySelector(".genui-shell") as HTMLElement;
      expect(shell.dataset.genuiKind).toBe("card");
      expect(view.container.querySelector('[data-genui-incomplete="true"]')).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it("double-buffers scripted GenUI settle without white flash and blocks side-effect bridge actions during streaming", async () => {
    const onFillComposer = vi.fn();
    const streamingMd = [
      '```genui title="Decision Picker" kind=interactive',
      '<div class="rm-card"><div class="rm-title">Decision Picker</div><button id="go">Pick</button>',
    ].join("\n");
    const settledMd = `${streamingMd}\n</div>\n<script>document.getElementById("go").onclick=function(){window.ramulus.submit({text:"A"});};</script>\n\`\`\`\n\nFollow-up prose still streaming...`;

    let setState!: (next: { text: string; streaming: boolean }) => void;
    function Harness() {
      const [s, setS] = useState({ text: streamingMd, streaming: true });
      setState = setS;
      return <Markdown text={s.text} streaming={s.streaming} onFillComposer={onFillComposer} />;
    }

    const view = renderInWorkbench(<Harness />);
    try {
      await waitFor(() => {
        expect(view.container.querySelector("iframe.genui-frame.is-streaming-frame")).toBeTruthy();
      });
      const streamFrame = view.container.querySelector("iframe.genui-frame.is-streaming-frame") as HTMLIFrameElement;
      const streamNonce = /"nonce":"(rmgs-[^"]+)"/.exec(streamFrame.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const streamWin = { postMessage: vi.fn() };
      Object.defineProperty(streamFrame, "contentWindow", { configurable: true, value: streamWin });

      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamWin as unknown as Window,
            data: { __ramulusGenuiShellReady: true, nonce: streamNonce },
          }),
        );
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamWin as unknown as Window,
            data: { __ramulusGenuiStreamAck: true, nonce: streamNonce, seq: 1, height: 260, final: false },
          }),
        );
        // Side-effect submit during streaming must be ignored
        window.dispatchEvent(
          new MessageEvent("message", {
            source: streamWin as unknown as Window,
            data: { __ramulusGenuiAction: true, nonce: streamNonce, action: "submit", payload: { text: "Premature" } },
          }),
        );
      });
      expect(onFillComposer).not.toHaveBeenCalled();

      // Closing the ``` fence settles immediately even while trailing prose continues streaming (streaming: true)!
      act(() => {
        setState({ text: settledMd, streaming: true });
      });

      // Track 2: streaming frame stays visible while canonical scripted frame stages invisibly alongside it
      await waitFor(() => {
        expect(view.container.querySelector("iframe.genui-frame.is-double-buffer-staging")).toBeTruthy();
      });
      expect(view.container.querySelector("iframe.genui-frame.is-streaming-frame")).toBeTruthy();

      expect(view.container.querySelector(".genui-skel-prog")).toBeNull();
      const canonicalFrame = view.container.querySelector(
        "iframe.genui-frame.is-double-buffer-staging",
      ) as HTMLIFrameElement;
      const canonicalNonce = /"nonce":"(rmg-[^"]+)"/.exec(canonicalFrame.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const canonicalWin = { postMessage: vi.fn() };
      Object.defineProperty(canonicalFrame, "contentWindow", { configurable: true, value: canonicalWin });

      // Atomic swap on __ramulusGenuiReady
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: canonicalWin as unknown as Window,
            data: { __ramulusGenuiReady: true, nonce: canonicalNonce, height: 5310 },
          }),
        );
      });

      await waitFor(() => {
        expect(view.container.querySelector("iframe.genui-frame.is-streaming-frame")).toBeNull();
        expect(view.container.querySelector("iframe.genui-frame.is-double-buffer-staging")).toBeNull();
      });
      expect(view.container.querySelectorAll("iframe.genui-frame")).toHaveLength(1);
      expect(canonicalFrame.style.height).toBe("5310px");
    } finally {
      view.dispose();
    }
  });

  it("detects truncated unclosed ```genui streams, preserves safe partial preview, and offers one-click Agent completion", async () => {
    const onFillComposer = vi.fn();
    const truncatedMd = [
      '```genui title="Interrupted Report" kind=report',
      '<div class="rm-card"><div class="rm-title">Interrupted Report</div><p>Partial KPI</p><script>const broken = "cut',
    ].join("\n");

    const view = renderInWorkbench(<Markdown text={truncatedMd} streaming={false} onFillComposer={onFillComposer} />);
    try {
      await waitFor(() => {
        expect(view.container.querySelector('[data-genui-incomplete="true"]')).toBeTruthy();
      });
      const iframe = view.container.querySelector("iframe.genui-frame") as HTMLIFrameElement;
      expect(iframe).toBeTruthy();
      // Truncated script must have been stripped cleanly from the rendered fallback so partial markup renders safely
      expect(iframe.getAttribute("srcdoc")).toContain("Partial KPI");
      expect(iframe.getAttribute("srcdoc")).not.toContain('const broken = "cut');
      expect(view.container.textContent).toContain("该交互视图未完整生成");

      const completeBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("让 Agent 补全"),
      );
      expect(completeBtn).toBeTruthy();
      fireEvent.click(completeBtn!);
      expect(onFillComposer).toHaveBeenCalledWith(expect.stringContaining("Interrupted Report"));
    } finally {
      view.dispose();
    }
  });

  it("fits overflowing descendants and stops growing when the content follows the iframe viewport", () => {
    const srcDoc = buildGenuiSrcDoc("", {
      nonce: "resize",
      inline: true,
      snapshot: readRamulusVisualSnapshot(),
    });
    const win = new TestWindow();
    try {
      Object.defineProperty(win.document, "readyState", { value: "complete" });
      const body = win.document.body;
      body.innerHTML = "<div>Heading</div>Trailing text";
      body.firstElementChild!.getBoundingClientRect = () => new win.DOMRect(0, 0, 320, 50);
      let viewport = 240;
      let content = 5200;
      let width = 0;
      Object.defineProperty(win, "innerWidth", { get: () => width });
      Object.defineProperty(win, "innerHeight", { get: () => viewport });
      Object.defineProperties(body, {
        offsetWidth: { get: () => width || 4 },
        scrollHeight: { get: () => content },
      });
      const frames: FrameRequestCallback[] = [];
      const raf = (callback: FrameRequestCallback) => frames.push(callback);
      const parent = {
        postMessage: (msg: { __ramulusGenuiHeight?: boolean; height: number }) => {
          if (msg.__ramulusGenuiHeight) viewport = msg.height;
        },
      };
      let resize!: () => void;
      class Observer {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
      }
      const script = srcDoc.match(/<script>([\s\S]*?)<\/script>/i)![1]!;
      const timers: (() => void)[] = [];
      new Function("window", "document", "parent", "requestAnimationFrame", "ResizeObserver", "setTimeout", script)(
        win,
        win.document,
        parent,
        raf,
        Observer,
        (callback: () => void, ms: number) => {
          if (ms === 50) timers.push(callback);
        },
      );
      const layout = (height: number) => {
        content = height;
        resize();
        for (const callback of frames.splice(0)) callback(0);
      };
      // Padding alone can make offsetWidth positive before the frame gets
      // a viewport. A suspended offscreen rAF must not stall the first size.
      layout(7856);
      expect(viewport).toBe(240);
      width = 320;
      content = 5200;
      resize();
      for (const callback of timers) callback();
      expect(viewport).toBe(5200);
      layout(300);
      expect(viewport).toBe(300);
      for (let i = 0; i < 5; i++) layout(viewport + 100);
      const settled = viewport;
      layout(viewport + 100);
      expect(viewport).toBe(settled);
      layout(180);
      expect(viewport).toBe(180);
    } finally {
      win.close();
    }
  });

  it("restores only the same owner's settled GenUI height at the same revision and width", () => {
    const doc: GenuiSurfaceDocument = {
      id: "gen_recycled",
      ownerKind: "agent",
      ownerId: "reader",
      workspaceId: "workspace",
      turnId: null,
      title: "Report",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 240,
      sha256: "rev1",
      sizeBytes: 15,
      createdAt: 0,
      ref: "",
      html: "<p>Report</p>",
    };
    let width = 716;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(".genui-frame, .genui-shell") ? width : 0;
    });
    const mount = (expected: number, revision = "rev1", owner = "reader", height?: number) => {
      const view = renderInWorkbench(
        <InlineGenui agentId={owner} directive={{ id: doc.id }} documentOverride={{ ...doc, sha256: revision }} />,
      );
      try {
        const frame = view.container.querySelector<HTMLIFrameElement>(".genui-frame")!;
        expect(frame.style.height).toBe(`${expected}px`);
        if (height) {
          const nonce = /"nonce":"([^"]+)"/.exec(frame.getAttribute("srcdoc") ?? "")?.[1];
          const send = vi.spyOn(frame.contentWindow!, "postMessage");
          act(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                source: frame.contentWindow,
                data: { __ramulusGenuiReady: true, nonce },
              }),
            );
          });
          expect(send).toHaveBeenCalledWith({ __ramulusGenuiMeasure: true, nonce }, "*");
          expect(frame.style.height).toBe(`${expected}px`);
          act(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                source: frame.contentWindow,
                data: { __ramulusGenuiHeight: true, nonce, height },
              }),
            );
          });
          expect(frame.style.height).toBe(`${height}px`);
        }
      } finally {
        view.unmount();
        view.dispose();
      }
    };
    mount(240, "rev1", "reader", 467);
    mount(467, "rev1", "reader", 310);
    mount(310);
    mount(240, "rev2");
    mount(240, "rev1", "other");
    width = 360;
    mount(240);
  });

  it("fits long reports directly into the thread, resizes after filtering and bounds invalid height reports", () => {
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_tall_1",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Tall System Diagram",
      summary: "Multi-stage workflow",
      kind: "diagram",
      libs: [],
      heightHint: 400,
      sha256: "tall",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_tall_1" title="Tall System Diagram"}',
      html: '<div class="rm-card"><div class="rm-title">Tall System Diagram</div></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui directive={{ id: "gen_tall_1", title: "Tall System Diagram" }} documentOverride={docOverride} />,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).not.toBeNull();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe!.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      expect(nonce).toBeTruthy();

      const wrap = view.container.querySelector<HTMLElement>(".genui-frame-wrap")!;
      function resize(height: number) {
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: iframe!.contentWindow,
              data: { __ramulusGenuiHeight: true, nonce, height },
            }),
          );
        });
      }

      for (const height of [1120, 2200, 5400, 310]) {
        resize(height);
        expect(iframe!.style.height).toBe(`${height}px`);
        expect(wrap.style.maxHeight).toBe("");
        expect(wrap.classList.contains("is-clipped")).toBe(false);
        expect(screen.queryByRole("button", { name: "展开完整高度" })).toBeNull();
      }
      resize(Infinity);
      expect(iframe!.style.height).toBe("310px");
      resize(1e9);
      expect(iframe!.style.height).toBe(`${GENUI_MAX_INLINE_HEIGHT}px`);
      resize(1);
      expect(iframe!.style.height).toBe("80px");
    } finally {
      view.dispose();
    }
  });

  it("keeps many concurrent GenUI surfaces directly live without play-button hibernation placeholders", () => {
    const docs: GenuiSurfaceDocument[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `gen_live_${idx}`,
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: `Live Card ${idx + 1}`,
      summary: `Card ${idx + 1}`,
      kind: "card",
      libs: [],
      heightHint: 220,
      sha256: `live-${idx}`,
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: `::genui{id="gen_live_${idx}" title="Live Card ${idx + 1}"}`,
      html: `<div class="rm-card"><div class="rm-title">Live Card ${idx + 1}</div></div>`,
    }));

    const view = renderInWorkbench(
      <div>
        {docs.map((doc) => (
          <InlineGenui key={doc.id} directive={{ id: doc.id, title: doc.title }} documentOverride={doc} />
        ))}
      </div>,
    );
    try {
      expect(view.container.querySelectorAll("iframe.genui-frame")).toHaveLength(8);
      expect(view.container.querySelector(".genui-hibernate")).toBeNull();

      // Backgrounding the tab/window must never replace live GenUI surfaces with click-to-resume placeholders
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(view.container.querySelectorAll("iframe.genui-frame")).toHaveLength(8);
      expect(view.container.querySelector(".genui-hibernate")).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it("opens Studio ImageLightbox directly (including multi-image galleries, image/jpg, SVG data URLs, and fullscreen Esc layering)", async () => {
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_lb_gallery",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Visual Gallery",
      summary: "Screenshots and diagrams",
      kind: "card",
      libs: [],
      heightHint: 280,
      sha256: "lb1",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_lb_gallery" title="Visual Gallery"}',
      html: '<div class="rm-card"><div class="rm-title">Visual Gallery</div></div>',
    };

    // Intentionally omit `onOpenLightbox` prop to verify built-in ImageLightboxProvider fallback (e.g. HistoryPreview).
    const view = renderInWorkbench(
      <InlineGenui directive={{ id: "gen_lb_gallery", title: "Visual Gallery" }} documentOverride={docOverride} />,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).not.toBeNull();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe!.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      expect(nonce).toBeTruthy();

      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
      const tinyJpg =
        "data:image/jpg;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
      const uriSvg = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="#2f6b55"/></svg>')}`;
      const xmlSvg =
        '<?xml version="1.0" encoding="UTF-8"?><svg viewBox="0 0 40 20"><rect width="40" height="20"/></svg>';

      // 1. Single image/jpg (non-standard alias) opens Studio Lightbox cleanly with normalized .jpg extension
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openLightbox",
            payload: { src: tinyJpg, name: "Desktop 浅色预览" },
          },
        }),
      );
      await waitFor(() => {
        const lb = document.querySelector(".img-lightbox");
        expect(lb).not.toBeNull();
        expect(lb?.textContent).toContain("Desktop 浅色预览.jpg");
      });

      // 2. Multi-image gallery opens directly on requested slide with gallery count & filmstrip (even while previous lightbox is open)
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openLightbox",
            payload: {
              index: 1,
              items: [
                { src: tinyPng, name: "第一张截图" },
                { src: uriSvg, name: "SVG 架构图" },
                { src: xmlSvg, name: "XML 示意图" },
              ],
            },
          },
        }),
      );
      await waitFor(() => {
        const lb = document.querySelector(".img-lightbox");
        expect(lb?.getAttribute("data-gallery")).toBe("true");
        expect(lb?.textContent).toContain("SVG 架构图.svg");
        expect(lb?.textContent).toContain("2 / 3");
      });

      // Close Lightbox via Escape
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(document.querySelector(".img-lightbox")).toBeNull();
      });

      // 3. Opening Lightbox from inside Fullscreen Studio Modal: Escape closes ONLY Lightbox, keeping Fullscreen open!
      fireEvent.click(screen.getByRole("button", { name: "全屏查看" }));
      expect(screen.getByRole("dialog", { name: "Visual Gallery" })).toBeTruthy();
      const modalIframe = document.querySelector<HTMLIFrameElement>("iframe.genui-modal-frame");
      expect(modalIframe).not.toBeNull();
      const modalNonce = /"nonce":"([^"]+)"/.exec(modalIframe!.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      window.dispatchEvent(
        new MessageEvent("message", {
          source: modalIframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce: modalNonce,
            action: "openLightbox",
            payload: { src: xmlSvg, name: "全屏内图表" },
          },
        }),
      );
      await waitFor(() => {
        expect(document.querySelector(".img-lightbox")).not.toBeNull();
      });
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(document.querySelector(".img-lightbox")).toBeNull();
      });
      expect(screen.getByRole("dialog", { name: "Visual Gallery" })).toBeTruthy();
    } finally {
      view.dispose();
    }
  });

  it("keeps GenUI iframe viewports and wrappers unrounded so corner content is never clipped", () => {
    const richCssPath = join(dirname(fileURLToPath(import.meta.url)), "../../styles/rich.css");
    const richCss = readFileSync(richCssPath, "utf8");
    const readRule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(richCss);
      expect(match, `expected CSS rule for ${selector}`).not.toBeNull();
      return match?.[1] ?? "";
    };

    // Transparent GenUI iframe containers must never round/clip corners of rendered content.
    expect(readRule(".genui-shell")).not.toMatch(/border-radius\s*:/);
    expect(readRule(".genui-frame")).toMatch(/border-radius\s*:\s*0\s*;/);
    expect(readRule(".genui-frame-wrap")).toMatch(/border-radius\s*:\s*0\s*;/);
    expect(readRule(".genui-modal-frame")).toMatch(/border-radius\s*:\s*0\s*;/);

    // Card/dialog chrome states retain their Ramulus concentric radii, and legacy hibernation styles are removed.
    expect(readRule(".genui-shell.is-loading")).toMatch(/border-radius\s*:\s*var\(--radius-card\)/);
    expect(readRule(".genui-shell.is-error")).toMatch(/border-radius\s*:\s*var\(--radius-control\)/);
    expect(richCss).not.toContain(".genui-hibernate");
    expect(richCss).not.toContain(".rich-html-hibernate");
    expect(readRule(".genui-modal-sheet")).toMatch(/border-radius\s*:\s*var\(--radius-dialog\)/);
    // Floating desktop toolbar sits above the card and stays click-transparent while hidden so top-right controls stay clickable.
    expect(readRule(".genui-chrome")).toMatch(/bottom\s*:\s*calc\(100%\s*\+\s*4px\)/);
    expect(readRule(".genui-chrome-pill")).toMatch(/pointer-events\s*:\s*none\s*;/);
  });

  it("auto-infers undeclared offline libs, transpiles JSX scripts, strips blocked CDN tags, and shims opaque-origin APIs", () => {
    const inferred = inferGenuiLibs(
      '<div data-rm-math="x^2"></div><script src="https://cdn.jsdelivr.net/npm/chart.js"></script><script type="text/babel">function App(){return <button onClick={() => ramulus.chart("c", {})}>Go</button>;}</script>',
      [],
    );
    expect(inferred).toEqual(["chart", "katex", "react"]);

    const doc = buildGenuiSrcDoc(
      '<div id="root"></div><script src="https://cdn.example.com/react.js"></script><script type="text/babel">function App(){return <button onClick={() => console.log("ok")}>Run</button>;} createRoot(document.getElementById("root")).render(<App />);</script>',
      { nonce: "n-jsx", snapshot: readRamulusVisualSnapshot(), libs: ["react"] },
    );
    expect(doc).not.toContain("https://cdn.example.com/react.js");
    expect(doc).not.toContain('type="text/babel"');
    expect(doc).toContain('h("button"');
    expect(doc).toContain("createMemoryStorage");
    expect(doc).toContain("bridgedClipboard");
    expect(doc).toContain("Array.isArray(srcOrTarget.items)");
    expect(doc).toContain('document.addEventListener("submit"');
  });

  it("falls back to clipboard copy + toast when fillComposer is invoked on a read-only surface", () => {
    const onCopy = vi.fn();
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_ro_fill",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Readonly Prompt Card",
      summary: null,
      kind: "card",
      libs: [],
      heightHint: 200,
      sha256: "ro",
      sizeBytes: 32,
      createdAt: Date.now(),
      ref: '::genui{id="gen_ro_fill" title="Readonly Prompt Card"}',
      html: '<div class="rm-card">Readonly</div>',
    };
    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_ro_fill", title: "Readonly Prompt Card" }}
        onCopy={onCopy}
        documentOverride={docOverride}
      />,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "fillComposer",
            payload: { text: "Suggested follow-up" },
          },
        }),
      );
      expect(onCopy).toHaveBeenCalledWith("Suggested follow-up");
    } finally {
      view.dispose();
    }
  });

  it("handles Host-authorized loadImage RPC (workspace + host-fs), respects maxEdge upgrades, and rejects remote or non-image paths", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const thumbSpy = vi.fn(async (_ws: string, _path: string, opts?: { maxEdge?: number }) => {
      const marker = opts?.maxEdge ?? 0;
      return new Blob([pngBytes, new Uint8Array([marker & 0xff])], { type: "image/png" });
    });
    const previewSpy = vi.fn(async () => new Blob([pngBytes], { type: "image/png" }));
    Object.defineProperty(client, "readFileThumbnail", { value: thumbSpy, configurable: true });
    Object.defineProperty(client, "readFilePreview", { value: previewSpy, configurable: true });

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_img_rpc",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Visual Acceptance",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 320,
      sha256: "imgr",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_img_rpc" title="Visual Acceptance"}',
      html: '<div class="rm-card" data-rm-showcase><figure data-rm-shot data-src="docs/shot.png"><figcaption>Shot</figcaption></figure></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_img_rpc", title: "Visual Acceptance" }}
        workspaceId="w-main"
        workspacePath="/Users/dev/ramulus"
        documentOverride={docOverride}
      />,
      client,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const replies: Array<Record<string, unknown>> = [];
      const postSpy = vi.fn((msg: unknown) => {
        if (msg && typeof msg === "object") replies.push(msg as Record<string, unknown>);
      });
      Object.defineProperty(iframe!.contentWindow!, "postMessage", { value: postSpy, configurable: true });

      const sendRpc = (callId: string, path: string, maxEdge?: number) => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe!.contentWindow,
            data: {
              __ramulusGenuiRpc: true,
              nonce,
              callId,
              method: "loadImage",
              payload: { path, ...(maxEdge !== undefined ? { maxEdge } : {}) },
            },
          }),
        );
      };

      // 1. Workspace image at 320px thumbnail, then upgraded to 1200px hero (MUST NOT return stale 320px cached thumb)
      sendRpc("c1", "docs/shot.png", 320);
      await waitFor(() => expect(replies.find((r) => r.callId === "c1")).toBeTruthy());
      const r1 = replies.find((r) => r.callId === "c1")!;
      expect(r1.ok).toBe(true);
      expect(String(r1.url)).toMatch(/^data:image\/png;base64,/);
      expect(thumbSpy).toHaveBeenCalledWith("w-main", "docs/shot.png", expect.objectContaining({ maxEdge: 320 }));

      sendRpc("c2", "docs/shot.png", 1200);
      await waitFor(() => expect(replies.find((r) => r.callId === "c2")).toBeTruthy());
      const r2 = replies.find((r) => r.callId === "c2")!;
      expect(r2.ok).toBe(true);
      expect(r2.url).not.toBe(r1.url);
      expect(thumbSpy).toHaveBeenCalledWith("w-main", "docs/shot.png", expect.objectContaining({ maxEdge: 1200 }));

      // 2. Subsequent lower-res request (320px) is satisfied from warm 1200px cache without extra Host call
      const callsBeforeWarm = thumbSpy.mock.calls.length;
      sendRpc("c3", "docs/shot.png", 320);
      await waitFor(() => expect(replies.find((r) => r.callId === "c3")).toBeTruthy());
      expect(replies.find((r) => r.callId === "c3")?.url).toBe(r2.url);
      expect(thumbSpy.mock.calls.length).toBe(callsBeforeWarm);

      // 3. Out-of-repo Host-FS absolute screenshot path resolves cleanly via hostFsLocation
      sendRpc("c4", "/Volumes/Data/verification/task/01-desktop.png", 960);
      await waitFor(() => expect(replies.find((r) => r.callId === "c4")).toBeTruthy());
      expect(replies.find((r) => r.callId === "c4")?.ok).toBe(true);

      // 4. Security boundaries: remote URLs and non-image source files fail closed
      sendRpc("c5", "https://evil.example/pixel.png");
      sendRpc("c6", "src/secret.ts");
      await waitFor(() => expect(replies.find((r) => r.callId === "c5")).toBeTruthy());
      await waitFor(() => expect(replies.find((r) => r.callId === "c6")).toBeTruthy());
      expect(replies.find((r) => r.callId === "c5")?.ok).toBe(false);
      expect(replies.find((r) => r.callId === "c6")?.ok).toBe(false);
    } finally {
      view.dispose();
    }
  });

  it("opens full-resolution native ImageLightbox galleries from path-backed GenUI showcase items", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fullPng = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" });
    const previewSpy = vi.fn(async () => fullPng);
    Object.defineProperty(client, "readFilePreview", { value: previewSpy, configurable: true });

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_lb_paths",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Showcase Gallery",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 300,
      sha256: "lbp",
      sizeBytes: 32,
      createdAt: Date.now(),
      ref: '::genui{id="gen_lb_paths" title="Showcase Gallery"}',
      html: '<div class="rm-card">Gallery</div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_lb_paths", title: "Showcase Gallery" }}
        workspaceId="w-main"
        workspacePath="/Users/dev/ramulus"
        documentOverride={docOverride}
      />,
      client,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openLightbox",
            payload: {
              index: 1,
              items: [
                { path: "/Volumes/Data/verification/01.png", name: "Desktop Light" },
                { path: "/Volumes/Data/verification/02.png", name: "Desktop Dark" },
              ],
            },
          },
        }),
      );
      await waitFor(() => {
        expect(document.querySelector(".img-lightbox")).not.toBeNull();
        expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("2 / 2");
      });
      await waitFor(() => expect(previewSpy).toHaveBeenCalled());
    } finally {
      view.dispose();
    }
  });

  it("ships visual showcase & before/after compare primitives in srcDoc and embeds resolved images in standalone export", () => {
    const snap = readRamulusVisualSnapshot();
    const html =
      '<div class="rm-card" data-rm-showcase><figure data-rm-shot data-src="/Volumes/Data/01.png" data-group="Desktop"><figcaption>Desktop Light</figcaption></figure></div>';
    const srcDoc = buildGenuiSrcDoc(html, { nonce: "n-sc", snapshot: snap });
    expect(srcDoc).toContain(GENUI_OFFLINE_CSP);
    expect(srcDoc).toContain("hydrateShowcases");
    expect(srcDoc).toContain("hydrateCompareWidgets");
    expect(srcDoc).toContain("hydrateLocalImages");
    expect(srcDoc).toContain(".rm-sc-stage{");
    expect(srcDoc).toContain(".rm-cmp-stage{");

    const exported = buildStandaloneGenuiExportHtml(
      { title: "Visual Report", html, libs: [] },
      snap,
      {},
      { resolvedImages: { "/Volumes/Data/01.png": "data:image/png;base64,iVBORw0KGgo=" } },
    );
    expect(exported).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(exported).toContain("data-rm-showcase");
  });

  it("persists per-surface UI state across remounts, syncs inline <-> fullscreen, and exposes Wave 1-4 actions & RPCs", async () => {
    resetGenuiSurfaceStateStoreForTests();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const readFileSpy = vi.fn(async (_ws: string, path: string) => ({
      path,
      size: 64,
      text: "line 1\nline 2\nline 3\nline 4",
      truncated: false,
      version: "v1",
    }));
    const diffSpy = vi.fn(async () => ({ patch: "@@ -1,2 +1,2 @@\n-old\n+new\n" }));
    const mp4Buf = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    const previewSpy = vi.fn(async () => new Blob([mp4Buf], { type: "video/mp4" }));
    const getAssetSpy = vi.fn(
      async () => new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" }),
    );
    Object.defineProperty(client, "readFile", { value: readFileSpy, configurable: true });
    Object.defineProperty(client, "workspaceDiff", { value: diffSpy, configurable: true });
    Object.defineProperty(client, "readFilePreview", { value: previewSpy, configurable: true });
    Object.defineProperty(client, "getGenuiAsset", { value: getAssetSpy, configurable: true });

    const onSendComposer = vi.fn();
    const onFillComposer = vi.fn();
    const onOpenRamulusUri = vi.fn();

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_wave14",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Interactive Matrix",
      summary: "Priorities P0-P2",
      kind: "interactive",
      libs: [],
      heightHint: 320,
      sha256: "w14",
      sizeBytes: 120,
      createdAt: Date.now(),
      ref: '::genui{id="gen_wave14" title="Interactive Matrix"}',
      html: '<div class="rm-card"><div data-rm-disclosure data-title="Notes">Body</div><div data-rm-code data-path="src/a.ts"></div><div data-rm-diff data-path="src/a.ts"></div><div data-rm-video="demos/run.mp4"></div></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_wave14", title: "Interactive Matrix" }}
        agentId="a-1"
        workspaceId="w-main"
        workspacePath="/Users/dev/ramulus"
        onFillComposer={onFillComposer}
        onSendComposer={onSendComposer}
        onOpenRamulusUri={onOpenRamulusUri}
        documentOverride={docOverride}
      />,
      client,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
      expect(srcDoc).toContain("hydrateDisclosures");
      expect(srcDoc).toContain("hydrateCodeBlocks");
      expect(srcDoc).toContain("hydrateDiffBlocks");
      expect(srcDoc).toContain("hydrateSmartTables");
      expect(srcDoc).toContain("hydrateMediaPlayers");
      expect(srcDoc).toContain("media-src data: blob:;");

      const nonce = /"nonce":"([^"]+)"/.exec(srcDoc)?.[1] ?? "";
      const replies: Array<Record<string, unknown>> = [];
      const postSpy = vi.fn((msg: unknown) => {
        if (msg && typeof msg === "object") replies.push(msg as Record<string, unknown>);
      });
      Object.defineProperty(iframe!.contentWindow!, "postMessage", { value: postSpy, configurable: true });

      // 1. Persisted state patch saves to localStorage store
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: { __ramulusGenuiState: true, nonce, patch: { set: { filter: '__rm_json:"P0"' } } },
        }),
      );
      const savedKey = Object.keys(
        JSON.parse(window.localStorage.getItem("ramulus:genui:state:v1") ?? '{"surfaces":{}}').surfaces,
      )[0]!;
      expect(readGenuiSurfaceState(savedKey).filter).toBe('__rm_json:"P0"');

      // 2. Structured submit with send=true dispatches directly to onSendComposer (no confirmation dialog!)
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "submit",
            payload: { summary: "Selected Plan", choices: ["Option A", "Option B"], send: true },
          },
        }),
      );
      expect(onSendComposer).toHaveBeenCalledWith("Selected Plan\n- Option A\n- Option B");

      // 3. openUri routes safe ramulus:// URIs and blocks unsafe schemes
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: { __ramulusGenuiAction: true, nonce, action: "openUri", payload: { uri: "ramulus://spec/spc-1" } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: { __ramulusGenuiAction: true, nonce, action: "openUri", payload: { uri: "javascript:alert(1)" } },
        }),
      );
      expect(onOpenRamulusUri).toHaveBeenCalledTimes(1);
      expect(onOpenRamulusUri).toHaveBeenCalledWith("ramulus://spec/spc-1");

      // 4. Read-only workspace RPCs (readFile slices lines & blocks out-of-workspace; readDiff & readJson & loadMedia & archived genui-asset work)
      const sendRpc = (callId: string, method: string, payload: Record<string, unknown>) => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe!.contentWindow,
            data: { __ramulusGenuiRpc: true, nonce, callId, method, payload },
          }),
        );
      };
      sendRpc("rf1", "readFile", { path: "src/a.ts", startLine: 2, endLine: 3 });
      sendRpc("rf2", "readFile", { path: "/etc/passwd" });
      sendRpc("rd1", "readDiff", { path: "src/a.ts", area: "unstaged" });
      sendRpc("lm1", "loadMedia", { path: "demos/run.mp4" });
      sendRpc("ga1", "loadImage", { path: `genui-asset:${"a".repeat(64)}.png` });

      await waitFor(() => expect(replies.find((r) => r.callId === "rf1")).toBeTruthy());
      await waitFor(() => expect(replies.find((r) => r.callId === "rf2")).toBeTruthy());
      await waitFor(() => expect(replies.find((r) => r.callId === "rd1")).toBeTruthy());
      await waitFor(() => expect(replies.find((r) => r.callId === "lm1")).toBeTruthy());
      await waitFor(() => expect(replies.find((r) => r.callId === "ga1")).toBeTruthy());

      expect(replies.find((r) => r.callId === "rf1")).toMatchObject({
        ok: true,
        content: "line 2\nline 3",
        startLine: 2,
        endLine: 3,
      });
      expect(replies.find((r) => r.callId === "rf2")).toMatchObject({ ok: false });
      expect(replies.find((r) => r.callId === "rd1")).toMatchObject({
        ok: true,
        patch: "@@ -1,2 +1,2 @@\n-old\n+new\n",
      });
      expect(replies.find((r) => r.callId === "lm1")).toMatchObject({ ok: true, mime: "video/mp4", kind: "video" });
      expect(replies.find((r) => r.callId === "ga1")?.ok).toBe(true);
      expect(getAssetSpy).toHaveBeenCalledWith("gen_wave14", `${"a".repeat(64)}.png`, expect.anything());

      // 5. Runtime error notification renders calm recovery strip with one-click "Ask Agent to fix"
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: { __ramulusGenuiError: true, nonce, message: "ReferenceError: foo is not defined" },
        }),
      );
      await waitFor(() => expect(view.container.querySelector(".genui-fix-bar")).not.toBeNull());
      const fixBtn = view.container.querySelector<HTMLButtonElement>(".genui-fix-bar .btn.primary");
      expect(fixBtn).toBeTruthy();
      fireEvent.click(fixBtn!);
      expect(onFillComposer).toHaveBeenCalledWith(expect.stringContaining("ReferenceError: foo is not defined"));

      // 6. Fullscreen modal receives persisted state synchronously in its srcDoc
      const fsBtn = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label*="Fullscreen"], button[aria-label*="全屏"]',
      );
      expect(fsBtn).toBeTruthy();
      fireEvent.click(fsBtn!);
      await waitFor(() => expect(document.querySelector("iframe.genui-modal-frame")).not.toBeNull());
      const modalSrc =
        document.querySelector<HTMLIFrameElement>("iframe.genui-modal-frame")?.getAttribute("srcdoc") ?? "";
      expect(modalSrc).toContain('\\"P0\\"');
    } finally {
      view.dispose();
      resetGenuiSurfaceStateStoreForTests();
    }
  });

  it("shows streaming status without estimated progress and preserves GenUI cards in standalone HTML/Markdown chat exports", () => {
    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "inline_genui_stream", title: "Latency Chart" }}
        streaming
        streamingMeta={{ kind: "chart", bytes: 2048 }}
      />,
    );
    try {
      expect(view.container.querySelector(".genui-skel-prog, .genui-skel-bars")).toBeNull();
      expect(view.container.querySelector(".genui-shell")?.getAttribute("aria-busy")).toBe("true");
      expect(view.container.textContent).toContain("2.0 KB");
    } finally {
      view.dispose();
    }

    const agent = {
      id: "a-exp",
      title: "Export GenUI",
      executor: "claude",
      model: "sonnet",
      effort: null,
      workspaceId: "w-1",
      createdAt: 1,
      updatedAt: 2,
    };
    const turns = [
      { id: "t1", agentId: "a-exp", index: 1, status: "completed" as const, startedAt: 1, endedAt: 2, message: "Hi" },
    ];
    const items = [
      {
        id: "i1",
        turnId: "t1",
        agentId: "a-exp",
        order: 1,
        createdAt: 2,
        kind: "agent_message" as const,
        streaming: false,
        text: [
          "Summary below:",
          "",
          '```genui title="Perf KPI" summary="P95 dropped 40%" kind=report',
          '<div class="rm-card"><div class="rm-title">Perf KPI</div></div>',
          "```",
        ].join("\n"),
      },
    ];
    const md = formatChatAsMarkdown({ agent, turns, items });
    expect(md).toContain("> **Perf KPI** — P95 dropped 40%");

    const htmlExport = formatChatAsHtml({ agent, turns, items });
    expect(htmlExport).toContain('class="export-genui"');
    expect(htmlExport).toContain('class="export-genui-frame"');
    expect(htmlExport).toContain("Perf KPI");
    expect(htmlExport).toContain("P95 dropped 40%");

    // Direct genui-state LRU store sanity check
    resetGenuiSurfaceStateStoreForTests();
    patchGenuiSurfaceState("surf-1", { set: { a: "1" } });
    expect(readGenuiSurfaceState("surf-1")).toEqual({ a: "1" });
    patchGenuiSurfaceState("surf-1", { remove: ["a"] });
    expect(readGenuiSurfaceState("surf-1")).toEqual({});
  });

  it("encodes >32 KiB binary payloads in bytesToBase64 without mid-stream padding in both native and fallback paths", () => {
    const decodeBase64 = (encoded: string): Uint8Array => {
      expect(encoded).not.toMatch(/=[^=]/);
      const bin = atob(encoded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    const sizes = [0, 1, 2, 3, 24_575, 24_576, 24_577, 32_767, 32_768, 32_769, 65_536, 133_217];
    const verifySizes = () => {
      for (const size of sizes) {
        const src = new Uint8Array(size);
        for (let i = 0; i < size; i++) src[i] = (i * 37 + 13) & 0xff;
        const encoded = bytesToBase64(src);
        const decoded = decodeBase64(encoded);
        expect(decoded.byteLength).toBe(size);
        expect(decoded).toEqual(src);
      }
    };

    // 1. Default runtime path (uses Uint8Array.prototype.toBase64 when available)
    verifySizes();

    // 2. Explicit 3-byte-aligned fallback path (older WebViews without Uint8Array.prototype.toBase64)
    const proto = Uint8Array.prototype as Uint8Array & { toBase64?: () => string };
    const originalDesc = Object.getOwnPropertyDescriptor(proto, "toBase64");
    Object.defineProperty(proto, "toBase64", { value: undefined, configurable: true, writable: true });
    try {
      verifySizes();
    } finally {
      if (originalDesc) Object.defineProperty(proto, "toBase64", originalDesc);
      else delete proto.toBase64;
    }
  });

  it("round-trips >32 KiB PNGs through loadImage RPC, preserves multi-Host hostScopeId for hostfs_root, omits onLocate on genui-asset Lightbox, and opens external-local files", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const bigPng = new Uint8Array(72_197);
    bigPng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    for (let i = 8; i < bigPng.length; i++) bigPng[i] = (i * 29 + 7) & 0xff;

    const thumbSpy = vi.fn(async () => new Blob([bigPng], { type: "image/png" }));
    const getAssetSpy = vi.fn(async () => new Blob([bigPng], { type: "image/png" }));
    Object.defineProperty(client, "readFileThumbnail", { value: thumbSpy, configurable: true });
    Object.defineProperty(client, "getGenuiAsset", { value: getAssetSpy, configurable: true });

    const onOpenFile = vi.fn();
    const assetKey = `${"b".repeat(64)}.png`;
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_big_multi",
      ownerKind: "agent",
      ownerId: "peerB~a-1",
      workspaceId: null,
      turnId: null,
      title: "Multi-Host Visual Report",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 320,
      sha256: "bigmulti",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_big_multi" title="Multi-Host Visual Report"}',
      html: '<div class="rm-card">Big PNG</div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_big_multi", title: "Multi-Host Visual Report" }}
        hostScopeId="peerB~native:sess-1"
        onOpenFile={onOpenFile}
        documentOverride={docOverride}
      />,
      client,
    );

    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const replies: Array<Record<string, unknown>> = [];
      Object.defineProperty(iframe!.contentWindow!, "postMessage", {
        value: vi.fn((msg: unknown) => {
          if (msg && typeof msg === "object") replies.push(msg as Record<string, unknown>);
        }),
        configurable: true,
      });

      // 1. Out-of-workspace >32 KiB PNG inherits peerB~ hostScopeId and decodes byte-for-byte
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiRpc: true,
            nonce,
            callId: "big-1",
            method: "loadImage",
            payload: { path: "/Volumes/Data/verification/big.png", maxEdge: 1200 },
          },
        }),
      );
      await waitFor(() => expect(replies.find((r) => r.callId === "big-1")).toBeTruthy());
      const r1 = replies.find((r) => r.callId === "big-1")!;
      expect(r1.ok).toBe(true);
      expect(thumbSpy).toHaveBeenCalledWith(
        "peerB~hostfs_root",
        "Volumes/Data/verification/big.png",
        expect.objectContaining({ maxEdge: 1200 }),
      );
      const dataUrl = String(r1.url);
      expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      const b64 = dataUrl.slice("data:image/png;base64,".length);
      expect(b64).not.toMatch(/=[^=]/);
      const decodedBin = atob(b64);
      expect(decodedBin.length).toBe(bigPng.length);
      expect(decodedBin.charCodeAt(0)).toBe(137);
      expect(decodedBin.charCodeAt(bigPng.length - 1)).toBe(bigPng[bigPng.length - 1]);

      // 2. openFile action supports external-local paths scoped to peerB~hostfs_root
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openFile",
            payload: { path: "/Volumes/Data/verification/big.png", line: 12 },
          },
        }),
      );
      expect(onOpenFile).toHaveBeenCalledWith("Volumes/Data/verification/big.png", 12, {
        workspaceId: "peerB~hostfs_root",
      });

      // 3. Lightbox opened for genui-asset: hides onLocate so it never tries to open <sha>.png as a workspace file
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openLightbox",
            payload: { path: `genui-asset:${assetKey}`, name: "Archived Shot" },
          },
        }),
      );
      await waitFor(() => expect(document.querySelector(".img-lightbox")).not.toBeNull());
      expect(document.querySelector('.img-lightbox button[aria-label="在文件中定位"]')).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it("wires img.onerror decode fallback in srcDoc and hydrates [data-rm-compare] with fallback in standalone HTML export", () => {
    const snap = readRamulusVisualSnapshot();
    const compareHtml =
      '<div class="rm-card" data-rm-compare data-before="/Volumes/Data/before.png" data-after="/Volumes/Data/after.png" data-before-label="Old" data-after-label="New"></div>';
    const srcDoc = buildGenuiSrcDoc(compareHtml, { nonce: "n-err", snapshot: snap });
    expect(srcDoc).toContain("applyImageUrl");
    expect(srcDoc).toContain("img.onerror");
    expect(srcDoc).toContain("showImageFallback");
    expect(srcDoc).toContain(".rm-sc-thumb-frame > .rm-img-fallback");

    const exported = buildStandaloneGenuiExportHtml(
      { title: "Compare Export", html: compareHtml, libs: [] },
      snap,
      {},
      {
        resolvedImages: {
          "/Volumes/Data/before.png": "data:image/png;base64,iVBORw0KGgo=",
          "/Volumes/Data/after.png": "data:image/png;base64,iVBORw0KGgo=",
        },
      },
    );
    expect(exported).toContain("[data-rm-compare]:not([data-rm-compare-ready])");
    expect(exported).toContain("rm-cmp-split");
    expect(exported).toContain("failImg");
    const exportScripts = [...exported.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(exportScripts.length).toBeGreaterThan(0);
    for (const m of exportScripts) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }
  });

  it("auto-bridges accidental raw local <img src>/<video src> tags, preserves data: URLs & scripts, and parses bridge script cleanly", () => {
    const snap = readRamulusVisualSnapshot();
    const mixedHtml = [
      '<div class="rm-card">',
      '  <img src="/Volumes/Data/shots/desktop.png" alt="Desktop" />',
      '  <img src="./rel-shot.png" alt="Rel" />',
      '  <img src="data:image/png;base64,iVBORw0KGgo=" alt="Inline" />',
      '  <video src="/tmp/demo.mp4" controls></video>',
      '  <video data-rm-video data-src="/tmp/alt.mp4" controls></video>',
      '  <a href="packages/core/src/genui.ts">Open File</a>',
      "</div>",
      "<script>var sample = '<img src=\"./keep-in-script.png\" />';</script>",
    ].join("\n");

    const srcDoc = buildGenuiSrcDoc(mixedHtml, { nonce: "n-bridge", snapshot: snap });
    expect(srcDoc).toContain('data-rm-img="/Volumes/Data/shots/desktop.png"');
    expect(srcDoc).toContain('data-rm-img="./rel-shot.png"');
    expect(srcDoc).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(srcDoc).toContain('data-rm-video="/tmp/demo.mp4"');
    expect(srcDoc).toContain('el.getAttribute("data-src")');
    expect(srcDoc).toContain("fb.title = rawPath");
    expect(srcDoc).toContain("global.ramulus.openFile(href)");
    // Script literal is untouched
    expect(srcDoc).toContain('<img src="./keep-in-script.png" />');
    // Every injected <script> compiles without syntax errors
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const m of scripts) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }

    const exported = buildStandaloneGenuiExportHtml(
      { title: "Bridged Export", html: '<img src="/Volumes/Data/shots/desktop.png" alt="Desktop" />', libs: [] },
      snap,
      {},
      {
        resolvedImages: {
          "/Volumes/Data/shots/desktop.png": "data:image/png;base64,iVBORw0KGgo=",
        },
      },
    );
    expect(exported).toContain('data-rm-img="/Volumes/Data/shots/desktop.png"');
    expect(exported).not.toContain('src="/Volumes/Data/shots/desktop.png"');
  });

  it("unifies [data-rm-table], base table/list/code styling, .rm-list, dual-chevron sorting, numeric alignment, and standalone export hydration", () => {
    const snap = readRamulusVisualSnapshot();
    const tableHtml = [
      '<table data-rm-table data-sortable="true">',
      "  <thead><tr><th>档位</th><th>P95</th><th>吞吐</th><th>驱动工具</th></tr></thead>",
      "  <tbody>",
      "    <tr><td><strong>B · 构建与鉴权</strong></td><td>214ms</td><td>165 req/s</td><td><code>ramulus browser + inner-ramulus host pair</code></td></tr>",
      "    <tr><td><strong>A · 默认主力</strong></td><td>28ms</td><td>1,420 req/s</td><td><code>ramulus browser (snapshot/batch/viewport/console/network/screenshot)</code></td></tr>",
      "    <tr><td><strong>C · 按需原生</strong></td><td>71ms</td><td>480 req/s</td><td><code>ramulus computer</code></td></tr>",
      "  </tbody>",
      "</table>",
    ].join("\n");

    const srcDoc = buildGenuiSrcDoc(tableHtml, { nonce: "n-tbl-kit", snapshot: snap });
    // Base zero-specificity rules for tables, lists, inline code, and first-class .rm-list / .rm-disc-group primitives
    expect(srcDoc).toContain(":where(:not(pre) > code){");
    expect(srcDoc).toContain(":where(ul,ol){");
    expect(srcDoc).toContain(":where(table:not(.rm-code-table):not(.rm-diff-table)){");
    expect(srcDoc).toContain(".rm-list{");
    expect(srcDoc).toContain(".rm-list-item{");
    expect(srcDoc).toContain(".rm-disc-group{");
    expect(srcDoc).toContain(".rm-tbl-shell:is(.is-scroll-l,.is-scroll-r) > .rm-tbl-scroll{");
    expect(srcDoc).toContain("mask-image:var(--rm-edge-mask)");
    expect(srcDoc).not.toContain(".rm-tbl-shell::before");
    expect(srcDoc).toContain("rm-sort-svg");
    expect(srcDoc).toContain("insertCodeBreakHints");

    // Execute the compiled bridge script in an isolated DOM container to verify live smart-table hydration
    const bridgeScripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(bridgeScripts.length).toBeGreaterThan(0);
    const bridgeCode = bridgeScripts[0]![1]!;
    expect(() => new Function(bridgeCode)).not.toThrow();

    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = tableHtml;
      new Function(bridgeCode)();

      const tbl = document.body.querySelector("table");
      expect(tbl?.classList.contains("rm-table")).toBe(true);
      expect(document.body.querySelector(".rm-tbl-wrap > .rm-tbl-shell > .rm-tbl-scroll > table")).toBe(tbl);

      const ths = Array.from(tbl!.querySelectorAll("thead th"));
      expect(ths).toHaveLength(4);
      // Lead CJK column gets CJK-safe width floor; numeric columns get auto right-alignment; long code col gets prose floor
      expect(ths[0]!.classList.contains("is-col-lead")).toBe(true);
      expect(ths[1]!.classList.contains("is-num")).toBe(true);
      expect(ths[2]!.classList.contains("is-num")).toBe(true);
      expect(ths[3]!.classList.contains("is-col-prose")).toBe(true);

      // Dual-chevron outline sort button (never filled triangles or right-pointing breadcrumb chevron)
      const sortBtn = ths[2]!.querySelector<HTMLButtonElement>("button.rm-tbl-sort-btn");
      expect(sortBtn).not.toBeNull();
      expect(sortBtn!.querySelector("svg.rm-sort-svg path.rm-sort-up")).not.toBeNull();
      expect(sortBtn!.querySelector("svg.rm-sort-svg path.rm-sort-down")).not.toBeNull();
      expect(ths[2]!.getAttribute("aria-sort")).toBe("none");

      // Long slash-delimited inline <code> gets zero-width <wbr> break hints without changing textContent
      const slashCode = Array.from(tbl!.querySelectorAll("tbody td code")).find((c) =>
        (c.textContent ?? "").includes("snapshot/batch/viewport"),
      );
      expect(slashCode?.querySelectorAll("wbr").length).toBeGreaterThanOrEqual(4);
      expect(slashCode?.textContent).toBe("ramulus browser (snapshot/batch/viewport/console/network/screenshot)");

      // Click Throughput header -> numeric ascending (165 -> 480 -> 1,420), then descending (1,420 -> 480 -> 165)
      const col2Texts = () =>
        Array.from(tbl!.querySelectorAll("tbody tr")).map((r) => r.querySelectorAll("td")[2]!.textContent?.trim());

      sortBtn!.click();
      expect(ths[2]!.getAttribute("aria-sort")).toBe("ascending");
      expect(col2Texts()).toEqual(["165 req/s", "480 req/s", "1,420 req/s"]);

      sortBtn!.click();
      expect(ths[2]!.getAttribute("aria-sort")).toBe("descending");
      expect(col2Texts()).toEqual(["1,420 req/s", "480 req/s", "165 req/s"]);

      sortBtn!.click();
      expect(ths[2]!.getAttribute("aria-sort")).toBe("none");
    } finally {
      document.body.innerHTML = prevHtml;
    }

    // Standalone HTML export also hydrates [data-rm-table] cleanly and compiles without syntax errors
    const exported = buildStandaloneGenuiExportHtml(
      { title: "Table Export", html: tableHtml, libs: [] },
      snap,
      {},
      { labels: { tableView: "表格", cardView: "卡片", clearFilter: "清空筛选", copyTable: "复制表格" } },
    );
    expect(exported).toContain("createGenuiTableRuntime");
    expect(exported).toContain("rm-tbl-shell");
    expect(exported).toContain("rm-sort-svg");
    expect(exported).toContain("清空筛选");
    const exportScripts = [...exported.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(exportScripts.length).toBeGreaterThan(0);
    for (const m of exportScripts) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }
  });

  it("expands long inline tables, code and diffs by default while preserving explicit table limits", () => {
    const rows = "<tr><td>Item</td></tr>".repeat(18);
    const html = ["", 'data-max-height="280px"']
      .map((attr) => `<table data-rm-table ${attr}><thead><tr><th>Name</th></tr></thead><tbody>${rows}</tbody></table>`)
      .join("");
    const opts = { nonce: "n-long-inline", snapshot: readRamulusVisualSnapshot(), inline: true };
    const srcDoc = buildGenuiSrcDoc(html, opts);
    const codeRule = ".rm-code-scroll,.rm-diff-scroll{max-height:none;}";
    expect(srcDoc).toContain(codeRule);
    expect(buildGenuiStreamingShellDoc(opts)).toContain(codeRule);
    expect(buildGenuiSrcDoc(html, { ...opts, inline: false })).not.toContain(codeRule);

    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = html;
      new Function(/<script>([\s\S]*?)<\/script>/.exec(srcDoc)![1]!)();
      const scrolls = document.querySelectorAll<HTMLElement>(".rm-tbl-scroll");
      expect(Array.from(scrolls, (el) => el.style.maxHeight)).toEqual(["", "280px"]);
      expect(scrolls[0]!.classList.contains("is-sticky-y")).toBe(false);
      expect(scrolls[1]!.classList.contains("is-sticky-y")).toBe(true);
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("handles complex merged tables, bare/Markdown auto-wrap, filter clear, copy Markdown, sticky height, unbroken tokens, and narrow/H5 Card↔Table view", () => {
    const snap = readRamulusVisualSnapshot();
    const sha = "a3f9c02d8e4b71a95c3f014d9e82b6c17f4d8a2e5b9c01d3e4f6a7b8c9d0e1f2";
    const complexAndResponsiveHtml = [
      // 1. Smart table with searchable, copyable, sticky height, tfoot, row-header, mobile cards, and long tokens
      '<table id="tbl-h5" data-rm-table data-searchable="true" data-copyable="true" data-max-height="280px" data-mobile="cards">',
      "  <caption>Service Matrix</caption>",
      "  <thead><tr><th>Service</th><th>Latency</th><th>Endpoint</th></tr></thead>",
      "  <tbody>",
      `    <tr><th scope="row">Auth</th><td>18ms</td><td><code>https://api.ramulus.local/v1/auth?mode=strict&amp;scope=read</code></td></tr>`,
      `    <tr><th scope="row">Digest</th><td>42ms</td><td><code>${sha}</code></td></tr>`,
      '    <tr><th scope="row">Sync</th><td>9ms</td><td><code>packages.workbench.ui.genui.table.runtime</code></td></tr>',
      "  </tbody>",
      "  <tfoot><tr><th>Total</th><td>69ms</td><td>3 services</td></tr></tfoot>",
      "</table>",
      // 2. Complex table with colspan / multi-row thead
      '<table id="tbl-complex" data-rm-table data-searchable="true">',
      '  <thead><tr><th rowspan="2">Metric</th><th colspan="2">Latency</th></tr><tr><th>P50</th><th>P99</th></tr></thead>',
      "  <tbody><tr><td>Read</td><td>4ms</td><td>12ms</td></tr></tbody>",
      "</table>",
      // 3. Bare / Markdown table (should auto-wrap once) + already-wrapped table (must NOT double-wrap)
      '<div class="rm-md"><table id="tbl-bare"><thead><tr><th>Key</th><th>Val</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table></div>',
      '<div class="rm-table-wrap"><table id="tbl-wrapped"><thead><tr><th>K</th><th>V</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>',
    ].join("\n");

    const srcDoc = buildGenuiSrcDoc(complexAndResponsiveHtml, {
      nonce: "n-tbl-r2",
      snapshot: snap,
      labels: {
        clearFilter: "清空筛选",
        copyTable: "复制表格",
        tableView: "表格",
        cardView: "卡片",
        rows: "行",
        noMatchingRows: "无匹配行",
      },
    });

    // CSS coverage for H5 touch, narrow panes, overscroll isolation, checklists, tbody th, tfoot, caption, and card view
    expect(srcDoc).toContain("overscroll-behavior-x:contain");
    expect(srcDoc).toContain("@media(max-width:520px){");
    expect(srcDoc).toContain("@media(pointer:coarse){");
    expect(srcDoc).toContain(".rm-tbl-search,.rm-input,.rm-select{font-size:16px;");
    expect(srcDoc).toContain(".rm-tbl-wrap.is-card-view");
    expect(srcDoc).toContain(':where(li:has(> input[type="checkbox"])){');
    expect(srcDoc).toContain("code.is-code-break");

    const bridgeScripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(bridgeScripts.length).toBeGreaterThan(0);
    const bridgeCode = bridgeScripts[0]![1]!;
    expect(() => new Function(bridgeCode)).not.toThrow();

    const prevHtml = document.body.innerHTML;
    const prevInnerWidth = window.innerWidth;
    const posted: unknown[] = [];
    const postSpy = vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg);
    });
    try {
      Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
      document.body.innerHTML = complexAndResponsiveHtml;
      new Function(bridgeCode)();

      // 1. H5 / narrow-pane Card view auto-activates for data-mobile="cards" at 390px and toggles cleanly
      const h5Tbl = document.getElementById("tbl-h5") as HTMLTableElement;
      const h5Wrap = h5Tbl.closest(".rm-tbl-wrap") as HTMLElement;
      const h5Scroll = h5Tbl.closest(".rm-tbl-scroll") as HTMLElement;
      expect(h5Scroll.classList.contains("is-sticky-y")).toBe(true);
      expect(h5Scroll.style.maxHeight).toBe("280px");
      expect(h5Wrap.classList.contains("is-card-view")).toBe(true);

      // data-label injected onto body and tfoot cells for Card view
      const firstBodyCells = h5Tbl.querySelectorAll("tbody tr")[0]!.querySelectorAll("th,td");
      expect(firstBodyCells[1]!.getAttribute("data-label")).toBe("Latency");
      expect(firstBodyCells[2]!.getAttribute("data-label")).toBe("Endpoint");
      const tfootCells = h5Tbl.querySelectorAll("tfoot tr td");
      expect(tfootCells[0]!.getAttribute("data-label")).toBe("Latency");

      // Long unbroken SHA-256 gets .is-code-break; query string and dotted path get <wbr>
      const codes = Array.from(h5Tbl.querySelectorAll("tbody code"));
      expect(codes[0]!.querySelectorAll("wbr").length).toBeGreaterThanOrEqual(4);
      expect(codes[1]!.classList.contains("is-code-break")).toBe(true);
      expect(codes[2]!.querySelectorAll("wbr").length).toBeGreaterThanOrEqual(4);

      // Table <-> Cards segmented buttons toggle cleanly
      const segBtns = Array.from(h5Wrap.querySelectorAll<HTMLButtonElement>(".rm-tbl-view-seg > button"));
      expect(segBtns.map((b) => b.textContent)).toEqual(["表格", "卡片"]);
      expect(segBtns[1]!.getAttribute("aria-pressed")).toBe("true");
      segBtns[0]!.click();
      expect(h5Wrap.classList.contains("is-card-view")).toBe(false);
      expect(segBtns[0]!.getAttribute("aria-pressed")).toBe("true");
      // The caption has already scrolled away. Only the overlap with the
      // pinned header should be clipped, independently for each row group.
      const body = h5Tbl.querySelector("tbody")!;
      const foot = h5Tbl.querySelector("tfoot")!;
      vi.spyOn(h5Tbl.querySelector("thead")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 40));
      vi.spyOn(body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 200, 80));
      vi.spyOn(foot, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 200, 40));
      h5Scroll.scrollTop = 52;
      fireEvent.scroll(h5Scroll);
      expect(body.style.clipPath).toBe("inset(20px 0 0)");
      expect(foot.style.clipPath).toBe("");
      h5Scroll.scrollTop = 0;
      fireEvent.scroll(h5Scroll);
      expect(body.style.clipPath).toBe("");
      h5Scroll.scrollTop = 52;
      fireEvent.scroll(h5Scroll);
      segBtns[1]!.click();
      expect(h5Wrap.classList.contains("is-card-view")).toBe(true);
      expect(body.style.clipPath).toBe("");

      // Search to 0 rows -> shows empty state & Clear filter button; clicking Clear filter restores all 3 rows
      const searchInput = h5Wrap.querySelector<HTMLInputElement>("input.rm-tbl-search")!;
      const emptyEl = h5Wrap.querySelector<HTMLElement>(".rm-tbl-empty")!;
      const clearBtn = emptyEl.querySelector<HTMLButtonElement>("button")!;
      expect(clearBtn.textContent).toBe("清空筛选");

      searchInput.value = "zzznomatch";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(h5Tbl.querySelectorAll("tbody tr")).toHaveLength(0);
      expect(emptyEl.hidden).toBe(false);
      expect(clearBtn.hidden).toBe(false);

      clearBtn.click();
      expect(searchInput.value).toBe("");
      expect(h5Tbl.querySelectorAll("tbody tr")).toHaveLength(3);
      expect(emptyEl.hidden).toBe(true);

      // Copy Markdown button posts visible Markdown table via ramulus.copy
      const copyBtn = h5Wrap.querySelector<HTMLButtonElement>("button.rm-tbl-copy-btn")!;
      copyBtn.click();
      const copyMsg = posted.find(
        (m) => typeof m === "object" && m !== null && (m as { action?: string }).action === "copy",
      ) as { payload?: { text?: string } } | undefined;
      expect(copyMsg?.payload?.text).toContain("| Service | Latency | Endpoint |");
      expect(copyMsg?.payload?.text).toContain("| Auth | 18ms |");

      // 2. Complex table disables sort & card view cleanly without throwing
      const complexTbl = document.getElementById("tbl-complex") as HTMLTableElement;
      const complexWrap = complexTbl.closest(".rm-tbl-wrap") as HTMLElement;
      expect(complexTbl.classList.contains("rm-table")).toBe(true);
      expect(complexWrap.classList.contains("is-card-view")).toBe(false);
      expect(complexTbl.querySelectorAll("button.rm-tbl-sort-btn")).toHaveLength(0);
      expect(complexWrap.querySelector<HTMLElement>(".rm-tbl-view-seg")?.hidden).toBe(true);

      // 3. Bare/Markdown table auto-wraps into .rm-tbl-shell > .rm-tbl-scroll; pre-wrapped .rm-table-wrap is NOT double-wrapped
      const bareTbl = document.getElementById("tbl-bare") as HTMLTableElement;
      expect(bareTbl.classList.contains("rm-table")).toBe(true);
      expect(bareTbl.closest(".rm-tbl-shell > .rm-tbl-scroll")).not.toBeNull();

      const preWrappedTbl = document.getElementById("tbl-wrapped") as HTMLTableElement;
      expect(preWrappedTbl.classList.contains("rm-table")).toBe(true);
      expect(preWrappedTbl.closest(".rm-tbl-shell")).toBeNull();
    } finally {
      postSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", { value: prevInnerWidth, configurable: true });
      document.body.innerHTML = prevHtml;
    }
  });

  it("delivers in-flight loadImage RPC replies even when __ramulusGenuiReady or workspaces updates re-render InlineGenui", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const resolvers: Array<() => void> = [];
    const deferredAsset = vi.fn(
      () =>
        new Promise<Blob>((resolve) => {
          resolvers.push(() => resolve(new Blob([pngBytes], { type: "image/png" })));
        }),
    );
    const deferredThumb = vi.fn(
      () =>
        new Promise<Blob>((resolve) => {
          resolvers.push(() => resolve(new Blob([pngBytes], { type: "image/png" })));
        }),
    );
    Object.defineProperty(client, "getGenuiAsset", { value: deferredAsset, configurable: true });
    Object.defineProperty(client, "readFileThumbnail", { value: deferredThumb, configurable: true });

    const assetKey = `${"b".repeat(64)}.png`;
    const docOverride: GenuiSurfaceDocument = {
      id: "gen_rpc_race",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Showcase Race",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 320,
      sha256: "race1",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_rpc_race" title="Showcase Race"}',
      html: `<div class="rm-card" data-rm-showcase><figure data-rm-shot data-src="genui-asset:${assetKey}"><figcaption>Shot</figcaption></figure></div>`,
    };

    let bumpWorkspaces!: () => void;
    function Harness() {
      const [rev, setRev] = useState(0);
      bumpWorkspaces = () => setRev((n) => n + 1);
      return (
        <InlineGenui
          directive={{ id: "gen_rpc_race", title: "Showcase Race" }}
          workspaceId="w-main"
          workspacePath="/Users/dev/ramulus"
          workspaces={[{ id: "w-main", path: "/Users/dev/ramulus", name: `ws-${rev}` }]}
          documentOverride={{ ...docOverride, libs: [...docOverride.libs] }}
        />
      );
    }

    const view = renderInWorkbench(<Harness />, client);
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      expect(nonce).toBeTruthy();

      const replies: Array<Record<string, unknown>> = [];
      const postSpy = vi.fn((msg: unknown) => {
        if (msg && typeof msg === "object") replies.push(msg as Record<string, unknown>);
      });
      Object.defineProperty(iframe!.contentWindow!, "postMessage", { value: postSpy, configurable: true });

      // 1. Iframe dispatches both archived genui-asset and external hostfs loadImage RPCs while canonicalReady is still false.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiRpc: true,
            nonce,
            callId: "race-asset",
            method: "loadImage",
            payload: { path: `genui-asset:${assetKey}`, maxEdge: 1200 },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiRpc: true,
            nonce,
            callId: "race-hostfs",
            method: "loadImage",
            payload: { path: "/Volumes/Data/verification/01.png", maxEdge: 1200 },
          },
        }),
      );
      expect(resolvers).toHaveLength(2);

      const initialSrc = iframe!.getAttribute("srcdoc");
      // 2. Before either fetch settles, __ramulusGenuiReady flips canonicalReady (false -> true) AND workspaces updates.
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe!.contentWindow,
            data: { __ramulusGenuiReady: true, nonce, height: 420 },
          }),
        );
        bumpWorkspaces();
      });

      expect(iframe!.style.height).toBe("420px");
      expect(iframe!.getAttribute("srcdoc")).toBe(initialSrc);

      // 3. Now resolve both in-flight fetches — BOTH RPC replies must still reach the iframe without being dropped.
      await act(async () => {
        for (const fn of resolvers.splice(0)) fn();
      });

      await waitFor(() => {
        expect(replies.find((r) => r.callId === "race-asset")?.ok).toBe(true);
        expect(replies.find((r) => r.callId === "race-hostfs")?.ok).toBe(true);
      });
      expect(String(replies.find((r) => r.callId === "race-asset")?.url)).toMatch(/^data:image\/png;base64,/);
      expect(String(replies.find((r) => r.callId === "race-hostfs")?.url)).toMatch(/^data:image\/png;base64,/);

      // 4. Verify the CSS loading state, warm-preview fallback preservation, priority image queue,
      // and generous RPC timeouts are shipped in srcDoc without a fake image data URL.
      const srcdoc = iframe?.getAttribute("srcdoc") ?? "";
      expect(srcdoc).not.toContain("LOADING_IMG_PLACEHOLDER");
      expect(srcdoc).toContain("transparent 1×1 GIF can never flash");
      expect(srcdoc).toContain('data-rm-img-state", "upgrading"');
      expect(srcdoc).toContain("IMAGE_RPC_CONCURRENCY");
      expect(srcdoc).toContain(
        'method === "loadMedia" || method === "mediaPart" ? 120000 : method === "loadImage" ? 45000 : 20000',
      );
    } finally {
      view.dispose();
    }
  });

  it("falls back to full file preview when readFileThumbnail fails, propagates relay_large_media with allowLarge retry, and probes HEAD before pulling large Relay media", async () => {
    const { HostRequestError } = await import("@ramulus/client");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);

    Object.defineProperty(client, "getRouteKind", { value: () => "relay", configurable: true });
    const thumbSpy = vi.fn(async (_ws: string, path: string, opts?: { allowLarge?: boolean }) => {
      if (path === "shots/gated.gif" && !opts?.allowLarge) {
        throw new HostRequestError(413, "relay_large_media", "Large media requires confirmation over Free Relay");
      }
      if (path === "shots/broken-thumb.png") {
        throw new Error("sips failed");
      }
      return new Blob([pngBytes], { type: "image/png" });
    });
    const previewSpy = vi.fn(
      async (_ws: string, path: string, _sig?: AbortSignal, _prev?: Blob, opts?: { allowLarge?: boolean }) => {
        if (path === "videos/big.mp4") {
          if (!opts?.allowLarge) {
            throw new HostRequestError(413, "relay_large_media", "Large media requires confirmation");
          }
          return new Blob([mp4Bytes], { type: "video/mp4" });
        }
        return new Blob([pngBytes], { type: "image/png" });
      },
    );
    const probeSpy = vi.fn(async () => ({
      size: 9 * 1024 * 1024,
      mime: "video/mp4",
      etag: 'W/"big-mp4"',
      acceptRanges: true,
    }));
    Object.defineProperty(client, "readFileThumbnail", { value: thumbSpy, configurable: true });
    Object.defineProperty(client, "readFilePreview", { value: previewSpy, configurable: true });
    Object.defineProperty(client, "probeFilePreview", { value: probeSpy, configurable: true });

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_relay_recovery",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Relay Media Recovery",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 320,
      sha256: "relrec",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_relay_recovery" title="Relay Media Recovery"}',
      html: '<div class="rm-card"><img data-rm-img="shots/broken-thumb.png" alt="Broken thumb" /></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_relay_recovery", title: "Relay Media Recovery" }}
        workspaceId="w-main"
        workspacePath="/Users/dev/ramulus"
        documentOverride={docOverride}
      />,
      client,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const nonce = /"nonce":"([^"]+)"/.exec(iframe?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const replies: Array<Record<string, unknown>> = [];
      Object.defineProperty(iframe!.contentWindow!, "postMessage", {
        value: vi.fn((msg: unknown) => {
          if (msg && typeof msg === "object") replies.push(msg as Record<string, unknown>);
        }),
        configurable: true,
      });

      const sendRpc = (callId: string, method: string, payload: Record<string, unknown>) => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe!.contentWindow,
            data: { __ramulusGenuiRpc: true, nonce, callId, method, payload },
          }),
        );
      };

      // 1. Thumbnail failure gracefully falls back to readFilePreview.
      sendRpc("fb-1", "loadImage", { path: "shots/broken-thumb.png", maxEdge: 1200 });
      await waitFor(() => expect(replies.find((r) => r.callId === "fb-1")).toBeTruthy());
      expect(replies.find((r) => r.callId === "fb-1")?.ok).toBe(true);
      expect(previewSpy).toHaveBeenCalledWith(
        "w-main",
        "shots/broken-thumb.png",
        expect.anything(),
        undefined,
        undefined,
      );

      // 2. Free Relay >5 MiB image propagates code="relay_large_media" and succeeds once user confirms allowLarge=true.
      sendRpc("gate-1", "loadImage", { path: "shots/gated.gif", maxEdge: 960 });
      await waitFor(() => expect(replies.find((r) => r.callId === "gate-1")).toBeTruthy());
      expect(replies.find((r) => r.callId === "gate-1")?.ok).toBe(false);
      expect(replies.find((r) => r.callId === "gate-1")?.code).toBe("relay_large_media");

      sendRpc("gate-2", "loadImage", { path: "shots/gated.gif", maxEdge: 960, allowLarge: true, force: true });
      await waitFor(() => expect(replies.find((r) => r.callId === "gate-2")).toBeTruthy());
      expect(replies.find((r) => r.callId === "gate-2")?.ok).toBe(true);

      // 3. Large Relay video checks HEAD probe FIRST (never pulls 9 MB before confirmation), then succeeds on allowLarge=true.
      const previewCallsBeforeVideo = previewSpy.mock.calls.length;
      vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
      const open = vi.fn(async () => null);
      Object.defineProperty(client, "openFilePlayback", { value: open, configurable: true });
      sendRpc("vid-1", "loadMedia", { path: "videos/big.mp4", segmented: true });
      await waitFor(() => expect(replies.find((r) => r.callId === "vid-1")).toBeTruthy());
      expect(replies.find((r) => r.callId === "vid-1")?.ok).toBe(false);
      expect(replies.find((r) => r.callId === "vid-1")?.code).toBe("relay_large_media");
      expect(probeSpy).toHaveBeenCalledWith("w-main", "videos/big.mp4", expect.anything());
      expect(previewSpy.mock.calls.length).toBe(previewCallsBeforeVideo);

      expect(open).not.toHaveBeenCalled();
      const probes = probeSpy.mock.calls.length;
      sendRpc("vid-2", "loadMedia", { path: "videos/big.mp4", allowLarge: true, segmented: true });
      await waitFor(() => expect(replies.find((r) => r.callId === "vid-2")).toBeTruthy());
      expect(replies.find((r) => r.callId === "vid-2")?.ok).toBe(true);
      expect(probeSpy).toHaveBeenCalledTimes(probes);
      expect(open).toHaveBeenCalledWith(
        "w-main",
        "videos/big.mp4",
        expect.objectContaining({ allowLarge: true, largeOnly: true }),
      );
      expect(previewSpy).toHaveBeenCalledWith("w-main", "videos/big.mp4", expect.anything(), undefined, {
        allowLarge: true,
      });
    } finally {
      view.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("uses small local originals on Desktop, reuses the cache and requests conversion only after a decoder failure", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const clip = new Blob(["movie"], { type: "video/mp4" });
    const image = new Blob(["image"], { type: "image/png" });
    const thumb = vi.fn(async () => image);
    const read = vi.fn(async () => image);
    const asset = vi.fn(async () => clip);
    const playback = {
      duration: 6,
      partSeconds: 3.2,
      hasAudio: false,
      etag: "rev",
      size: clip.size,
      readPart: vi.fn(),
    };
    const open = vi.fn(async (_id: string, _key: string, opts: { largeOnly: boolean }) =>
      opts.largeOnly ? null : playback,
    );
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    Object.defineProperties(client, {
      baseUrl: { value: "http://127.0.0.1:4321" },
      openGenuiAssetPlayback: { value: open },
      getGenuiAsset: { value: asset },
      readFileThumbnail: { value: thumb },
      readFilePreview: { value: read },
    });
    const path = `genui-asset:${"b".repeat(64)}.mp4`;
    const doc: GenuiSurfaceDocument = {
      id: "gen_desktop",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Desktop media",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: null,
      sha256: "desktop",
      sizeBytes: 120,
      createdAt: Date.now(),
      ref: '::genui{id="gen_desktop"}',
      html: `<div data-rm-video="${path}"></div>`,
    };
    const view = renderInWorkbench(
      <InlineGenui directive={{ id: doc.id }} workspaceId="w-main" workspacePath="/demo" documentOverride={doc} />,
      client,
      { ...webPlatform(), kind: "desktop" },
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame")!;
      const nonce = /"nonce":"([^"]+)"/.exec(iframe.srcdoc)![1];
      const source = iframe.contentWindow!;
      const post = vi.spyOn(source, "postMessage");
      const rpc = async (callId: string, method: string, payload: Record<string, unknown>) => {
        window.dispatchEvent(
          new MessageEvent("message", { source, data: { __ramulusGenuiRpc: true, nonce, callId, method, payload } }),
        );
        const result = () => post.mock.calls.find(([msg]) => msg.callId === callId)?.[0];
        await waitFor(() => expect(result()?.ok).toBe(true));
        return result();
      };
      expect((await rpc("cold", "loadMedia", { path, segmented: true })).canConvert).toBe(true);
      expect(open.mock.calls[0]?.[2].largeOnly).toBe(true);
      expect((await rpc("warm", "loadMedia", { path, segmented: true })).blob).toBe(clip);
      expect(asset).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      expect((await rpc("codec", "loadMedia", { path, segmented: true, convert: true })).parts).toMatchObject({
        duration: 6,
      });
      expect(open.mock.calls[1]?.[2].largeOnly).toBe(false);
      view.store.resources!.prime("dir:w-main:shots", [{ path: "shots/small.png", size: image.size }]);
      await rpc("strip", "loadImage", { path: "shots/small.png", maxEdge: 400 });
      await rpc("larger", "loadImage", { path: "shots/small.png", maxEdge: 1300 });
      expect(read).toHaveBeenCalledOnce();
      expect(thumb).not.toHaveBeenCalled();
      await rpc("unknown", "loadImage", { path: "shots/other.png", maxEdge: 400 });
      expect(thumb).toHaveBeenCalledOnce();
    } finally {
      view.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("streams large inline video through a frame-scoped reader and falls back to a Blob without a second full copy", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const path = "demos/long.mp4";
    const size = 31 * 1024 * 1024;
    const blob = new Blob([new Uint8Array(size)], { type: "video/mp4" });
    const readBlob = vi.fn(async () => blob);
    const copy = vi.spyOn(blob, "arrayBuffer");
    const readPart = vi.fn(async (_index: number, _signal: AbortSignal) => new ArrayBuffer(32));
    const playback = { duration: 45, size, partSeconds: 3.2, hasAudio: false, etag: "private", readPart };
    const open = vi.fn(async () => playback);
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    Object.defineProperties(client, {
      probeFilePreview: { value: async () => ({ size }) },
      readFilePreview: { value: readBlob },
      openFilePlayback: { value: open },
    });
    const doc: GenuiSurfaceDocument = {
      id: "gen_stream",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Demo",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 320,
      sha256: "stream",
      sizeBytes: 64,
      createdAt: Date.now(),
      ref: '::genui{id="gen_stream"}',
      html: '<div class="rm-card"><div data-rm-video="demos/long.mp4"></div></div>',
    };
    const view = renderInWorkbench(
      <InlineGenui directive={{ id: doc.id }} workspaceId="w-main" workspacePath="/demo" documentOverride={doc} />,
      client,
    );
    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame")!;
      const nonce = /"nonce":"([^"]+)"/.exec(iframe.getAttribute("srcdoc") ?? "")![1];
      const source = iframe.contentWindow!;
      const post = vi.fn();
      Object.defineProperty(source, "postMessage", {
        value: (msg: { __ramulusGenuiRpcResult?: boolean }) => {
          if (msg.__ramulusGenuiRpcResult) post(msg);
        },
        configurable: true,
      });
      const rpc = (method: string, payload: Record<string, unknown>, key = nonce) =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source,
            data: { __ramulusGenuiRpc: true, nonce: key, callId: method, method, payload },
          }),
        );
      rpc("loadMedia", { path, segmented: true });
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      const result = post.mock.calls[0]![0];
      expect(result).toMatchObject({ ok: true, size, parts: { duration: 45, partSeconds: 3.2, hasAudio: false } });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(readBlob).not.toHaveBeenCalled();
      rpc("mediaPart", { path, player: 1, index: 3 }, "bad-nonce");
      rpc("mediaPart", { path: "other.mp4", player: 1, index: 3 });
      rpc("mediaPart", { path, player: 1, index: 15 });
      expect(readPart).not.toHaveBeenCalled();
      rpc("mediaPart", { path, player: 1, index: 3 });
      await waitFor(() => expect(post).toHaveBeenCalledTimes(4));
      expect(readPart).toHaveBeenCalledWith(3, expect.anything());
      expect(post.mock.calls[3]![0].buffer.byteLength).toBe(32);
      rpc("mediaPart", { path, player: 1, index: 4 });
      rpc("mediaPart", { path, player: 2, index: 6 });
      rpc("mediaPart", { path, player: 1, index: 5 });
      // Playback prefetches two parts concurrently. Only a seek or stop
      // from the originating player should cancel a pending part.
      expect(readPart.mock.calls[1]![1].aborted).toBe(false);
      rpc("mediaPart", { path, player: 1, index: 6 });
      expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ ok: false });
      rpc("cancelMediaPart", { path, player: 1, index: 4 });
      expect(readPart.mock.calls[1]![1].aborted).toBe(true);
      expect(readPart.mock.calls[3]![1].aborted).toBe(false);
      expect(readPart.mock.calls[2]![1].aborted).toBe(false);
      rpc("cancelMediaPart", { path, player: 2, index: 6 }, "bad-nonce");
      rpc("cancelMediaPart", { path: "other.mp4", player: 2, index: 6 });
      expect(readPart.mock.calls[2]![1].aborted).toBe(false);
      rpc("cancelMediaPart", { path, player: 2, index: 6 });
      expect(readPart.mock.calls[2]![1].aborted).toBe(true);
      expect(readPart.mock.calls[3]![1].aborted).toBe(false);
      expect(readPart).toHaveBeenCalledTimes(4);
      rpc("loadMedia", { path, segmented: false });
      await waitFor(() => expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ ok: true, size }));
      expect(post.mock.calls.at(-1)![0].blob).toBe(blob);
      expect(copy).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
      const download = vi.fn(async () => ({ url: `https://example.test/media-stream/${"x".repeat(43)}` }));
      Object.defineProperty(client, "createFileStreamTicket", { value: download });
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      rpc("downloadMedia", { path }, "bad-nonce");
      rpc("downloadMedia", { path: "other.mp4" });
      expect(download).not.toHaveBeenCalled();
      rpc("downloadMedia", { path });
      rpc("downloadMedia", { path });
      await waitFor(() => expect(click).toHaveBeenCalledOnce());
      expect(download).toHaveBeenCalledExactlyOnceWith("w-main", path, { download: true });
      expect(click.mock.instances[0]).toMatchObject({ download: "long.mp4" });
      expect(JSON.stringify(post.mock.calls)).not.toContain("https://example.test/media-stream");
    } finally {
      view.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("keeps concurrent video reads independent and cancels only obsolete parts on seek", async () => {
    const html = '<div data-rm-video="demo.mp4"></div>';
    const nonce = "part-window";
    const doc = buildGenuiSrcDoc(html, { nonce, snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    const requests: { callId: string; method: string; payload: { player: number; index: number } }[] = [];
    const send = vi.spyOn(window.parent, "postMessage").mockImplementation((msg) => {
      if (msg.__ramulusGenuiRpc && msg.nonce === nonce) requests.push(msg);
    });
    class Source extends EventTarget {
      static isTypeSupported = () => true;
      readyState = "open";
      addSourceBuffer() {
        return Object.assign(new EventTarget(), { buffered: { length: 0 } });
      }
    }
    vi.stubGlobal("MediaSource", Source);
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL() {
          return "blob:demo";
        }
      },
    );
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(requests[0]?.method).toBe("loadMedia"));
      const video = document.querySelector("video")!;
      const reply = (callId: string, payload: object) =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window.parent,
            data: { __ramulusGenuiRpcResult: true, nonce, callId, ...payload },
          }),
        );
      reply(requests[0]!.callId, {
        ok: true,
        parts: { duration: 45, partSeconds: 3.2, hasAudio: false, mime: "video/mp4" },
      });
      await waitFor(() => expect(requests[1]?.method).toBe("mediaPart"));
      Object.defineProperty(video, "paused", { value: false });
      video.dispatchEvent(new Event("play"));
      const reads = () => requests.filter((r) => r.method === "mediaPart").map((r) => r.payload);
      const [first, next] = reads();
      expect(reads().map((r) => r.index)).toEqual([0, 1]);
      expect(first?.player).toBe(next?.player);
      Object.defineProperty(video, "currentTime", { value: 15 });
      video.dispatchEvent(new Event("seeking"));
      expect(requests.filter((r) => r.method === "cancelMediaPart").map((r) => r.payload)).toEqual([first, next]);
      expect(reads().map((r) => r.index)).toEqual([0, 1, 4, 5]);
      reply(requests[1]!.callId, { ok: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(requests.filter((r) => r.method === "loadMedia")).toHaveLength(1);
    } finally {
      send.mockRestore();
      vi.unstubAllGlobals();
      document.body.innerHTML = prevHtml;
    }
  });

  it("waits for each image to load and keeps failed siblings independently recoverable", async () => {
    const html =
      '<div class="rm-card"><img data-rm-img="data:image/png;base64,AAAA" alt="A"><img data-rm-img="data:image/png;base64,BBBB" alt="B"></div>';
    const srcDoc = buildGenuiSrcDoc(html, {
      nonce: "image-states",
      snapshot: readRamulusVisualSnapshot(),
    });
    const bridge = srcDoc.match(/<script>([\s\S]*?)<\/script>/i)![1]!;
    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = html;
      // happy-dom loads data URLs synchronously. Deliver load/error explicitly.
      const assign = vi.fn();
      const [first, second] = Array.from(document.querySelectorAll("img"));
      for (const img of [first!, second!]) Object.defineProperty(img, "src", { set: assign });
      new Function(bridge)();
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      expect(first!.dataset.rmImgState).toBe("loading");
      expect(second!.dataset.rmImgState).toBe("loading");
      first!.dispatchEvent(new Event("error"));
      second!.dispatchEvent(new Event("error"));
      expect(document.querySelectorAll(".rm-img-fallback")).toHaveLength(2);
      first!.dispatchEvent(new Event("load"));
      expect(first!.dataset.rmImgState).toBe("ready");
      expect(second!.dataset.rmImgState).toBe("error");
      expect(document.querySelectorAll(".rm-img-fallback")).toHaveLength(1);
      expect(second!.nextElementSibling?.className).toBe("rm-img-fallback");
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("bounds standalone images and showcases only inside conversation frames", () => {
    const opts = { nonce: "image-size", snapshot: readRamulusVisualSnapshot() };
    const markup = '<img data-rm-img="cover.png">';
    const rule = ".rm-sc-stage{max-height:320px;}";
    expect(buildGenuiSrcDoc(markup, { ...opts, inline: true })).toContain(rule);
    expect(buildGenuiStreamingShellDoc({ ...opts, inline: true })).toContain(rule);
    expect(buildGenuiSrcDoc(markup, opts)).not.toContain(rule);
  });

  function interceptPoster() {
    let poster: HTMLImageElement;
    vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (this: HTMLImageElement) {
      poster = this;
    });
    return () => poster;
  }

  it("shows the decoded poster before the clip arrives and replaces a failed load on retry", async () => {
    const html = '<div data-rm-video="demo.mp4" data-poster="cover.png"></div>';
    const nonce = "early-poster";
    const doc = buildGenuiSrcDoc(html, { nonce, snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    const requests: { callId: string; method: string }[] = [];
    const send = vi.spyOn(window.parent, "postMessage").mockImplementation((msg) => {
      if (msg.__ramulusGenuiRpc && msg.nonce === nonce) requests.push(msg);
    });
    const reply = (index: number, payload: object) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: { __ramulusGenuiRpcResult: true, nonce, callId: requests[index]!.callId, ...payload },
        }),
      );
    };
    const poster = interceptPoster();
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(requests.map((r) => r.method)).toEqual(["loadImage", "loadMedia"]));
      const video = document.querySelector("video")!;
      const stage = video.closest(".rm-media-stage")!;
      const url = "data:image/png;base64,AAAA";
      reply(0, { ok: true, url });
      await waitFor(() => expect(poster()?.onload).toBeTruthy());
      expect(video.poster).toBeFalsy();
      poster().dispatchEvent(new Event("load"));
      expect(video.poster).toBe(url);
      expect(video.hasAttribute("src")).toBe(false);
      expect(stage.classList.contains("is-awaiting-frame")).toBe(false);
      expect(stage.getAttribute("aria-busy")).toBe("true");
      reply(1, { ok: false });
      await waitFor(() => expect(stage.querySelector(".rm-media-status.is-error")).toBeTruthy());
      stage.querySelector<HTMLButtonElement>(".is-error button:not(.is-primary)")!.click();
      await waitFor(() => expect(requests[2]?.method).toBe("loadMedia"));
      expect(stage.querySelector("video")).not.toBe(video);
      reply(2, { ok: false });
      await waitFor(() => expect(stage.getAttribute("aria-busy")).toBe("false"));
    } finally {
      send.mockRestore();
      document.body.innerHTML = prevHtml;
    }
  });

  it("shows the shared three-dot motion and an accessible label for pending embedded reads", async () => {
    const html = '<div data-rm-code="notes.ts"></div><div data-rm-diff="notes.ts"></div>';
    const doc = buildGenuiSrcDoc(html, {
      nonce: "read-pending",
      snapshot: { ...readRamulusVisualSnapshot(), reducedMotion: true },
      labels: { loadingSnippet: "Reading code", loadingDiff: "Reading changes" },
    });
    expect(doc).toContain("@keyframes loading-dot-wave");
    const prevHtml = document.body.innerHTML;
    const reduced = document.documentElement.hasAttribute("data-rm-reduced-motion");
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(document.querySelectorAll(".rm-media-status .loading-dots")).toHaveLength(2));
      expect(document.documentElement.hasAttribute("data-rm-reduced-motion")).toBe(true);
      for (const label of ["Reading code", "Reading changes"]) {
        const state = document.querySelector(`[role="status"][aria-label="${label}"]`);
        expect(state?.querySelectorAll(".loading-dots > span")).toHaveLength(3);
        expect(state?.textContent).toBe("");
      }
    } finally {
      document.documentElement.toggleAttribute("data-rm-reduced-motion", reduced);
      document.body.innerHTML = prevHtml;
    }
  });

  it.each(["div", "video"])("keeps the first frame with a failed or late poster on %s", async (tag) => {
    const html = `<${tag} data-rm-video="data:video/mp4;base64,AAAA" data-poster="data:image/png;base64,AAAA"></${tag}>`;
    const doc = buildGenuiSrcDoc(html, { nonce: "late-cover", snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    const poster = interceptPoster();
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(document.querySelector("video + .rm-media-hud")).toBeTruthy());
      const video = document.querySelector("video")!;
      const wait = document.querySelector<HTMLElement>(".rm-video-wait")!;
      video.dispatchEvent(new Event("loadedmetadata"));
      expect(wait.hidden).toBe(false);
      poster().dispatchEvent(new Event("error"));
      expect(video.preload).toBe("auto");
      video.dispatchEvent(new Event("loadeddata"));
      expect(wait.hidden).toBe(true);
      Object.defineProperty(video, "paused", { value: false, configurable: true });
      poster().dispatchEvent(new Event("load"));
      expect(video.poster).toBeFalsy();
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it.each(["poster-first", "video-first", "cancel", "already-playing"])(
    "keeps the cover playable while the archive loads (%s)",
    async (order) => {
      const html = '<div data-rm-video="clip.mp4" data-poster="cover.png"></div>';
      const nonce = `cover-${order}`;
      const doc = buildGenuiSrcDoc(html, { nonce, snapshot: readRamulusVisualSnapshot() });
      const prevHtml = document.body.innerHTML;
      const send = vi.spyOn(window.parent, "postMessage");
      const poster = document.createElement("img");
      vi.stubGlobal("Image", function Image() {
        return poster;
      });
      const reply = (method: string, values: Record<string, unknown>) => {
        const request = send.mock.calls.find(([msg]) => msg.nonce === nonce && msg.method === method)?.[0];
        expect(request).toBeTruthy();
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window.parent,
            data: { __ramulusGenuiRpcResult: true, nonce, callId: request.callId, ok: true, ...values },
          }),
        );
      };
      try {
        document.body.innerHTML = html;
        new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
        await waitFor(() => expect(send.mock.calls.some(([msg]) => msg.method === "loadImage")).toBe(true));
        const video = document.querySelector("video")!;
        const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
        const playButton = document.querySelector<HTMLButtonElement>(".rm-media-hud .is-primary")!;
        const loadCover = async () => {
          reply("loadImage", { url: "data:image/png;base64,AAAA" });
          await waitFor(() => expect(poster.onload).toBeTypeOf("function"));
        };
        if (order === "poster-first" || order === "cancel") {
          expect(document.querySelector<HTMLElement>(".rm-video-wait")?.hidden).toBe(false);
          await loadCover();
          fireEvent.load(poster);
          expect(video.poster).toBe("data:image/png;base64,AAAA");
          expect(video.closest(".rm-media-stage")?.classList.contains("is-cover")).toBe(false);
          video.click();
          if (order === "cancel") playButton.click();
          expect(play).not.toHaveBeenCalled();
        }
        reply("loadMedia", { blob: new Blob(["clip"]), kind: "video", mime: "video/webm" });
        await waitFor(() => expect(video.getAttribute("src")).toBeTruthy());
        if (order === "video-first") {
          Object.defineProperty(video, "readyState", { value: 4, configurable: true });
          fireEvent.loadedData(video);
          await loadCover();
          fireEvent.load(poster);
          expect(video.poster).toBe("data:image/png;base64,AAAA");
          playButton.click();
        } else if (order === "already-playing") {
          await loadCover();
          const original = video.poster;
          playButton.click();
          Object.defineProperty(video, "paused", { value: false, configurable: true });
          fireEvent.play(video);
          Object.defineProperty(video, "paused", { value: true, configurable: true });
          fireEvent.pause(video);
          fireEvent.load(poster);
          expect(video.poster).toBe(original);
        }
        expect(play).toHaveBeenCalledTimes(order === "cancel" ? 0 : 1);
      } finally {
        vi.unstubAllGlobals();
        document.body.innerHTML = prevHtml;
      }
    },
  );

  it("keeps the default video name out of card details without hiding authored metadata", async () => {
    const html = [
      '<div data-rm-video="genui-asset:clip"></div>',
      '<div data-rm-video="data:video/mp4;base64,AAAA" data-title=" " data-caption="Screen capture"></div>',
      '<div data-rm-video="data:video/mp4;base64,AAAA" data-title="Video"></div>',
      '<div data-rm-video="demos/run.mp4"></div>',
    ].join("");
    const doc = buildGenuiSrcDoc(html, { nonce: "video-details", snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(document.querySelectorAll(".rm-media-hud")).toHaveLength(4));
      const cards = document.querySelectorAll(".rm-media-card");
      expect(cards[0]!.querySelector(".rm-media-bar")).toBeNull();
      expect(cards[0]!.querySelector(".rm-video-heading span")?.textContent).toBe("Video");
      expect(cards[1]!.querySelector(".rm-media-title")).toBeNull();
      expect(cards[1]!.querySelector(".rm-media-cap")?.textContent).toBe("Screen capture");
      expect(cards[2]!.querySelector(".rm-media-title")?.textContent).toBe("Video");
      expect(cards[3]!.querySelector(".rm-media-title")?.textContent).toBe("run.mp4");
      expect(cards[3]!.querySelector(".rm-media-ctrls button")).toBeTruthy();
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("gives centered video players intrinsic width without forcing their grid columns wider", async () => {
    const html = [
      '<div class="rm-grid">',
      '  <div data-rm-video="data:video/mp4;base64,AAAA" style="max-width:225px;margin:auto"></div>',
      '  <div style="width:fit-content;margin:auto"><div data-rm-video="data:video/mp4;base64,AAAA" data-title="Clip"></div></div>',
      '  <div style="justify-self:center"><video data-rm-video="data:video/mp4;base64,AAAA"></video></div>',
      "</div>",
    ].join("");
    const doc = buildGenuiSrcDoc(html, { nonce: "video-grid", snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = doc.match(/<style>[\s\S]*?<\/style>/i)![0] + html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(document.querySelectorAll(".rm-media-stage")).toHaveLength(3));
      const card = document.querySelector<HTMLElement>(".rm-media-card")!;
      expect(getComputedStyle(card).width).toBe("100%");
      expect(getComputedStyle(card).maxWidth).toBe("225px");
      // happy-dom has no layout engine. Check the sizing inputs for both
      // types of player and the flex/grid items that wrap them.
      const players = document.querySelectorAll(".rm-grid > div > :is(.rm-media-card,.is-direct)");
      expect(players).toHaveLength(2);
      for (const player of players) {
        expect(getComputedStyle(player).getPropertyValue("contain-intrinsic-inline-size")).toBe("90vw");
        const wrapper = getComputedStyle(player.parentElement!);
        expect(wrapper.minWidth).toBe("0");
        expect(wrapper.maxWidth).toBe("100%");
      }
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("recovers a collapsed video without reloading it or bypassing a Relay prompt", async () => {
    const nonce = "video-collapse";
    const html = '<div style="overflow:hidden"><div data-rm-video="clip.mp4" data-title="Clip"></div></div>';
    const doc = buildGenuiSrcDoc(html, { nonce, inline: true, snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    const send = vi.spyOn(window.parent, "postMessage");
    const loads = () => send.mock.calls.filter(([m]) => m.nonce === nonce && m.method === "loadMedia");
    const observers = new Map<Element, () => void>();
    class Observer {
      target!: Element;
      notify: () => void;
      constructor(notify: () => void) {
        this.notify = notify;
      }
      observe(target: Element) {
        this.target = target;
        observers.set(target, this.notify);
      }
      disconnect() {
        observers.delete(this.target);
      }
    }
    try {
      document.body.innerHTML = html;
      new Function("ResizeObserver", doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)(Observer);
      await waitFor(() => expect(loads()).toHaveLength(1));
      const stage = document.querySelector<HTMLElement>(".rm-media-stage")!;
      const video = stage.querySelector("video")!;
      stage.style.visibility = "visible";
      const resize = async (width: number, height = 100) => {
        Object.defineProperties(stage, {
          clientWidth: { configurable: true, value: width },
          offsetHeight: { configurable: true, value: height },
        });
        observers.get(stage)!();
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      };
      const fallback = () => document.querySelector<HTMLButtonElement>("body > .rm-video-fallback");
      await resize(0, 0);
      expect(fallback()).toBeNull();
      await resize(88);
      expect(fallback()).toBeNull();
      await resize(0);
      await resize(14);
      expect(document.querySelectorAll(".rm-video-fallback")).toHaveLength(1);
      expect(fallback()?.textContent).toBe("Clip");
      const fullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(stage, "requestFullscreen", { value: fullscreen });
      fallback()!.click();
      const opens = () => send.mock.calls.filter(([m]) => m.nonce === nonce && m.action === "openMedia");
      expect(fullscreen).not.toHaveBeenCalled();
      expect(opens()).toHaveLength(0);
      await resize(320);
      expect(fallback()).toBeNull();
      expect(stage.querySelector("video")).toBe(video);
      await resize(0);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            __ramulusGenuiRpcResult: true,
            nonce,
            callId: loads()[0]![0].callId,
            ok: false,
            code: "relay_large_media",
          },
        }),
      );
      await waitFor(() => expect(document.querySelector("body > .rm-media-status.is-error")).toBeTruthy());
      expect(fallback()).toBeNull();
      const consent = document.querySelector<HTMLButtonElement>("body > .is-error button.is-primary")!;
      expect(consent.textContent).toBe("Load over Relay");
      expect(opens()).toHaveLength(0);
      await resize(320);
      expect(stage.contains(consent)).toBe(true);
      await resize(0);
      expect(loads()).toHaveLength(1);
      consent.click();
      await waitFor(() => expect(loads()).toHaveLength(2));
      expect(document.querySelector("body > .is-error")).toBeNull();
      await resize(0);
      expect(fallback()).toBeTruthy();
      fallback()!.click();
      expect(opens()).toHaveLength(0);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            __ramulusGenuiRpcResult: true,
            nonce,
            callId: loads()[1]![0].callId,
            ok: true,
            blob: new Blob(["clip"]),
            kind: "video",
            mime: "video/webm",
          },
        }),
      );
      await waitFor(() => expect(opens()).toHaveLength(1));
      expect(fullscreen).not.toHaveBeenCalled();
      stage.remove();
      await resize(0, 0);
      expect(fallback()).toBeNull();
      expect(observers.has(stage)).toBe(false);
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("fits the decoded picture, previews the timeline and seeks only on release", async () => {
    const html = '<div data-rm-video="data:video/mp4;base64,AAAA"></div>';
    const doc = buildGenuiSrcDoc(html, { nonce: "video-fit", snapshot: readRamulusVisualSnapshot() });
    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = html;
      new Function(doc.match(/<script>([\s\S]*?)<\/script>/i)![1]!)();
      await waitFor(() => expect(document.querySelector(".rm-media-scrub")).toBeTruthy());
      const video = document.querySelector("video")!;
      const ratio = () => video.style.getPropertyValue("--rm-video-ratio");
      expect(ratio()).toBe("");
      Object.defineProperties(video, {
        videoWidth: { value: 540, configurable: true },
        videoHeight: { value: 960, configurable: true },
        duration: { value: 100 },
        currentTime: { value: 0, writable: true },
      });
      fireEvent.loadedMetadata(video);
      expect(Number(ratio())).toBeCloseTo(9 / 16);
      Object.defineProperty(video, "videoWidth", { value: 960 });
      fireEvent(video, new Event("resize"));
      expect(Number(ratio())).toBe(1);

      const rail = document.querySelector<HTMLElement>(".rm-media-scrub")!;
      vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 0, 200, 44));
      const point = (clientX: number) => ({ pointerId: 1, pointerType: "touch", button: 0, clientX });
      fireEvent.pointerDown(rail, point(30));
      expect(rail.getAttribute("aria-valuenow")).toBe("10");
      expect(video.currentTime).toBe(0);
      fireEvent.pointerMove(rail, point(70));
      fireEvent.pointerMove(rail, point(130));
      await waitFor(() => expect(rail.getAttribute("aria-valuenow")).toBe("60"));
      expect(video.currentTime).toBe(0);
      fireEvent.pointerMove(rail, point(170));
      fireEvent.pointerUp(rail, point(200));
      expect(video.currentTime).toBe(95);
      expect(rail.getAttribute("aria-valuenow")).toBe("95");
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      expect(video.currentTime).toBe(95);
      expect(rail.classList.contains("is-scrubbing")).toBe(false);
      fireEvent.pointerDown(rail, point(40));
      fireEvent.timeUpdate(video);
      expect(rail.querySelector<HTMLElement>(".rm-media-scrub-fill")?.style.width).toBe("15%");
      fireEvent(window, new Event("blur"));
      fireEvent.pointerUp(rail, point(30));
      expect(rail.classList.contains("is-scrubbing")).toBe(false);
      expect(rail.querySelector(".rm-media-time-preview.is-show")).toBeNull();
      expect(video.currentTime).toBe(95);
      fireEvent.keyDown(rail, { key: "Home" });
      expect(video.currentTime).toBe(0);
      fireEvent.keyDown(rail, { key: "End" });
      expect(video.currentTime).toBe(100);
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("keeps compact video actions in sync with the player across phone and tablet layouts", async () => {
    const html = '<div class="rm-card"><div data-rm-video="data:video/mp4;base64,AAAA" data-title="Clip"></div></div>';
    const srcDoc = buildGenuiSrcDoc(html, {
      nonce: "compact-video",
      inline: true,
      snapshot: readRamulusVisualSnapshot(),
      labels: { more: "更多", playbackSpeed: "倍速" },
    });
    const bridge = srcDoc.match(/<script>([\s\S]*?)<\/script>/i)![1]!;
    const prevHtml = document.body.innerHTML;
    try {
      document.body.innerHTML = html;
      new Function(bridge)();
      await waitFor(() => expect(document.querySelector("video + .rm-media-hud")).toBeTruthy());
      const video = document.querySelector("video")!;
      const stage = video.closest(".rm-media-stage")!;
      expect(stage.classList.contains("is-cover")).toBe(true);
      Object.defineProperty(video, "duration", { value: 17.999999, configurable: true });
      video.dispatchEvent(new Event("timeupdate"));
      expect(stage.querySelector<HTMLElement>(".rm-media-clock")?.dataset.duration).toBe("0:18");
      const wait = stage.querySelector<HTMLElement>(".rm-video-wait")!;
      expect(wait.getAttribute("aria-label")).toBe("Loading media…");
      expect(wait.textContent).toBe("");
      // A synchronous canplay from the test DOM has no decoded frame yet.
      expect(wait.hidden).toBe(false);
      Object.defineProperty(video, "readyState", { value: 3, configurable: true });
      video.dispatchEvent(new Event("canplay"));
      expect(wait.hidden).toBe(true);
      Object.defineProperty(video, "paused", { value: false, configurable: true });
      video.dispatchEvent(new Event("waiting"));
      expect(wait.hidden).toBe(false);
      video.dispatchEvent(new Event("playing"));
      expect(wait.hidden).toBe(true);
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("pause"));
      expect(stage.classList.contains("is-cover")).toBe(false);
      const more = document.querySelector<HTMLButtonElement>(".rm-media-more")!;
      const speed = document.querySelector<HTMLButtonElement>(".rm-media-rate")!;
      const loop = document.querySelector<HTMLButtonElement>(".rm-media-tools .is-loop")!;
      const fast = document.querySelector<HTMLButtonElement>(".rm-media-card .rm-seg button:nth-child(5)")!;
      expect(more.getAttribute("aria-label")).toBe("更多");
      expect(more.getAttribute("aria-expanded")).toBe("false");
      speed.click();
      expect(speed.getAttribute("aria-expanded")).toBe("true");
      expect(stage.contains(fast)).toBe(true);
      more.click();
      expect(speed.getAttribute("aria-expanded")).toBe("false");
      expect(more.getAttribute("aria-expanded")).toBe("true");
      const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
      video.click();
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(play).not.toHaveBeenCalled();
      more.click();
      loop.click();
      expect(video.loop).toBe(true);
      expect(loop.getAttribute("aria-pressed")).toBe("true");
      fast.click();
      expect(video.playbackRate).toBe(1.5);
      expect(fast.getAttribute("aria-pressed")).toBe("true");
      expect(more.getAttribute("aria-expanded")).toBe("false");
      more.click();
      fast.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(more.getAttribute("aria-expanded")).toBe("false");
      const send = vi.spyOn(window.parent, "postMessage");
      const fullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(stage, "requestFullscreen", { value: fullscreen });
      const expand = document.querySelector<HTMLButtonElement>(".is-expand")!;
      expect(expand.title).toBe("Expand preview");
      expand.click();
      expect(fullscreen).not.toHaveBeenCalled();
      expect(send.mock.calls.at(-1)![0].action).toBe("openMedia");
      const payload = send.mock.calls.at(-1)![0].payload;
      expect(payload).toMatchObject({ playbackRate: 1.5, loop: true });
      const download = stage.querySelector<HTMLButtonElement>(".rm-media-hud > .is-download")!;
      expect(download.closest(".rm-media-tools")).toBeNull();
      fireEvent.click(download, { altKey: true });
      const rpc = send.mock.calls.at(-1)![0];
      expect(rpc).toMatchObject({
        method: "downloadMedia",
        payload: { path: "data:video/mp4;base64,AAAA", title: "Clip", saveAs: true },
      });
      expect(download.disabled).toBe(true);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: { __ramulusGenuiRpcResult: true, nonce: "compact-video", callId: rpc.callId, ok: false },
        }),
      );
      await waitFor(() => expect(download.disabled).toBe(false));
      expect(video.playbackRate).toBe(1.5);
      expect(video.loop).toBe(true);
      const state = { currentTime: 12.5, playbackRate: 1.25, loop: false, muted: true, volume: 0.6 };
      const restore = (playbackId: number) =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window.parent,
            data: { __ramulusGenuiPlayback: true, nonce: "compact-video", playbackId, state },
          }),
        );
      restore(payload.playbackId + 1);
      expect(video.playbackRate).toBe(1.5);
      restore(payload.playbackId);
      expect(video.playbackRate).toBe(1.25);
      expect(video.loop).toBe(false);
      expect(video.muted).toBe(true);
      expect(video.volume).toBe(0.6);
      expect(speed.textContent).toContain("1.25×");
      expect(loop.getAttribute("aria-pressed")).toBe("false");
    } finally {
      document.body.innerHTML = prevHtml;
    }
  });

  it("expands a focused chat video in the window and returns its position only when the preview closes", async () => {
    await preloadMediaPreviewModal();
    const path = `data:video/mp4;base64,${"AAAA".repeat(400)}`;
    const view = renderInWorkbench(
      <Markdown text={`\`\`\`genui\n<div data-rm-video="${path}"></div>\n\`\`\``} />,
      undefined,
      { ...webPlatform(), kind: "desktop" },
    );
    let fullscreen: Element | null = null;
    const request = vi.fn(async function (this: HTMLElement) {
      fullscreen = this;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    Object.defineProperties(document, {
      fullscreenEnabled: { configurable: true, value: true },
      fullscreenElement: { configurable: true, get: () => fullscreen },
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: request });
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
    try {
      const frame = await waitFor(() => {
        const node = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
        expect(node?.getAttribute("allow")).toBe("fullscreen 'none'");
        return node!;
      });
      const nonce = /"nonce":"([^"]+)"/.exec(frame.srcdoc)?.[1];
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      const expand = () =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            data: {
              __ramulusGenuiAction: true,
              nonce,
              action: "openMedia",
              payload: { path, kind: "video", playbackId: 7, currentTime: 5, playbackRate: 1.5 },
            },
          }),
        );
      // A background frame cannot use a gesture elsewhere in the Workbench to enter fullscreen.
      expand();
      await waitFor(() => expect(document.querySelector("video.preview-video-el")).toBeTruthy());
      expect(request).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(document.querySelector("[data-media-preview-modal]")).toBeNull());

      frame.focus();
      expand();
      const video = await waitFor(() => {
        const player = document.querySelector<HTMLVideoElement>("[data-expanded-video] video.preview-video-el");
        expect(player).toBeTruthy();
        return player!;
      });
      expect(request).not.toHaveBeenCalled();
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(5);
      fireEvent.click(screen.getByRole("button", { name: translate(createI18n("zh-CN"), "preview.fullscreen") }));
      await waitFor(() => expect(request).toHaveBeenCalledOnce());
      expect(fullscreen).toBe(document.querySelector(".preview-video-shell.is-fullscreen"));
      video.currentTime = 8;
      fullscreen = null;
      fireEvent(document, new Event("fullscreenchange"));
      expect(document.querySelector(".preview-video-shell.is-fullscreen")).toBeNull();
      expect(document.querySelector("video.preview-video-el")).toBe(video);
      expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ __ramulusGenuiPlayback: true }), "*");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({
          __ramulusGenuiPlayback: true,
          playbackId: 7,
          state: expect.objectContaining({ currentTime: 8, playbackRate: 1.5 }),
        }),
        "*",
      );
      await waitFor(() => expect(document.querySelector("[data-media-preview-modal]")).toBeNull());
    } finally {
      Reflect.deleteProperty(document, "fullscreenEnabled");
      Reflect.deleteProperty(document, "fullscreenElement");
      Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
      Reflect.deleteProperty(navigator, "userActivation");
      view.dispose();
    }
  });

  it("renders custom Ramulus video/audio HUD without native controls and bridges openMedia into global MediaPreviewProvider", async () => {
    await preloadMediaPreviewModal();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const streamSpy = vi.fn(async (wsId: string, path: string) => ({
      url: `http://127.0.0.1:4312/media-stream/${encodeURIComponent(wsId)}/${encodeURIComponent(path)}`,
      size: 1_572_864,
      mime: "video/mp4",
      etag: "etag-1",
    }));
    const assetKey = `${"c".repeat(64)}.mp4`;
    const getAssetSpy = vi.fn(
      async () =>
        new Blob([new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])], {
          type: "video/mp4",
        }),
    );
    Object.defineProperty(client, "createFileStreamTicket", { value: streamSpy, configurable: true });
    Object.defineProperty(client, "getGenuiAsset", { value: getAssetSpy, configurable: true });
    const onOpenFile = vi.fn();

    const docOverride: GenuiSurfaceDocument = {
      id: "gen_media_hud",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-main",
      turnId: null,
      title: "Flow Demo",
      summary: null,
      kind: "report",
      libs: [],
      heightHint: 360,
      sha256: "mh1",
      sizeBytes: 180,
      createdAt: Date.now(),
      ref: '::genui{id="gen_media_hud" title="Flow Demo"}',
      html: '<div class="rm-card"><div data-rm-video="demos/flow.mp4" data-title="Permissions flow" data-caption="1440×900 · 30fps"></div><div data-rm-audio="demos/note.mp3" data-title="Voice note"></div></div>',
    };

    const view = renderInWorkbench(
      <InlineGenui
        directive={{ id: "gen_media_hud", title: "Flow Demo" }}
        agentId="a-1"
        workspaceId="w-main"
        workspacePath="/Users/dev/ramulus"
        onOpenFile={onOpenFile}
        documentOverride={docOverride}
      />,
      client,
    );

    try {
      const iframe = view.container.querySelector<HTMLIFrameElement>("iframe.genui-frame");
      expect(iframe).toBeTruthy();
      const srcDoc = iframe?.getAttribute("srcdoc") ?? "";

      // Custom Ramulus HUD & silent MP4 detector replace browser-default `<video controls>`
      expect(srcDoc).toContain("mountRamulusVideoPlayer");
      expect(srcDoc).toContain("mountRamulusAudioPlayer");
      expect(srcDoc).toContain("detectMp4HasAudio");
      // The inline overlay shares the picture's cell. At rest it must
      // let the next tap reach the picture, including on a paused frame.
      expect(srcDoc).toContain(".rm-media-stage > .rm-media-hud{grid-area:1/1;");
      expect(srcDoc).toMatch(
        /\.rm-media-stage:not\(\.is-fullscreen\)\[data-resting\] > \.rm-media-hud[^{]*\{[^}]*pointer-events:none/,
      );
      expect(srcDoc).not.toMatch(/\.rm-media-hud\s*\{[^}]*position:\s*(absolute|fixed)/);
      // A single play button moves out of the picture after the first interaction.
      expect(srcDoc).not.toContain("rm-media-center-play");
      expect(srcDoc).not.toContain('data-hud="hidden"');
      expect(srcDoc).toContain("openMedia:");
      expect(srcDoc).not.toContain("media.controls = true;");

      // All injected scripts remain valid syntax
      const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
      expect(scripts.length).toBeGreaterThan(0);
      for (const m of scripts) {
        expect(() => new Function(m[1] ?? "")).not.toThrow();
      }

      const nonce = /"nonce":"([^"]+)"/.exec(srcDoc)?.[1] ?? "";

      // 1. Unsafe external URLs in openMedia are ignored
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openMedia",
            payload: { path: "https://evil.example/video.mp4", kind: "video" },
          },
        }),
      );
      expect(document.querySelector('[data-media-preview-modal="true"]')).toBeNull();

      const post = vi.fn();
      Object.defineProperty(iframe!.contentWindow!, "postMessage", { value: post, configurable: true });
      // 2. Workspace video opens global MediaPreviewOverlayModal using HTTP Range stream ticket & carries playback state
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openMedia",
            payload: {
              path: "demos/flow.mp4",
              kind: "video",
              title: "Permissions flow",
              caption: "1440×900 · 30fps",
              currentTime: 9,
              playbackId: 4,
              muted: true,
              volume: 0.4,
              playbackRate: 1.5,
              loop: true,
              hasAudio: false,
            },
          },
        }),
      );
      await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeTruthy());
      await waitFor(() => expect(document.querySelector("video.preview-video-el")).toBeTruthy());
      expect(streamSpy).toHaveBeenCalledWith("w-main", "demos/flow.mp4", expect.anything());
      expect(document.querySelector(".att-preview-title")?.textContent).toBe("Permissions flow");
      let savedName = "";
      const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        savedName = this.download;
      });
      fireEvent.click(screen.getByRole("button", { name: "下载" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(savedName).toBe("flow.mp4");
      expect(streamSpy).toHaveBeenLastCalledWith("w-main", "demos/flow.mp4", { download: true });
      expect(document.querySelector(".att-preview-sub")?.textContent).toContain("1440×900 · 30fps");
      expect(document.querySelector('button[aria-label="静音"]')).toBeNull();
      expect(document.querySelector(".preview-hud-pill")?.textContent).toBe("1.5×");

      const video = document.querySelector<HTMLVideoElement>("video.preview-video-el")!;
      expect(video.volume).toBe(0.4);
      expect(video.muted).toBe(true);
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      fireEvent.loadedMetadata(video);
      video.currentTime = 13;
      // Open button navigates to workspace file and closes modal
      fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
      expect(onOpenFile).toHaveBeenCalledWith("demos/flow.mp4", undefined, undefined);
      expect(post).toHaveBeenCalledWith(
        {
          __ramulusGenuiPlayback: true,
          nonce,
          playbackId: 4,
          state: { currentTime: 13, playbackRate: 1.5, loop: true, muted: true, volume: 0.4 },
        },
        "*",
      );
      await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeNull());

      // 3. Archived genui-asset video opens in global modal without Open button
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe!.contentWindow,
          data: {
            __ramulusGenuiAction: true,
            nonce,
            action: "openMedia",
            payload: {
              path: `genui-asset:${assetKey}`,
              kind: "video",
              title: "Archived Replay",
              hasAudio: false,
            },
          },
        }),
      );
      await waitFor(() => expect(document.querySelector('[data-media-preview-modal="true"]')).toBeTruthy());
      await waitFor(() => expect(getAssetSpy).toHaveBeenCalledWith("gen_media_hud", assetKey, expect.anything()));
      expect(screen.queryByRole("button", { name: "打开文件" })).toBeNull();
      const archivedDownload = vi.fn(async () => ({ url: `https://example.test/media-stream/${"a".repeat(43)}` }));
      Object.defineProperty(client, "createGenuiAssetDownloadTicket", { value: archivedDownload });
      const rpc = (method: string, callId: string) =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe!.contentWindow,
            data: {
              __ramulusGenuiRpc: true,
              nonce,
              callId,
              method,
              payload: { path: `genui-asset:${assetKey}`, title: "Archived Replay" },
            },
          }),
        );
      rpc("loadMedia", "archived-media");
      rpc("downloadMedia", "save-archived-media");
      await waitFor(() => expect(savedName).toBe("Archived Replay.mp4"));
      expect(archivedDownload).toHaveBeenCalledWith(
        "gen_media_hud",
        assetKey,
        "Archived Replay.mp4",
        expect.objectContaining({ agentId: "a-1" }),
      );
      expect(streamSpy).toHaveBeenCalledTimes(2);
    } finally {
      view.dispose();
    }
  });

  it("blocks prototype-polluting keys in GenUI surface state and escapes inline script JSON safely", () => {
    resetGenuiSurfaceStateStoreForTests();
    const evilPatch = JSON.parse('{"set":{"__proto__":"polluted","constructor":"bad","prototype":"bad","tab":"ok"}}');
    const state = patchGenuiSurfaceState("safe-surface", evilPatch);
    expect(state).toEqual({ tab: "ok" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(patchGenuiSurfaceState("__proto__", { set: { x: "1" } })).toEqual({});
    expect(readGenuiSurfaceState("__proto__")).toEqual({});

    const exported = buildStandaloneGenuiExportHtml(
      {
        title: "Escape Test",
        libs: [],
        html: "<div>ok</div>",
      },
      readRamulusVisualSnapshot(),
      undefined,
      {
        labels: { close: "</script><!--\u2028\u2029" },
      },
    );
    expect(exported).toContain("\\u003c/script\\u003e\\u003c!--\\u2028\\u2029");

    const reactDoc = buildReactSandboxDoc("export default function App(){ return <div/>; }", {
      nonce: "</script><script>alert(1)</script>",
      dark: false,
      errorTemplate: "</script>__MESSAGE__",
    });
    expect(reactDoc).not.toContain('"</script><script>alert(1)</script>"');
    expect(reactDoc).toContain("\\u003c/script\\u003e");
  });
});
