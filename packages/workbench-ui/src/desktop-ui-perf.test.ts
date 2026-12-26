// Performance & motion craft regression guards for desktop/workbench UI:
// locks in GPU-composited animations, non-inheriting layout track properties,
// layout-preserving keep-alive tab hiding, hidden-window/panel animation pausing,
// complete keyframe availability across lazy CSS chunks, and zero-rerender sidebar hover pausing.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Agent } from "@ramulus/core";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStableAgentSelector } from "./model/agent-projection.ts";
import { FormTierContext, useFormTier } from "./shell/context.ts";
import { setInputModalityForTest, useInputModality } from "./shell/environment.ts";
import { fuzzyScore, fuzzyScoreLower } from "./workbench/model/mentions.ts";
import { useNow } from "./workbench/use-now.ts";
import {
  RECENT_SORT_HOVER_RELEASE_MS,
  RECENT_SORT_REFRESH_MS,
  useSettledRecentTimestamps,
} from "./workbench/use-settled-recent.ts";

const SRC = resolve(import.meta.dirname);
const read = (rel: string) => readFileSync(resolve(SRC, rel), "utf8");

describe("workbench UI performance invariants", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drives CompanionAvatar on GPU-composited whole-SVG surfaces without infinite inner-SVG repaints", () => {
    const css = read("companion/companion-avatar.css");
    const shell = read("styles/shell.css");
    expect(css).toMatch(/\.companion-avatar\s*\{[\s\S]*?contain:\s*layout\s+style;/);
    expect(css).toMatch(/\.companion-avatar\.is-svg\s+\.companion-svg\s*\*\s*\{[\s\S]*?animation:\s*none;/);
    expect(css).toMatch(
      /\.companion-avatar\.is-puppet\[data-motion="hero"\]\[data-state="idle"\]:not\(\[data-temperament="still"\]\)\s+\.companion-puppet-rig\s*\{[\s\S]*?will-change:\s*transform;/,
    );
    expect(css).toMatch(
      /\.companion-avatar\.is-svg\[data-motion="calm"\]\[data-state="running"\]\s+\.companion-svg\s*\{[\s\S]*?will-change:\s*transform;/,
    );
    expect(css).not.toContain("@keyframes companion-blink");
    expect(css).not.toContain("@keyframes companion-tail-wag");
    expect(css).not.toContain("@keyframes companion-ear-wiggle");
    expect(shell).not.toMatch(/\.wb-mode-switch\s+button\s+\.companion-avatar\s*\{[^}]*filter:\s*saturate/);
    expect(shell).not.toMatch(/\.tb-mode-btn\s+\.companion-avatar\s*\{[^}]*filter:\s*saturate/);
  });

  it("limits Settings entrances to initial insertion and keeps the closing animations", () => {
    const css = read("styles/settings.css");
    for (const selector of [".set-veil", ".set-sheet", ".set-sheet-backdrop"]) {
      const opening = css.indexOf(`\n${selector} {`);
      expect(opening).toBeGreaterThanOrEqual(0);
      const block = css.slice(opening).split("\n}")[0];
      expect(block).toContain("@starting-style");
      expect(block).not.toContain("animation:");
      expect(css).toContain(`${selector}[data-state="closing"] {\n  animation:`);
    }
    expect(css).toContain(":is(.set-veil, .set-sheet, .set-sheet-backdrop) {\n  transition: none;");
  });

  it("routes every Computer and Graph glass blur through shared pauseable tokens", () => {
    const computer = read("computer/computer.css");
    const graph = read("workbench/graph-view.css");
    const browser = read("workbench/browser/browser.css");
    expect(computer).not.toMatch(/(?:-webkit-)?backdrop-filter:\s*blur\(/);
    expect(graph).not.toMatch(/(?:-webkit-)?backdrop-filter:\s*blur\(/);
    expect(computer).toContain("var(--glass-live-blur)");
    expect(graph).toContain("var(--glass-whisper-blur)");
    const closedDrawer = /\.wbb-copilot-drawer\s*\{([\s\S]*?)\n\}/.exec(browser)?.[1] ?? "";
    const openDrawer = /\.wbb-copilot-drawer\[data-open="true"\]\s*\{([\s\S]*?)\n\}/.exec(browser)?.[1] ?? "";
    expect(closedDrawer).not.toContain("will-change");
    expect(openDrawer).toContain("will-change: transform, opacity");
  });

  it("keeps status badges, guide pulse, and clock hand GPU-friendly without idle infinite loops or inner SVG animation", () => {
    const controls = read("styles/controls.css");
    const shell = read("styles/shell.css");
    expect(controls).toMatch(/\.st\[data-s="running"\]\s*\{[\s\S]*?contain:\s*strict;/);
    expect(controls).toMatch(/\.st\[data-s="running"\]\s*\{[^}]*animation:\s*st-orbit [^;]*linear 4;/);
    expect(controls).toMatch(
      /\.st\[data-s="running"\] > \.arc-tail\s*\{[^}]*animation:\s*st-pursuit [^;]*4 alternate;/,
    );
    expect(controls).toMatch(/\.st > \.arc-tail\s*\{[^}]*transform: rotate\(-96deg\);/);
    expect(controls).not.toMatch(/\.st\[data-s="running"\] [^{}]*\.arc\s*\{[^}]*animation:\s*st-/);
    expect(controls).not.toContain("@keyframes st-arc-dash");
    expect(controls).not.toContain("@keyframes st-arc-lead");
    expect(controls).not.toContain("@keyframes st-arc-trail");
    expect(controls).not.toContain("@keyframes st-hand-tick");
    expect(controls).toMatch(/\.st\[data-s="waiting"\]::after\s*\{[^}]*animation:\s*st-wait-pulse[^;]*\b3;/);
    expect(controls).not.toMatch(/\.st\[data-s="waiting"\]::after\s*\{[^}]*will-change:/);
    expect(controls).toMatch(/\.st\[data-s="pending"\]\s+\.hand\s*\{\s*transform-origin:\s*5px\s+5px;\s*\}/);
    expect(shell).toMatch(
      /\.rail-guide\s+\.guide-dot::after\s*\{[\s\S]*?animation:\s*guide-pulse[^;]*\b3;[\s\S]*?will-change:\s*transform,\s*opacity;/,
    );
  });

  it("settles live decorations while preserving the active status and indeterminate progress", () => {
    const css = [
      "styles/thread.css",
      "styles/shell.css",
      "styles/sidebar.css",
      "workbench/goal-dock.css",
      "workbench/orchestration-cards.css",
      "workbench/sessions-panel.css",
    ]
      .map(read)
      .join("\n");
    expect(css).not.toMatch(
      /animation:\s*(?:ti-|spine-pulse|running-dot|jump-arrow|stopb-ring|queue-dot|rm-entity|tdot-|sb-sess-|sess-dot-|goal-sweep|orch-(?:seg-)?pulse)[^;]*\binfinite\b/,
    );
    expect(css).toMatch(/animation:\s*continue-track-sweep [^;]*infinite;/);
    expect(css).toMatch(/\.tool-ico\[data-running="true"\]::after\s*\{[^}]*background: var\(--status-running\)/);
  });

  it("moves only outer layers of live thread icons and keeps keyframes compositor-friendly", () => {
    const thread = read("styles/thread.css");
    const workbench = read("styles/workbench.css");
    const base = read("styles/base.css");
    const sidebar = read("styles/sidebar.css");
    const settingsPages = read("styles/settings-pages.css");
    const keyframeBlock = (css: string, name: string) => {
      const m = css.match(new RegExp(`@keyframes\\s+${name}\\s*\\{[\\s\\S]*?\\n\\}`));
      expect(m?.[0], `expected @keyframes ${name}`).toBeTruthy();
      return m?.[0] ?? "";
    };
    expect(thread).toMatch(/\.ti\.is-live\s+svg\s*\*\s*\{[\s\S]*?animation:\s*none;/);
    expect(thread).toMatch(/\.ti-work\.is-live > \.ti-chrono-rotor\s*\{[^}]*animation:\s*ti-spin [^;]*linear 2;/);
    expect(thread).not.toMatch(/\.ti-work\.is-live\s*[,{}]/);
    for (const layer of ["ti-prompt", "ti-cursor", "ti-scan-1", "ti-quill-1", "ti-nib", "ti-orbit", "ti-spark"]) {
      expect(thread).toContain(`.is-live > .${layer}`);
    }
    for (const sel of [
      ".ti-think.is-live",
      ".ti-execute.is-live",
      ".ti-read.is-live",
      ".ti-search.is-live",
      ".ti-edit.is-live",
      ".ti-fetch.is-live",
      ".ti-agent.is-live",
      ".ti-cluster.is-live",
      ".ti-reply.is-live",
      ".ti-work.is-live",
      ".ti-sending.is-live",
    ]) {
      expect(thread).toContain(sel);
    }
    expect(thread).not.toMatch(/\.ti-[a-z-]+\.is-live\s+\.ti-/);
    expect(thread).not.toContain("data-window-hidden");
    expect(thread).toContain(':root[data-page-hidden="true"] .ti.is-live');
    expect(thread).toContain(':root[data-window-inactive="true"] .ti.is-live');
    expect(sidebar).not.toContain("@keyframes sb-run-glow");
    expect(keyframeBlock(sidebar, "sb-sess-breathe")).not.toContain("background");
    expect(sidebar).toMatch(/animation: sb-sess-sonar [^;]* 2;/);
    expect(sidebar).not.toMatch(
      /\.sb-sess-mark\[data-tone="acting"\] \.sb-sess-dot::after\s*\{\s*animation-iteration-count: infinite;/,
    );
    expect(keyframeBlock(sidebar, "sb-fork-source-pulse")).not.toContain("background");
    expect(keyframeBlock(settingsPages, "voice-hero-pulse")).not.toContain("box-shadow");
    expect(read("workbench/graph-view.css")).not.toContain("stroke-dashoffset");
    const signal = keyframeBlock(read("onboarding/onboarding.css"), "ob-signal");
    expect(signal).not.toContain("stroke-dashoffset");
    expect(signal).toContain("translate3d(");
    expect(keyframeBlock(thread, "spine-pulse")).not.toContain("background-position");
    expect(keyframeBlock(thread, "spine-pulse")).toContain("translate3d(");
    expect(keyframeBlock(thread, "effort-bar-pulse")).not.toContain("filter:");
    expect(keyframeBlock(thread, "queue-dot-pulse")).not.toContain("box-shadow");
    expect(keyframeBlock(thread, "continue-emblem-pulse")).not.toContain("box-shadow");
    expect(base).toMatch(/\.shine\s*\{[^}]*contain:\s*style\s+paint;/);
    expect(base).toMatch(
      /\.shine > \[data-label\]\s*\{[^}]*transform: translateX\(-100%\);[^}]*animation: shimmer [^;]*linear 2;/,
    );
    expect(base).toMatch(/\.shine > \[data-label\]::before\s*\{[^}]*animation: shimmer [^;]*linear 2 reverse;/);
    expect(thread).toMatch(/\.jump-dock\[data-visible="true"\] \.jump\.is-live \.i\s*\{[^}]*jump-arrow-bob [^;]* 2;/);
    expect(thread).toMatch(
      /\.jump\.is-att \.jump-pulse,\s*\.jump-dock\[data-visible="true"\] \.jump\.is-live \.jump-pulse\s*\{[^}]*running-dot-pulse [^;]* 2;/,
    );
    expect(thread).toContain('.conv[data-executing="false"] .ti.is-live > .ti-layer');
    expect(workbench).toMatch(/\.approval-wait-dot\s*\{[^}]*approval-wait-pulse [^;]* 2;/);
    const goal = read("workbench/goal-dock.css");
    expect(goal).toContain('.conv[data-executing="true"] .goal-dock[data-state="active"]::after');
    expect(keyframeBlock(goal, "goal-sweep")).toContain("translate3d(");
    expect(keyframeBlock(workbench, "thread-skel-wave")).toContain("translate3d(");
    expect(keyframeBlock(workbench, "thread-skel-wave")).not.toContain("background-position");
    expect(keyframeBlock(workbench, "voice-dot-pulse")).not.toContain("box-shadow");
    expect(keyframeBlock(base, "shimmer")).toContain("translate3d(");
    expect(keyframeBlock(base, "shimmer")).not.toContain("background-position");
    expect(keyframeBlock(read("computer/computer.css"), "comp-breath")).not.toContain("box-shadow");
    const preview = keyframeBlock(read("destinations/library/effective-preview.css"), "lp-enter");
    expect(preview).toContain("transform:");
    expect(preview).not.toMatch(/box-shadow|filter:|background/);
    expect(keyframeBlock(read("destinations/library.css"), "lib-mkt-shimmer")).toContain("translate3d(");
    expect(keyframeBlock(read("destinations/library.css"), "lib-mkt-shimmer")).not.toContain("background-position");
    expect(keyframeBlock(read("styles/connectors.css"), "conn-pulse")).not.toContain("box-shadow");
    expect(keyframeBlock(read("workbench/graph-view.css"), "graph-shimmer")).toContain("translate3d(");
    expect(keyframeBlock(read("workbench/graph-view.css"), "graph-shimmer")).not.toContain("background-position");
    expect(keyframeBlock(read("styles/settings.css"), "kb-pulse")).not.toContain("background");
    const companionListCss = read("companion/companion-shell.css");
    expect(companionListCss).not.toContain("companion-work-orbit");
    const companionAvatarCss = read("companion/companion-avatar.css");
    for (const pose of ["companion-think-sway", "companion-work-groove"]) {
      expect(companionListCss).toContain(pose);
      expect(keyframeBlock(companionAvatarCss, pose)).toContain("transform:");
    }
    const companionStreamCss = read("companion/companion-stream.css");
    const loading = read("styles/loading-dots.css");
    const dots = keyframeBlock(loading, "loading-dot-wave");
    expect(dots).toContain("translateY(");
    expect(loading).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^}]*animation: loading-dot-wave/);
    expect(loading).toContain("animation-delay: var(--motion-feedback)");
    expect(loading).toContain("animation-delay: calc(2 * var(--motion-feedback))");
    expect(dots).not.toMatch(/background|box-shadow|filter|margin|height|width/);
    expect(companionStreamCss).not.toMatch(
      /\.companion-stream-wrap\.has-backdrop\s+\.companion-msg-bubble\s*\{[^}]*backdrop-filter/,
    );
    expect(companionStreamCss).not.toMatch(
      /\.companion-stream-wrap\.has-backdrop\s+\.companion-date-marker\s*\{[^}]*backdrop-filter/,
    );
    expect(thread).toContain('.effort-panel .effort-meter[data-level="5"] i[data-on="true"]');
    expect(thread).not.toMatch(/^\s*\.effort-meter\[data-level="5"\]\s+i\[data-on="true"\]\s*\{/m);
  });

  it("defines every referenced @keyframes in its own stylesheet or eager base CSS", () => {
    const collectCss = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectCss(full));
        else if (entry.name.endsWith(".css")) out.push(full);
      }
      return out;
    };
    const indexCss = read("styles/index.css");
    const eagerFiles = [...indexCss.matchAll(/@import\s+"([^"]+)";/g)].map((m) => resolve(SRC, "styles", m[1]!));
    const eagerKeyframes = new Set<string>();
    for (const file of eagerFiles) {
      const content = readFileSync(file, "utf8");
      for (const m of content.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)/g)) eagerKeyframes.add(m[1]!);
    }
    const keywords = new Set([
      "normal",
      "reverse",
      "alternate",
      "alternate-reverse",
      "none",
      "forwards",
      "backwards",
      "both",
      "running",
      "paused",
      "infinite",
      "linear",
      "ease",
      "ease-in",
      "ease-out",
      "ease-in-out",
      "step-start",
      "step-end",
      "inherit",
      "initial",
      "unset",
    ]);
    const companionStylesTs = read("companion/companion-dest-styles.ts");
    const companionCoBundledFiles = [...companionStylesTs.matchAll(/import\s+"([^"]+\.css)";/g)].map((m) =>
      resolve(SRC, "companion", m[1]!),
    );
    const companionCoBundledSet = new Set(companionCoBundledFiles);
    const companionCoBundledKeyframes = new Set<string>();
    for (const file of companionCoBundledFiles) {
      const content = readFileSync(file, "utf8");
      for (const m of content.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)/g)) companionCoBundledKeyframes.add(m[1]!);
    }
    const missing: string[] = [];
    const defs = new Map<string, string[]>();
    for (const file of collectCss(SRC)) {
      const content = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const localKeyframes = new Set(eagerKeyframes);
      if (companionCoBundledSet.has(file)) {
        for (const kf of companionCoBundledKeyframes) localKeyframes.add(kf);
      }
      for (const m of content.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)/g)) {
        const kf = m[1]!;
        localKeyframes.add(kf);
        const list = defs.get(kf) ?? [];
        list.push(file.slice(SRC.length + 1));
        defs.set(kf, list);
      }
      for (const m of content.matchAll(/animation(?:-name)?\s*:\s*([^;}{]+)/g)) {
        const val = m[1]!.replace(/!important/g, "").trim();
        for (const part of val.split(",")) {
          const name = part
            .trim()
            .split(/\s+/)
            .find(
              (tok) =>
                /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(tok) &&
                !keywords.has(tok) &&
                !tok.startsWith("var(") &&
                !tok.startsWith("cubic-bezier") &&
                !tok.startsWith("steps"),
            );
          if (name && !localKeyframes.has(name)) {
            missing.push(`${file.slice(SRC.length + 1)} -> ${name}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
    const duplicates = [...defs.entries()].filter(([, files]) => files.length > 1);
    expect(duplicates).toEqual([]);
  });

  it("bans paint- or layout-triggering properties in all infinite CSS keyframes across the Workbench", () => {
    const collectCss = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectCss(full));
        else if (entry.name.endsWith(".css")) out.push(full);
      }
      return out;
    };
    const infiniteNames = new Set<string>();
    const allKeyframes = new Map<string, { file: string; body: string }>();
    for (const file of collectCss(SRC)) {
      const content = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of content.matchAll(/animation(?:-name)?\s*:\s*([^;}{]+)/g)) {
        if (/\binfinite\b/.test(m[1]!)) {
          for (const tok of m[1]!.split(/[\s,]+/)) {
            if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(tok)) infiniteNames.add(tok);
          }
        }
      }
      for (const m of content.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)\s*\{([\s\S]*?)\n\}/g)) {
        allKeyframes.set(m[1]!, { file: file.slice(SRC.length + 1), body: m[2]! });
      }
    }
    const violations: string[] = [];
    for (const [name, { file, body }] of allKeyframes) {
      if (!infiniteNames.has(name)) continue;
      if (/\bbox-shadow\s*:/.test(body)) violations.push(`${file}::${name} (box-shadow)`);
      if (/\bbackground(?:-position|-color)?\s*:/.test(body)) violations.push(`${file}::${name} (background)`);
      if (/\bstroke-dashoffset\s*:/.test(body)) violations.push(`${file}::${name} (stroke-dashoffset)`);
      if (/\bfilter\s*:/.test(body)) violations.push(`${file}::${name} (filter)`);
      if (/\b(?:width|height|top|left|right|bottom|margin|padding)\s*:/.test(body)) {
        violations.push(`${file}::${name} (layout)`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("declares non-inheriting @property rules for .app sidebar track variables and gates tab-strip mask", () => {
    const shell = read("styles/shell.css");
    const computer = read("computer/computer.css");
    for (const prop of ["--sbw", "--rbw", "--sbw-v", "--rbw-v"]) {
      expect(shell).toMatch(new RegExp(`@property\\s+${prop}\\s*\\{[\\s\\S]*?inherits:\\s*false;`));
    }
    expect(computer).not.toContain("var(--rbw,");
    expect(shell).toContain(".tabs .strip:is([data-ovs], [data-ove])");
    expect(shell).toMatch(
      /\.pane-body\s*>\s*\[data-tab-panel\]\[data-inactive="true"\]\s*\{[\s\S]*?content-visibility:\s*hidden;/,
    );
    expect(shell).toMatch(
      /\.stage\s*>\s*\[data-stage-scope\]\[data-stage-active="false"\]:not\(\[data-mode-layer\]\)\s*\{[\s\S]*?content-visibility:\s*hidden;/,
    );
    const conv = read("workbench/Conversation.tsx");
    expect(conv).toMatch(/const knownFiles = useMemo\(/);
    expect(conv).toMatch(/const onRetryOutbox = useCallback\(/);
  });

  it("avoids global body optimizeLegibility and blanket p/li text-wrap: pretty", () => {
    const base = read("styles/base.css");
    expect(base).toMatch(/body\s*\{[\s\S]*?text-rendering:\s*auto;/);
    expect(base).not.toMatch(/^p,\s*\nli\s*\{\s*\n\s*text-wrap:\s*pretty;/m);
  });

  it("keeps heavy deferred feature CSS out of eager styles/index.css", () => {
    const indexCss = read("styles/index.css");
    for (const deferred of [
      "./settings.css",
      "./settings-pages.css",
      "./plans.css",
      "./host-connections.css",
      "../onboarding/onboarding.css",
      "../destinations/history/history.css",
      "../destinations/knowledge/knowledge.css",
      "../workbench/preview/preview.css",
      "../workbench/changes.css",
      "../workbench/browser.css",
      "../computer/computer.css",
      "../companion/companion-avatar.css",
      "../companion/companion-shell.css",
      "../companion/companion-stream.css",
      "../companion/companion-panel.css",
      "../companion/companion-workspace.css",
      "../settings/agents/agent-store.css",
    ]) {
      expect(indexCss).not.toContain(deferred);
    }
    // The lazy cheatsheet must be styled on first open, even before the user visits Settings.
    expect(read("shell/ShortcutCheatsheet.tsx")).toContain('import "../styles/settings.css"');
    // CompanionAvatar colocates companion-avatar.css so cold boots without an active Companion never parse 45 KB of puppet CSS.
    expect(read("companion/CompanionAvatar.tsx")).toContain('import "./companion-avatar.css"');
  });

  it("stabilizes useSyncExternalStore i18n subscribe and pauses animations in hidden keep-alive surfaces and windows", () => {
    const i18n = read("i18n.tsx");
    expect(i18n).toMatch(/const subscribe = useCallback\(/);
    const shell = read("styles/shell.css");
    expect(shell).toMatch(/animation-play-state:\s*paused\s*!important;[\s\S]*?will-change:\s*auto\s*!important;/);
    // Skipping style resolution in the same step as hiding can strand running keyframes in Blink.
    expect(read("styles/base.css")).toMatch(/--defer-content-skip:\s*content-visibility \d+ms allow-discrete/);
    expect(shell).toMatch(
      /\[data-tab-panel\]\[data-inactive="true"\]\s*\{[^}]*transition: var\(--defer-content-skip\)/,
    );
    expect(shell).toContain('[data-motion-hidden="true"] *::after');
    expect(shell).toContain('.sb[data-left-idle="true"] *::after');
    expect(shell).toContain('.sb-collapse[data-open="false"] *::after');
    expect(shell).toContain('.collapsible[data-open="false"] *::after');
    expect(shell).toContain('.app[data-onboarding="on"] *::after');
    expect(shell).toContain('.app[data-settings="on"] > :not(.set-veil) *::after');
    expect(shell).toContain(".mob-bnav-wrap.is-hidden *::after");
    expect(shell).toContain(':root[data-page-hidden="true"] *::after');
    expect(shell).toContain(':root[data-window-inactive="true"] *::after');
    expect(read("styles/thread.css")).toMatch(/\.turn-group\s*\{[\s\S]*?contain:\s*layout\s+style;/);
    expect(read("styles/thread.css")).toMatch(/\.tool-wrap\s*\{[\s\S]*?contain:\s*layout\s+style;/);
    const sidebar = read("styles/sidebar.css");
    expect(sidebar).toMatch(/\.row\s*>\s*\.row-pill\s*\{[^}]*contain:\s*layout\s+style;/);
    expect(sidebar).not.toMatch(/(?:\.sb-agent-node|\.row)\s*\{[^}]*contain:[^;]*\blayout\b/);
    const companionStreamCss = read("companion/companion-stream.css");
    expect(companionStreamCss).toMatch(/\.companion-msg\s*\{[\s\S]*?contain:\s*layout\s+style;/);
    expect(companionStreamCss).not.toContain("backdrop-filter: blur(");
    expect(read("companion/CompanionStream.tsx")).toContain("useNow(");
    expect(read("companion/CompanionStream.tsx")).not.toContain("setInterval(");
    expect(read("companion/CompanionTurnDetailView.tsx")).toContain("useNow(");
    expect(read("companion/CompanionTurnDetailView.tsx")).not.toContain("setInterval(");
    const stream = read("workbench/use-smooth-stream.ts");
    expect(stream).toContain("const revealing = streaming || shownLen < text.length;");
    expect(stream).toContain("useStreamHidden(revealing)");
    expect(stream).toContain("usePrefersReducedMotion(revealing)");
    expect(read("workbench/use-now.ts")).toContain("readPageHidden() || readWindowInactive()");
    const onboarding = read("onboarding/onboarding.css");
    for (const kf of ["ob-card-float", "ob-bob", "ob-drift", "ob-twinkle", "ob-sway", "ob-rpv-pop"]) {
      expect(onboarding).toContain(`@keyframes ${kf}`);
    }
  });

  it("shows Agent rows immediately and hides all outgoing sidebar controls on mode changes", () => {
    // Nested auto visibility leaves empty rails until the next intersection update.
    expect(read("styles/sidebar.css")).not.toMatch(/\.row-pill\s*\{[^}]*content-visibility:\s*auto/);
    // Descendants can override visibility during the deferred content-visibility transition.
    expect(read("styles/shell.css")).toMatch(/\.sbb\[data-sb-active="false"\][^{}]*\{[^}]*opacity:\s*0;/);
  });

  it("pauses and resumes settled recent timestamps imperatively without re-rendering", () => {
    vi.useFakeTimers();
    const a1 = { id: "a1", updatedAt: 1000 } as Agent;
    const a2 = { id: "a2", updatedAt: 2000 } as Agent;
    let renders = 0;

    const { result, rerender } = renderHook(
      ({ agents }: { agents: Agent[] }) => {
        renders += 1;
        return useSettledRecentTimestamps(agents, true);
      },
      { initialProps: { agents: [a1, a2] } },
    );

    const rendersBeforeHover = renders;
    act(() => {
      result.current.setPaused(true);
    });
    expect(renders).toBe(rendersBeforeHover);

    rerender({ agents: [{ ...a1, updatedAt: 5000 }, a2] });
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS + 1000);
    });
    // Still paused by imperative hover flag
    expect(result.current.timestamps?.get("a1")).toBe(1000);

    act(() => {
      result.current.setPaused(false);
    });
    expect(result.current.timestamps?.get("a1")).toBe(1000);

    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS + 10);
    });
    expect(result.current.timestamps?.get("a1")).toBe(5000);
  });

  it("keeps Sidebar Agent projections stable across usage-only updates", () => {
    const select = createStableAgentSelector();
    const base = {
      id: "a1",
      title: "Agent",
      updatedAt: 1,
      usage: undefined,
      lastContextUsage: undefined,
    } as Agent;
    const first = select({ agents: [base] });

    const usageOnly = {
      ...base,
      usage: { inputTokens: 100, outputTokens: 20, contextWindow: 1_000, updatedAt: 2 },
      lastContextUsage: {
        inputTokens: 100,
        outputTokens: 20,
        contextWindow: 1_000,
        contextTokens: 120,
        updatedAt: 2,
        breakdownAvailable: true,
      },
    } as Agent;
    expect(select({ agents: [usageOnly] })).toBe(first);

    const metadataChanged = { ...usageOnly, title: "Renamed" } as Agent;
    expect(select({ agents: [metadataChanged] })).not.toBe(first);

    const stateChanged = { ...metadataChanged, state: "running" } as Agent;
    expect(select({ agents: [stateChanged] })).not.toBe(first);

    const reordered = { ...stateChanged, id: "a2" } as Agent;
    expect(select({ agents: [reordered, base] })).not.toBe(first);
  });

  it("does not re-render useFormTier consumers on window resize when FormTierContext provides the tier", () => {
    let renders = 0;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(FormTierContext.Provider, { value: "wide" }, children);

    const { result } = renderHook(
      () => {
        renders += 1;
        return useFormTier();
      },
      { wrapper },
    );
    expect(result.current).toBe("wide");
    const initialRenders = renders;

    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
    });
    expect(renders).toBe(initialRenders);
  });

  it("does not emit React modality updates when desktop input alternates between mouse and keyboard", () => {
    setInputModalityForTest({
      primaryPointer: "fine",
      canHover: true,
      lastInput: "mouse",
      keyboardMode: "hardware",
    });

    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useInputModality();
    });
    const baseline = renders;
    expect(result.current.primaryPointer).toBe("fine");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      window.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    });
    expect(renders).toBe(baseline);
  });

  it("keeps the streaming Markdown shell opt-in and isolates voice phase and scroll updates", () => {
    const md = read("markdown.tsx");
    expect(md).toContain("function StreamingMarkdownShell");
    expect(md).toContain("function MarkdownBody");
    expect(md).toMatch(/if\s*\(everStreamedRef\.current\)\s*return <StreamingMarkdownShell/);

    const thread = read("workbench/Thread.tsx");
    expect(thread).toContain("function LiveToolRow");
    expect(thread).toContain("function LiveThink");
    expect(thread).toContain("function LiveProseEntry");
    expect(thread).toContain("useEntrySpeechPhase(");
    expect(thread).toContain("getScrollElement: () => (tabHidden ? null");

    const host = read("host.tsx");
    expect(host).toContain("frozenRef");

    const terminal = read("workbench/TerminalView.tsx");
    expect(terminal).toContain("useTabHidden()");
    expect(terminal).toContain("createTerminalFrameScheduler");
    expect(terminal).toContain("frameScheduler.schedule({ resize: true });");
    expect(terminal).not.toContain("webglRef.current?.clearTextureAtlas()");
    expect(terminal).toContain("const needsFullRefresh = wasHidden || atlasDirtyRef.current;");

    const scroll = read("workbench/use-thread-scroll.ts");
    expect(scroll).toContain("scheduleScrollBookmark");
    expect(scroll).not.toMatch(/el\.scrollTop\s*=\s*clamped;\s*\n\s*const actualTop\s*=\s*el\.scrollTop/);

    // Ensure hot-path shell/stage/pane/markdown/root ancestors never register Blink :has() observers
    // or full-viewport mix-blend-mode readbacks, and streaming prose avoids quadratic text-wrap: pretty layout storms.
    const shellCss = read("styles/shell.css");
    expect(shellCss).not.toContain(":root:has(.app.resizing)");
    expect(shellCss).toContain(":root.is-shell-resizing");
    const resizeRule = /:root\.is-shell-resizing,\s*\.app\.resizing\s*\{[\s\S]*?\n\}/.exec(shellCss)?.[0] ?? "";
    expect(resizeRule).toContain("--glass-blur: none;");
    expect(resizeRule).not.toContain("--chrome-glass: 0");
    expect(shellCss).not.toContain(".stage:has(");
    expect(shellCss).not.toContain("mix-blend-mode: plus-lighter");
    const emptyCss = read("styles/empty-state.css");
    expect(emptyCss).not.toContain(".pane-body:has(");
    expect(emptyCss).not.toContain(".scroll:has(");
    const threadCss = read("styles/thread.css");
    expect(threadCss).not.toContain(".md-block:has(");
    expect(threadCss).not.toContain(".m.prose:has(");
    expect(threadCss).toMatch(/\.prose-a\s*\{[\s\S]*?text-wrap:\s*wrap;/);
    expect(threadCss).toContain(".prose-a > .md-block:not(.md-tail)");
    const computerCss = read("computer/computer.css");
    expect(computerCss).not.toMatch(/\.app[^,{]*:has\(/);
    const mobileCss = read("styles/mobile.css");
    expect(mobileCss).not.toMatch(/\.app[^,{]*:has\(/);
    const richCss = read("styles/rich.css");
    expect(richCss).not.toContain("body:has(> .img-lightbox");
    expect(richCss).not.toContain(".companion-msg-bubble:has(.genui-shell)");
    expect(richCss).not.toContain(":has(.draft-materials)");
    expect(richCss).not.toContain("backdrop-filter: blur(");
    const onboardingCss = read("onboarding/onboarding.css");
    expect(onboardingCss).toContain("backdrop-filter: var(--glass-blur);");
    expect(onboardingCss).toContain("@media (prefers-reduced-transparency: reduce)");
    expect(read("companion/companion-stream.css")).not.toContain(".companion-msg-row.is-companion:has(.genui-shell)");
    expect(threadCss).not.toContain(":has(.blocked-note)");
    expect(mobileCss).not.toContain(":has(.blocked-note)");
    expect(read("styles/touch.css")).not.toContain(":has(.blocked-note)");

    // Pass 2 structural regressions:
    // 1. CompanionAvatar keeps running work dots in an HTML overlay (zero inner-SVG running animations).
    const companionAvatarSrc = read("companion/CompanionAvatar.tsx");
    expect(companionAvatarSrc).toContain('className="companion-work-dots"');
    expect(companionAvatarSrc).not.toContain('<circle className="companion-work-dot');

    // 2. CompanionStream debounces scroll-anchor persistence, freezes virtual rows across KeepAliveStage hides,
    //    and isolates rows in memo(CompanionMessageRow) with stable Markdown callbacks.
    const companionStreamSrc = read("companion/CompanionStream.tsx");
    expect(companionStreamSrc).toContain("const CompanionMessageRow = memo(");
    expect(companionStreamSrc).toContain("lastValidItemsRef");
    expect(companionStreamSrc).toContain("flushPendingScrollAnchor");
    expect(companionStreamSrc).toContain("getAllConversationArtifacts");
    expect(companionStreamSrc).not.toContain("const allConversationArtifacts = useMemo(");
    expect(companionStreamSrc).toContain("patchTailMessage");
    expect(companionStreamSrc).toContain("appendTailMessage");
    expect(companionStreamSrc).toContain("linkedDelegationsCacheRef");
    expect(companionStreamSrc).not.toContain("onLink={(href) => handleMarkdownLink(");
    const companionTalkSrc = read("companion/CompanionTalkView.tsx");
    expect(companionTalkSrc).toContain("const visibleMessages = stream.messages;");
    expect(companionTalkSrc).toContain("findCompanionMessageMatches(visibleMessages, searchQuery)");
    expect(read("companion/companion-stream.css")).toMatch(/\.companion-vrow\s*\{[\s\S]*?contain:\s*layout\s+style;/);

    // 3. CompanionPanel does not subscribe to full Companion message stream deltas.
    const companionPanelSrc = read("companion/CompanionPanel.tsx");
    expect(companionPanelSrc).toContain("useCompanionPendingQuestions(");
    expect(companionPanelSrc).not.toContain("useCompanionStream(");

    // 4. Shell keeps primary mode ("workbench" / "companion") sidebars warm via content-visibility: hidden.
    const shellSrc = read("shell/Shell.tsx");
    expect(shellSrc).toContain("PRIMARY_KEEP_ALIVE_DESTS");
    expect(shellCss).toContain('.sbb[data-sb-active="false"]');
    expect(shellCss).toContain('.rbody[data-rb-active="false"]');

    // 5. Lazy feature CSS (GraphView, Library orchestration, Thread cards, NewAgent tray/studio, CreationDialogs) stays out of eager styles/orchestration.css.
    const orchCss = read("styles/orchestration.css");
    expect(orchCss).not.toContain(".graph-stage {");
    expect(orchCss).not.toContain(".prof-gallery-wrap {");
    expect(orchCss).not.toContain(".ob-routing-card {");
    expect(orchCss).not.toContain(".orch-card {");
    expect(orchCss).not.toContain(".new-composer-tray {");
    expect(orchCss).not.toContain(".dlg.wiz.wiz-open-folder {");
    expect(read("workbench/GraphView.tsx")).toContain('import "./graph-view.css"');
    expect(read("destinations/LibraryViews.tsx")).toContain('import "./library-orchestration.css"');
    expect(read("workbench/OrchestrationCards.tsx")).toContain('import "./orchestration-cards.css"');
    expect(read("workbench/NewAgent.tsx")).toContain('import "./new-agent-orchestration.css"');
    expect(read("workbench/CreationDialogs.tsx")).toContain('import "./creation-dialogs.css"');

    // 6. Heavy on-demand modules stay detached from eager startup imports.
    expect(md).toContain('from "./workbench/rich/react-fence-check.ts"');
    expect(read("workbench/rich/VisualizationReference.tsx")).not.toContain('from "./InlineHtmlCard.tsx"');
    expect(read("workbench/actions.tsx")).not.toContain('from "./CreationDialogs.tsx"');
    expect(read("shell/keyboard.ts")).toContain('import("./keyboard-motion.ts")');
    expect(shellSrc).not.toContain('from "./MobileShell.tsx"');
    expect(shellSrc).not.toContain('from "../companion/CompanionAvatar.tsx"');
    expect(shellSrc).not.toContain('from "../companion/use-companion.ts"');
    expect(shellSrc).not.toContain('from "../settings/host/CloudSignInDialog.tsx"');
    expect(read("destinations/companion.tsx")).not.toContain('from "../companion/CompanionAvatar.tsx"');
    expect(read("destinations/companion.tsx")).not.toContain('from "../companion/use-companion.ts"');
    expect(read("workbench/index.tsx")).not.toContain('from "./Right.tsx"');
    expect(read("workbench/Conversation.tsx")).not.toContain('from "./DraftOrchPickers.tsx"');
    expect(shellSrc).not.toContain('from "../ui/LanguagePicker.tsx"');
    expect(read("shell/Stage.tsx")).not.toContain('from "../host/RemoteStartSurface.tsx"');
    expect(read("workbench/model/runtime-sessions.ts")).not.toContain('from "../browser/model.ts"');
    expect(read("styles/inspector.css")).not.toContain(".rb-wb {");
    expect(read("workbench/Right.tsx")).toContain('import "./inspector-body.css"');
    expect(threadCss).not.toContain(".qdock {");
    expect(read("workbench/QuestionDock.tsx")).toContain('import "./question-dock.css"');
  });

  it("pauses shared useNow clock timers when document is hidden and resyncs immediately on visibility", () => {
    vi.useFakeTimers();
    const prevDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => vis,
    });
    try {
      let renders = 0;
      const { result, unmount } = renderHook(() => {
        renders += 1;
        return useNow(true, 1000);
      });
      const initial = result.current;
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(result.current).toBeGreaterThan(initial);

      // Hide window: shared interval stops cleanly and emits zero background re-renders.
      act(() => {
        vis = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const rendersWhileHidden = renders;
      const timeWhenHidden = result.current;
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(renders).toBe(rendersWhileHidden);
      expect(result.current).toBe(timeWhenHidden);

      // Show window: immediately resyncs to latest timestamp and resumes ticking.
      act(() => {
        vis = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(result.current).toBeGreaterThanOrEqual(timeWhenHidden + 10_000);
      unmount();
    } finally {
      if (prevDesc) Object.defineProperty(document, "visibilityState", prevDesc);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("matches pre-lowercased mention fuzzy scoring without per-call string allocations", () => {
    const candidates = [
      "packages/workbench-ui/src/workbench/Thread.tsx",
      "packages/client/src/host-directory.ts",
      "apps/desktop/src/main/index.ts",
    ];
    for (const q of ["thread", "hd", "main/index", "zzz"]) {
      const ql = q.toLowerCase();
      for (const path of candidates) {
        expect(fuzzyScoreLower(path.toLowerCase(), ql)).toBe(fuzzyScore(path, q));
      }
    }
  });
});
