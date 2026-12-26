import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = resolve(import.meta.dirname, "..");
const STYLES_DIR = import.meta.dirname;

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectCssFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".css")) {
      out.push(full);
    }
  }
  return out.sort();
}

interface ParsedRule {
  line: number;
  selector: string;
  enclosing: string[];
}

/** Lightweight comment- and string-aware CSS block scanner for static guard checks. */
function scanCssHoverRules(css: string): { hoverRules: ParsedRule[]; unbalanced: boolean } {
  const hoverRules: ParsedRule[] = [];
  const stack: string[] = [];
  let i = 0;
  let line = 1;
  const n = css.length;

  const skipTrivia = () => {
    while (i < n) {
      if (css[i] === "\n") {
        line++;
        i++;
      } else if (/\s/.test(css[i] ?? "")) {
        i++;
      } else if (css[i] === "/" && css[i + 1] === "*") {
        i += 2;
        while (i < n && !(css[i] === "*" && css[i + 1] === "/")) {
          if (css[i] === "\n") line++;
          i++;
        }
        i += 2;
      } else {
        break;
      }
    }
  };

  while (i < n) {
    skipTrivia();
    if (i >= n) break;
    if (css[i] === "}") {
      stack.pop();
      i++;
      continue;
    }

    const startLine = line;
    let buf = "";
    let inStr: string | null = null;
    while (i < n) {
      const ch = css[i];
      if (inStr) {
        buf += ch;
        if (ch === "\\" && i + 1 < n) {
          buf += css[++i];
        } else if (ch === inStr) {
          inStr = null;
        }
        if (ch === "\n") line++;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        buf += ch;
        i++;
        continue;
      }
      if (ch === "/" && css[i + 1] === "*") {
        i += 2;
        while (i < n && !(css[i] === "*" && css[i + 1] === "/")) {
          if (css[i] === "\n") line++;
          i++;
        }
        i += 2;
        continue;
      }
      if (ch === "{" || ch === ";" || ch === "}") break;
      if (ch === "\n") line++;
      buf += ch;
      i++;
    }

    const header = buf.trim().replace(/\s+/g, " ");
    if (css[i] === "{") {
      if (!header.startsWith("@") && header.includes(":hover")) {
        hoverRules.push({ line: startLine, selector: header, enclosing: [...stack] });
      }
      stack.push(header);
      i++;
    } else if (css[i] === ";") {
      i++;
    }
  }

  return { hoverRules, unbalanced: stack.length !== 0 };
}

describe("Phase 2 touch CSS guard & hover isolation audit", () => {
  const indexCss = readFileSync(resolve(STYLES_DIR, "index.css"), "utf8");
  const controlsCss = readFileSync(resolve(STYLES_DIR, "controls.css"), "utf8");
  const mobileCss = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
  const sidebarCss = readFileSync(resolve(STYLES_DIR, "sidebar.css"), "utf8");
  const touchCss = readFileSync(resolve(STYLES_DIR, "touch.css"), "utf8");
  const threadCss = readFileSync(resolve(STYLES_DIR, "thread.css"), "utf8");
  const workbenchCss = readFileSync(resolve(STYLES_DIR, "workbench.css"), "utf8");

  it("imports ./touch.css as the very last stylesheet in styles/index.css", () => {
    const imports = [...indexCss.matchAll(/@import\s+["']([^"']+)["']\s*;/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(2);
    expect(imports.at(-2)).toBe("./mobile.css");
    expect(imports.at(-1)).toBe("./touch.css");
  });

  it("requires hover and a fine pointer for :hover rules and balanced braces in every Workbench stylesheet", () => {
    const cssFiles = collectCssFiles(SRC_ROOT);
    expect(cssFiles.length).toBeGreaterThan(20);

    const ungated: string[] = [];
    const unbalanced: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file);
      const raw = readFileSync(file, "utf8");
      const result = scanCssHoverRules(raw);
      if (result.unbalanced) unbalanced.push(rel);
      for (const rule of result.hoverRules) {
        const isGated = rule.enclosing.some(
          (block) =>
            block.startsWith("@media") && /\(hover:\s*hover\)/.test(block) && /\(pointer:\s*fine\)/.test(block),
        );
        if (!isGated) {
          ungated.push(`${rel}:${rule.line} -> ${rule.selector}`);
        }
      }
    }

    expect(unbalanced).toEqual([]);
    expect(ungated).toEqual([]);
  });

  it("keeps controls.css and mobile.css free of :hover on .mob-* selectors and gates controls.css hover animations", () => {
    const controlsScan = scanCssHoverRules(controlsCss);
    const mobileScan = scanCssHoverRules(mobileCss);

    expect(controlsScan.hoverRules.length).toBeGreaterThan(10);
    for (const rule of controlsScan.hoverRules) {
      expect(
        rule.enclosing.some((block) => /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/.test(block)),
      ).toBe(true);
      expect(rule.selector).not.toMatch(/\.mob-/);
    }

    expect(mobileScan.hoverRules).toEqual([]);
    expect(mobileCss).toContain(".mob-ibtn:active");
    expect(mobileCss).not.toContain(".mob-ibtn:hover");
  });

  it("removes obsolete dead data-compact CSS rules from thread.css and workbench.css", () => {
    expect(threadCss).not.toContain('.app[data-compact="true"]:not([data-tier="mobile"]) .dock');
    expect(workbenchCss).not.toContain('.app[data-lights="off"][data-compact="true"] .topbar');
  });

  it("leaves the width of bottom sheet content to its enclosing popover", () => {
    // The desktop width belongs on .pop itself. Inner limits survive the switch to .is-sheet.
    const sheets = {
      "styles/thread.css": ["ctx-pop", "ctx-bundle-panel", "att-view", "model-view", "ap-view", "pp-view", "tpk-view"],
      "workbench/context-inspector.css": ["ctxi-pop"],
      "styles/mobile.css": ["mob-scope-sheet-body", "mob-tabs-list"],
      "styles/workbench.css": ["conn-pop-body"],
      "styles/rich.css": ["snippet-panel"],
      "workbench/new-agent-orchestration.css": ["op-view", "builtin-pop"],
      "workbench/browser/browser.css": ["wbb-menu"],
      "destinations/history/history.css": ["hist-syntax-pop"],
      "destinations/plans.css": ["plans-pop-view"],
      "destinations/library-orchestration.css": ["routing-pop"],
    };
    const fixedWidth = /(?:^|;)\s*(?:(?:min|max)-)?(?:width|inline-size)\s*:[^;]*\d+(?:px|rem|vw)/;
    for (const [file, classes] of Object.entries(sheets)) {
      const css = readFileSync(resolve(SRC_ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const name of classes) {
        const rules = new RegExp(`^\\s*(?:\\.pop )?\\.${name}\\s*\\{([^}]*)\\}`, "gm");
        const bodies = Array.from(css.matchAll(rules), (rule) => rule[1]);
        expect.soft(bodies.length, name).toBeGreaterThan(0);
        for (const body of bodies) expect.soft(body, name).not.toMatch(fixedWidth);
      }
    }
  });

  it("vertically centers compact rest composer placeholder, single-line draft paragraph, and controls", () => {
    const start = threadCss.indexOf(
      '.composer[data-compact="auto"]:not([data-expanded], [data-morphing], [data-has-blocked], [data-has-materials]) {',
    );
    expect(start).toBeGreaterThan(-1);
    const block = threadCss.slice(start, start + 1400);
    expect(block).toContain("align-items: center;");
    expect(block).not.toContain("block-size: calc(var(--composer-rest-control) + 8px);");
    expect(block).toContain('& > .composer-editor-wrap .composer-editor[data-empty="true"]::before');
    expect(block).toContain("top: 0;");
    expect(block).toContain("line-height: var(--composer-rest-control);");
    expect(block).toContain("& > .composer-editor-wrap .composer-editor p");
    expect(block).toContain("text-wrap: nowrap;");
    expect(block).toContain("text-overflow: ellipsis;");
  });

  it("defines 4-tier tactile press tokens, coarse-pointer 44px hit targets, and Phase 3/4 touch primitives in touch.css", () => {
    // 4-tier tactile press tokens & long-press anticipation
    expect(touchCss).toContain("--press-scale-icon:");
    expect(touchCss).toContain("--press-scale-pill:");
    expect(touchCss).toContain("--press-scale-card:");
    expect(touchCss).toContain("--press-scale-row:");
    expect(touchCss).toContain("--press-wash:");
    expect(touchCss).toContain("--press-wash-strong:");
    expect(touchCss).toContain('[data-pressing="true"]');

    // Hybrid touch hover-reveal & coarse-pointer 44px enforcement
    expect(touchCss).toContain("@media (hover: none), (pointer: coarse)");
    expect(touchCss).toContain(':root:is([data-hover="none"], [data-pointer="coarse"])');
    expect(touchCss).toContain("@media (pointer: coarse)");
    expect(touchCss).toContain(':root[data-pointer="coarse"]');
    expect(touchCss).toContain(".cbar :is(.ring, .send, .stopb)");
    expect(touchCss).toContain(".msg-acts .ibtn");
    expect(touchCss).toContain(".switch::before");
    // Preserve visual switch knob on .switch::after
    expect(touchCss).not.toContain(".switch::after");
    expect(touchCss).toContain(".ibtn.xs::after");
    expect(touchCss).toContain(".comp-fdock-btn");
    expect(touchCss).toContain(".wbb-tile-dismiss");

    // The coarse pointer override must match the specificity of the shared small icon button.
    expect(threadCss).toMatch(
      /:root\[data-pointer="coarse"\] \.att-view \.m-subhead-back\s*\{\s*min-width: 44px;\s*min-height: 44px;/,
    );

    // Shared Phase 3 & 4 touch primitives
    expect(touchCss).toContain(".rsheet-scrim");
    expect(touchCss).toContain(".rsheet");
    expect(touchCss).toContain(".rsheet-grab");
    expect(touchCss).toContain(".rsheet-pill");
    expect(touchCss).toContain(".dlg.is-mobile-sheet");
    expect(touchCss).toContain(".dlg.is-mobile-sheet.wiz");
    expect(touchCss).toMatch(
      /\.dlg\.is-mobile-sheet \.wiz-done:has\(\.wiz-done-acts\)\s*\{[^}]*padding-bottom:[^;]*var\(--sab-eff\)/,
    );
    expect(touchCss).toContain(".dlg.is-mobile-sheet.confirm");
    expect(touchCss).toContain(':root[data-corner-fit="off"] .dlg.is-mobile-sheet > .dlg-f');
    expect(touchCss).toContain(".swipe-row");
    expect(touchCss).toContain(".swipe-row-track");
    expect(touchCss).toContain(".swipe-row-actions");
    expect(touchCss).toContain(".swipe-row-btn");
    expect(touchCss).toContain(".ptr-wrap");
    expect(touchCss).toContain(".ptr-indicator");
    expect(touchCss).toContain(".ptr-ring");
    expect(touchCss).toContain(".coach-hint");
    expect(touchCss).toContain(".term-kb-bar");
    expect(touchCss).toContain(".term-kb-key");
    expect(touchCss).toContain('.term-kb-key[aria-pressed="true"]');
    expect(touchCss).toContain(".mob-dest-bar");
    expect(touchCss).toContain(".mob-dest-pill");
    expect(touchCss).toContain(".lib-flat-row");
    expect(touchCss).toContain(".lib-expandable-row");
    expect(touchCss).toContain(".app.is-swiping-back");
    expect(touchCss).toContain(".mob-swipe-shadow");

    // Accessibility: reduced motion & reduced transparency
    expect(touchCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(touchCss).toContain("@media (prefers-reduced-transparency: reduce)");
  });

  it("keeps sidebar worktree creator shortcuts borderless, aligned, and 44px-padded on coarse pointers without bloating rows", () => {
    // Base creator shortcut stays transparent at rest, sizes its mark explicitly, and dims only the mark when archived
    expect(sidebarCss).not.toContain("--owner-target: 44px;");
    expect(sidebarCss).not.toMatch(/\.ws-wt-owner-dot\s*>\s*\.amark\s*\{[^}]*transform:\s*scale\(/);
    expect(sidebarCss).toMatch(/\.ws-wt-owner-dot\s*\{[^}]*background:\s*transparent;/);
    expect(sidebarCss).toContain(".ws-wt-owner-dot.is-archived > .amark");
    expect(sidebarCss).not.toMatch(/\.ws-wt-owner-dot\.is-archived\s*\{/);

    // Narrow workspace title containers collapse branch chips before leaving icon-only stubs
    expect(sidebarCss).toContain("container: ws-title / inline-size;");
    expect(sidebarCss).toContain("@container ws-title (width < 180px)");
    expect(sidebarCss).toContain("@container ws-title (width < 250px)");
    expect(sidebarCss).toContain('.sbb[data-tree="rails"] .ws-two:has(.l1 > .tag) .l2:has(.ws-br)');

    // Touch / no-hover keeps natural trailing order ([creator] [count] [...] [>]) and uses 26px visual circles + ::after hit pads
    expect(touchCss).toContain(".sbb[data-tree] .ws-wt-owner-dot,");
    expect(touchCss).toContain(".sbb[data-tree] .ws-wt-owner-dot ~ .row-chev");
    expect(touchCss).toContain(".sbb[data-tree] .ws-wt-owner-dot::after");
    expect(touchCss).toContain(".sbb[data-tree] .row > .row-pill > .hov > .hov-in");
    expect(sidebarCss).toContain(".sbb[data-tree] .ws-wt-owner-dot::after");
  });

  it("keeps MobileInspectorSheet bounded to one dedicated scroll container per tab", () => {
    const mobileCss = readFileSync(resolve(SRC_ROOT, "styles/mobile.css"), "utf8");
    const inspectorBodyCss = readFileSync(resolve(SRC_ROOT, "workbench/inspector-body.css"), "utf8");
    const sessionsCss = readFileSync(resolve(SRC_ROOT, "workbench/sessions-panel.css"), "utf8");

    expect(mobileCss).toMatch(
      /\.mob-insp-sheet\s*>\s*\.rsheet-body\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/,
    );
    expect(mobileCss).toContain("var(--rsheet-hidden-y, 0px)");
    expect(mobileCss).toContain(".mob-insp-body:has(> .rb-wb)");
    expect(mobileCss).toContain(".mob-insp-body:not(:has(> .rb-wb)) > .rb-pane-stack");
    expect(mobileCss).not.toContain(".mob-insp-body .ftree {\n  overscroll-behavior-y: auto;");
    expect(inspectorBodyCss).toMatch(/\.rb-wb\s+\.struct-scroll\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;/);
    expect(sessionsCss).toMatch(/\.sess-panel\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;/);
  });

  it("preserves vertical overflow headroom on scrollable mobile composer toolbar so attach-badge never clips", () => {
    const threadCss = readFileSync(resolve(SRC_ROOT, "styles/thread.css"), "utf8");
    const richCss = readFileSync(resolve(SRC_ROOT, "styles/rich.css"), "utf8");

    expect(threadCss).toMatch(
      /\.cbar\[data-mobile="true"\]\s*>\s*\.l\s*\{[^}]*overflow-x:\s*auto;[^}]*padding-block:\s*5px;[^}]*margin-block:\s*-5px;/,
    );
    expect(threadCss).toMatch(
      /:root\[data-pointer="coarse"\]\s*\.cbar:not\(\[data-mobile="true"\]\)\s*>\s*\.l\s*\{[^}]*overflow-x:\s*auto;[^}]*padding-block:\s*5px;[^}]*margin-block:\s*-5px;/,
    );
    expect(richCss).toMatch(/\.attach-badge\s*\{[^}]*display:\s*inline-flex;[^}]*pointer-events:\s*none;/);
  });
});
