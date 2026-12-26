import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  BOOT_PALETTES,
  DEFAULT_DARK_SURFACE_GLASS,
  DEFAULT_SURFACE_GLASS,
  DEFAULT_THEME_PALETTE,
  generateWorkbenchBootScript,
  PALETTE_CHROME_COLORS,
} from "../theme-chrome.ts";

const SRC_ROOT = resolve(import.meta.dirname, "..");
const STYLES_DIR = import.meta.dirname;

function collectFiles(dir: string, ext: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, ext));
    } else if (entry.isFile() && ext.some((suffix) => entry.name.endsWith(suffix))) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");
}

describe("Mobile/H5 parity & anti-drift static audit", () => {
  const baseCss = readFileSync(resolve(STYLES_DIR, "base.css"), "utf8");
  const palettesCss = readFileSync(resolve(STYLES_DIR, "palettes.css"), "utf8");

  it("uses only the native blur on macOS and keeps overlapping text on solid surfaces", () => {
    const native = /:root\[data-native-translucency\]\s*\{([^}]+)\}/.exec(baseCss)?.[1] ?? "";
    for (const token of ["--glass-blur", "--glass-blur-sheet", "--glass-tip-blur"]) {
      expect(native).toContain(`${token}: none;`);
    }
    expect(native).toContain("--glass-sheet: var(--sidebar);");
    expect(native).toContain("--glass-pop: var(--raised);");
    expect(native).toContain("--glass-dialog: var(--raised);");
    for (const file of collectFiles(STYLES_DIR, [".css"])) {
      expect(readFileSync(file, "utf8"), relative(STYLES_DIR, file)).not.toMatch(/backdrop-filter:\s*blur\(/);
    }
  });

  it("uses the stage slider for cards and the master slider for controls and overlays", () => {
    for (const [token, curve] of [
      ["--stage-card", "--stage-tl-curve"],
      ["--stage-panel", "--stage-tl-curve"],
      ["--control-fill", "--glass-surface-curve"],
    ] as const) {
      const fills = baseCss
        .split(`${token}: `)
        .slice(1)
        .map((s) => s.split(";")[0]);
      expect(fills).toHaveLength(2);
      for (const fill of fills) expect(fill).toContain(`var(${curve})`);
    }
    for (const group of ["pop", "sheet"]) {
      expect(baseCss).toContain(`--glass-sheen-${group}: linear-gradient(`);
    }
    expect(baseCss).not.toContain("--glass-highlight: none");
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    expect(mobile).toMatch(/\.mob-bnav\s*\{[^}]*var\(--glass-sheen-pop\), var\(--mob-glass-bg\)/);
    expect(baseCss).toMatch(/:root:is\(\.tab-dragging[^}]*--glass-bnav: var\(--raised\) !important/);
    expect(mobile).toMatch(
      /\.is-swiping-back > :is\(\.mob-top,[^{]*\{[^}]*--mob-glass-blur: none;[^}]*--mob-glass-bg: var\(--raised\)/,
    );
  });

  it("anchors one reading tint to the third grid column and retires outgoing content on glass", () => {
    const shell = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    const settings = readFileSync(resolve(STYLES_DIR, "settings.css"), "utf8");
    const preview = readFileSync(resolve(STYLES_DIR, "settings-pages.css"), "utf8");
    const frame = /:root:is\(\s*\[data-native-translucency\][^{}]+\.app:not\([^{]+\{[\s\S]*?\n\}/.exec(shell)?.[0];
    expect(frame).toContain("--pane-fill: transparent");
    expect(frame).toContain('[data-backdrop="none"]:not([data-stage-glass="off"])');
    expect(frame).toContain("grid-area: 2 / 3 / -1 / 4");
    expect(frame).toContain("background: var(--stage-fill)");
    expect(frame).toContain("var(--glass-chrome)");
    expect(frame).toMatch(/\[data-settings="on"\]::before\s*\{\s*grid-column-end: -1/);
    expect(shell).toMatch(/\.pane\s*\{[^}]*background: var\(--pane-fill, var\(--stage-fill\)\)/);
    expect(shell).toMatch(/\.set-main\s*\{[^}]*background: var\(--pane-fill, var\(--stage-fill\)\)/);
    expect(settings).toMatch(/\.set-veil\[data-state="closing"\]\s*\{\s*display: none/);
    const miniature = preview.slice(
      preview.indexOf(".disp-prev-wrap {"),
      preview.indexOf(".set-row.set-row-backdrop {"),
    );
    expect(miniature).toContain("background: var(--mob-glass-bg, var(--glass-bnav))");
    expect(miniature).toContain("background: var(--glass-sheen-pop), var(--glass-pop)");
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    expect(mobile).toMatch(
      /:root:is\(\[data-backdrop-active="true"\], \[data-native-translucency\]\)\s+\.app\[data-tier="mobile"\] \.grp\[data-mobile-pair\]\s*\{\s*background: transparent;/,
    );
    expect(miniature).toContain(".disp-prev-pop {");
    expect(miniature).not.toContain("backdrop-filter:");
    expect(preview).toMatch(/\.disp-prev-win::before\s*\{[^}]*var\(--glass-chrome\)/);
    expect(preview).toMatch(/\.disp-prev-pane\s*\{[^}]*background: var\(--stage-fill\)/);
    expect(miniature).not.toMatch(/\.disp-prev-pane\s*\{[^}]*transition:[^;]*background/);
    expect(preview).toMatch(/\.glass-label::before\s*\{[^}]*content: attr\(data-reserve\);[^}]*visibility: hidden/);
    expect(shell).toMatch(
      /(?:^|\})\s*\.stage\s*>\s*\[data-mode-layer\]\[data-stage-active="false"\]\s*\{[^}]*content-visibility: hidden;[^}]*opacity: 0;/,
    );
  });

  it("uses one reading tint for drafts, replies and edits without stacking the tray under the editor", () => {
    const thread = readFileSync(resolve(STYLES_DIR, "thread.css"), "utf8");
    const tray = readFileSync(resolve(SRC_ROOT, "workbench/new-agent-orchestration.css"), "utf8");
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    const drops = (token: string) =>
      Array.from(
        baseCss.matchAll(new RegExp(`${token}: calc\\(100% - var\\(--stage-tl-curve\\) \\* (\\d+)%`, "g")),
        (m) => Number(m[1]),
      );
    const writing = drops("--draft-density");
    const controls = drops("--draft-control-density");
    expect(writing).toHaveLength(2);
    expect(controls).toHaveLength(2);
    for (const [i, drop] of writing.entries()) {
      expect(drop).toBeGreaterThan(0);
      expect(drop).toBeLessThan(controls[i]!);
      expect(controls[i]).toBeLessThan(100);
    }
    expect(baseCss).toMatch(/--glass-composer: color-mix\([^;]*var\(--draft-density\)/);
    expect(thread).toMatch(/\.composer\s*\{[^}]*background: var\(--glass-composer/);
    expect(thread).toMatch(/\.composer-surface\s*\{[^}]*background: var\(--glass-composer/);
    const shelf = thread.split(".dock-in:has(> [data-activity] + .composer) > [data-activity] {")[1]?.split("\n}")[0];
    expect(shelf).toContain("--shelf-inset: calc(var(--space-5) - var(--space-1))");
    const compactShelf = thread.split(
      '.dock-in:has(> [data-activity] + .composer[data-compact="auto"]) > [data-activity] {',
    )[1];
    expect(compactShelf?.split("}")[0]).toContain("--shelf-inset: var(--space-5)");
    expect(shelf).toContain("var(--glass-composer)");
    expect(shelf).toContain("--goal-bg: var(--shelf-bg)");
    expect(shelf).toContain("--plan-bg: var(--shelf-bg)");
    expect(thread).not.toMatch(/\.queue-strip:has\(\+ \.composer[^}]*margin:[^;]* -/);
    for (const [file, selector] of [
      ["rich", ".q-edit-composer"],
      ["workbench", ".user-edit-box"],
    ] as const) {
      const css = readFileSync(resolve(STYLES_DIR, `${file}.css`), "utf8");
      expect(css.split(`${selector} {`)[1]?.split("}")[0]).toContain("background: var(--glass-composer)");
    }
    expect(thread).toMatch(/\.new-target-location\s*\{[^}]*background: var\(--draft-control,/);
    expect(tray).toMatch(/\.new-composer-tray\s*\{[^}]*background: var\(--draft-control,/);
    expect(mobile).toMatch(/\.new-composer-tray\s*\{[^}]*max-width: calc\(var\(--new-measure\) - /);
    for (const css of [tray, mobile]) expect(css).not.toMatch(/\.new-composer-tray\s*\{[^}]*margin-top:\s*-/);
  });

  it("keeps account swatches polarity-aware while Settings previews use semantic accents", () => {
    expect(baseCss).toMatch(/\.dots button\s*\{[^}]*background: var\(--dot-fill, var\(--button\)\)/);
    const dotFills = {
      ramulus: { light: "#82caa5", dark: "#2c7159" },
      paper: { light: "#dfb17b", dark: "#91592c" },
      rose: { light: "#e599ab", dark: "#a6415a" },
      iris: { light: "#b7a3ee", dark: "#644d9e" },
      slate: { light: "#8eb6ea", dark: "#326299" },
      neutral: { light: "#e3e5eb", dark: "#444854" },
    } as const;
    for (const palette of BOOT_PALETTES) {
      const lightDot = palettesCss.split(`.dots button[data-tv="${palette}"] {`)[1]?.split("}")[0];
      const darkDot = palettesCss
        .split(`:root[data-appearance="dark"] .dots button[data-tv="${palette}"] {`)[1]
        ?.split("}")[0];
      expect(lightDot).toContain(`--dot-fill: ${dotFills[palette].light};`);
      expect(darkDot).toContain(`--dot-fill: ${dotFills[palette].dark};`);

      const lightPreview = palettesCss.split(`.theme-prev[data-tv="${palette}"],`)[1]?.split("}")[0];
      expect(lightPreview).toContain(`--tp-ac:`);
      const darkPreview = palettesCss
        .split(
          `:root[data-appearance="dark"] .theme-cards:not([data-preview-appearance="light"]) .theme-prev[data-tv="${palette}"],`,
        )[1]
        ?.split("}")[0];
      expect(darkPreview).toContain(`--tp-ac:`);
    }
  });

  it("keeps the stage visible through split headers on desktop and phone", () => {
    const shell = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    expect(shell).toMatch(/\.tabs\s*\{[^}]*background: var\(--pane-header\)/);
    expect(mobile).toMatch(/\.mob-pane-bar\s*\{[^}]*background: var\(--pane-header-muted\)/);
    for (const css of [shell, mobile]) {
      expect(css).not.toMatch(/(?:\.tabs|\.mob-pane-bar)[^{]*\{[^}]*background:[^;]*var\(--stage-fill\)/);
    }
  });

  it("tints only message backgrounds and preserves both Companion bubble colors", () => {
    const thread = readFileSync(resolve(STYLES_DIR, "thread.css"), "utf8");
    const companion = readFileSync(resolve(SRC_ROOT, "companion/companion-stream.css"), "utf8");
    const phone = readFileSync(resolve(SRC_ROOT, "companion/companion-mobile.css"), "utf8");
    expect(phone).toMatch(
      /\[data-backdrop-active="true"\][^{]*\.companion-talk-stage\[data-phone-talk\]:not\(\.has-backdrop\)\s*\{\s*background: transparent/,
    );
    expect(baseCss).toContain("--message-density: 100%;");
    expect(baseCss).toMatch(/--message-density: calc\(100% - var\(--stage-tl-curve\)/);
    expect(baseCss).toMatch(/--message-fill: [^;]*var\(--surface-user-message\) var\(--message-density\)/);
    expect(thread).toMatch(/\.bubble\s*\{[^}]*background: var\(--message-fill\)/);
    for (const [selector, tone] of [
      [".companion-msg-user-bubble", "--companion-user-bg"],
      [".companion-msg-bubble", "--companion-reply-bg"],
    ] as const) {
      const rule = companion.split(`\n${selector} {`)[1]?.split("}")[0];
      expect(rule).toContain(`var(${tone}) var(--message-density)`);
      expect(rule).not.toMatch(/backdrop-filter:|\bopacity:/);
    }
    expect(companion).toMatch(/\.companion-search-bar\s*\{[^}]*background: var\(--glass-composer\)/);
    expect(companion).toMatch(
      /\.companion-composer[^{}]+> \.composer-surface\s*\{[^}]*background: var\(--glass-composer/,
    );
  });

  it("keeps the window tint between rounded panes and paints each stage edge once", () => {
    const shell = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    expect(shell).toMatch(
      /:not\(\[data-settings="on"\]\):has\([^)]*\[data-stage-active="true"\] > \[data-split-layout\]\)::before\s*\{[^}]*background: transparent/,
    );
    expect(shell).toMatch(/\.pane-slot > \.pane-tint\s*\{[^}]*overflow: clip/);
    expect(shell).toMatch(/\.pane-tint::before\s*\{[^}]*var\(--stage-fill\)[^}]*var\(--glass-chrome\)/);
    expect(shell).not.toMatch(/\.pane-tint(?:::before)?\s*\{[^}]*clip-path:/);
    expect(shell).toMatch(/grid-area: 1 \/ 2 \/ 2 \/ 3;\s*background: var\(--glass-chrome\)/);
    expect(shell).toMatch(/\.split-col::before\s*\{\s*grid-area: 2 \/ 1 \/ 3 \/ 2/);
    for (const file of ["shell", "settings", "settings-pages", "mobile"]) {
      expect(readFileSync(resolve(STYLES_DIR, `${file}.css`), "utf8")).not.toMatch(
        /var\(--stage-shadow\),\s*inset 0 1px 0 var\(--stage-rim\)/,
      );
    }
  });

  it("keeps the outline on the control or row and leaves the icon inside it unframed", () => {
    const thread = readFileSync(resolve(STYLES_DIR, "thread.css"), "utf8");
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    const avatar = readFileSync(resolve(STYLES_DIR, "avatar.css"), "utf8");
    const shell = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    for (const [css, selectors] of [
      [thread, [".ap-tile", ".rm-session-badge.is-row .rm-session-badge-ico"]],
      [mobile, [".mob-agent-mark", ".mob-subagent-mark", ".mob-create-qic"]],
      [shell, [".tabs .tacts"]],
    ] as const) {
      for (const selector of selectors) {
        const rule = css.split(`\n${selector} {`)[1]?.split("}")[0];
        expect(rule, selector).toBeDefined();
        expect(rule, selector).not.toMatch(/\b(?:background|border|box-shadow):/);
      }
    }
    expect(avatar).not.toMatch(/\.eav(?:\.[\w-]+)?\s*\{[^}]*box-shadow:\s*inset/);
    expect(thread).not.toMatch(/\.tpk-tile \.eav[^{]*\{[^}]*box-shadow:/);
    expect(baseCss).not.toMatch(/--chrome-(?:pill|selection)-shadow:[^;]*inset 0 0 0/);
    expect(thread).not.toMatch(/--composer-halo:[^;]*inset/);
  });

  it("keeps empty-state actions visible when background windows pause animations", () => {
    const empty = readFileSync(resolve(STYLES_DIR, "empty-state.css"), "utf8");
    const shell = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    for (const [css, selector] of [
      [empty, ".es"],
      [shell, ".split-pane-start-inner"],
    ] as const) {
      const rule = css.slice(css.indexOf(`${selector} {`)).split("\n}")[0];
      expect(rule).not.toContain("animation:");
      expect(rule).toMatch(/@starting-style\s*\{\s*opacity: 0\.[1-9]/);
      expect(css).toContain(`[data-window-inactive="true"]) ${selector} {\n  transition: none;`);
    }
  });

  it("keeps PALETTE_CHROME_COLORS SSOT in exact hex sync with styles/palettes.css", () => {
    for (const palette of BOOT_PALETTES) {
      for (const appearance of ["light", "dark"] as const) {
        const header = `:root[data-theme="${palette}"][data-appearance="${appearance}"]`;
        const start = palettesCss.indexOf(header);
        expect(start, `Missing block ${header} in palettes.css`).toBeGreaterThanOrEqual(0);
        const openBrace = palettesCss.indexOf("{", start);
        const closeBrace = palettesCss.indexOf("}", openBrace);
        const block = palettesCss.slice(openBrace, closeBrace);
        const surface = /--surface:\s*(#[0-9a-fA-F]{6})\s*;/.exec(block)?.[1]?.toLowerCase();
        const sidebar = /--sidebar:\s*(#[0-9a-fA-F]{6})\s*;/.exec(block)?.[1]?.toLowerCase();
        expect(surface, `${header} --surface`).toBe(PALETTE_CHROME_COLORS[palette][appearance].surface.toLowerCase());
        expect(sidebar, `${header} --sidebar`).toBe(PALETTE_CHROME_COLORS[palette][appearance].sidebar.toLowerCase());
      }
    }
  });

  it("starts phone headers at the status bar surface and keeps the shadow fade above the controls", () => {
    const mobile = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    const settings = readFileSync(resolve(STYLES_DIR, "settings.css"), "utf8");
    const onboarding = readFileSync(resolve(SRC_ROOT, "onboarding/onboarding.css"), "utf8");
    expect(mobile).toMatch(/--mob-status-fade:\s*linear-gradient\(\s*to bottom,\s*var\(--surface\)/);
    expect(mobile).toMatch(/\.mob-top\[data-floating="true"\]\s*\{[^}]*var\(--mob-status-fade\)/);
    expect(onboarding).toMatch(/\.ob\[data-tier="mobile"\] \.ob-top\s*\{[^}]*var\(--mob-status-fade\)/);
    const edge = /:is\(\.mob-top,[^)]*\)::after\s*\{([^}]+)\}/.exec(mobile)?.[1];
    expect(edge).toContain("height: var(--mob-top-pad-t)");
    expect(edge).toContain("pointer-events: none");
    const header = /:root\[data-tier="mobile"\] \.set-veil\[data-seat="push"\] \.set-hd\s*\{([^}]+)\}/.exec(
      settings,
    )?.[1];
    expect(header).toContain("var(--mob-status-fade)");
    expect(header).not.toContain("inset 0 1px");
  });

  it("wires Capacitor SystemBars --safe-area-inset-* into base.css and forbids direct env(safe-area-inset-*) elsewhere", () => {
    for (const [token, edge] of [
      ["--sat", "top"],
      ["--sar", "right"],
      ["--sab", "bottom"],
      ["--sal", "left"],
    ] as const) {
      const pattern = new RegExp(
        `${token}:\\s*calc\\(\\s*max\\(env\\(safe-area-inset-${edge},\\s*0px\\),\\s*var\\(--safe-area-inset-${edge},\\s*0px\\),\\s*var\\(${token}-native\\)\\)`,
      );
      expect(baseCss, `base.css ${token} must unify env(), Capacitor --safe-area-inset-*, and --sa*-native`).toMatch(
        pattern,
      );
    }
    expect(baseCss).toContain("--sat-eff: max(var(--sat), var(--sat-corner));");
    expect(baseCss).toContain("--sab-eff: max(var(--sab), var(--sab-corner));");
    expect(baseCss).toContain("--sheet-float: calc(var(--sheet-float-raw) / var(--css-zoom));");
    expect(baseCss).toContain("--sheet-bottom-r: calc(var(--sheet-bottom-r-raw) / var(--css-zoom));");

    const cssFiles = collectFiles(SRC_ROOT, [".css"]);
    const directEnvLeaks: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "styles/base.css") continue;
      const raw = stripComments(readFileSync(file, "utf8"));
      const lines = raw.split("\n");
      for (let idx = 0; idx < lines.length; idx++) {
        if (/env\(safe-area-inset-/.test(lines[idx] ?? "")) {
          directEnvLeaks.push(`${rel}:${idx + 1}`);
        }
      }
    }
    expect(directEnvLeaks).toEqual([]);
  });

  it("forbids naked 100vh outside base.css @supports fallback and enforces mobile text-size-adjust + fine-pointer scrollbars", () => {
    expect(baseCss).toMatch(/-webkit-text-size-adjust:\s*100%/);
    expect(baseCss).toMatch(/text-size-adjust:\s*100%/);

    // Global ::-webkit-scrollbar width/height rules in base.css must live inside @media (hover: hover) and (pointer: fine).
    const scrollbarIdx = baseCss.indexOf("::-webkit-scrollbar {");
    expect(scrollbarIdx).toBeGreaterThan(0);
    const fineMediaIdx = baseCss.lastIndexOf("@media (hover: hover) and (pointer: fine)", scrollbarIdx);
    expect(fineMediaIdx).toBeGreaterThan(0);
    expect(fineMediaIdx).toBeLessThan(scrollbarIdx);

    // Decoupled in-app frosted glass token collapses to 0 and disables backdrop-filter at 0% / reduced transparency.
    expect(baseCss).toContain(`--glass-surface: ${DEFAULT_SURFACE_GLASS};`);
    expect(baseCss).toContain(`--glass-surface: ${DEFAULT_DARK_SURFACE_GLASS};`);
    // Enforce overlap-safe opacity floors on dense content-over-content overlays while keeping window chrome & nav pills airy.
    const extractMaxDrop = (css: string, prop: string): number[] =>
      Array.from(css.matchAll(new RegExp(`${prop}:\\s*color-mix\\([^;]*\\*\\s*(\\d+(?:\\.\\d+)?)%`, "g"))).map((m) =>
        Number.parseFloat(m[1] ?? "100"),
      );
    for (const drop of extractMaxDrop(baseCss, "--glass-dialog")) expect(drop).toBeLessThanOrEqual(20);
    for (const drop of extractMaxDrop(baseCss, "--glass-sheet")) expect(drop).toBeLessThanOrEqual(26);
    for (const drop of extractMaxDrop(baseCss, "--glass-pop")) expect(drop).toBeLessThanOrEqual(28);
    for (const drop of extractMaxDrop(baseCss, "--glass-bnav")) expect(drop).toBeLessThanOrEqual(44);
    const nativeTlBlock = /html\[data-native-translucency\]\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0] ?? "";
    const nativeTlDarkBlock =
      /html\[data-native-translucency\]\[data-appearance="dark"\]\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0] ?? "";
    // Both surfaces need a useful range over native blur, with a stronger reading tint.
    const startup = readFileSync(resolve(SRC_ROOT, "../../../apps/desktop/src/renderer/startup.css"), "utf8");
    for (const block of [nativeTlBlock, nativeTlDarkBlock]) {
      const frame = Number(/--glass-opacity: calc\(100% - var\(--tl-curve\) \* (\d+)%\)/.exec(block)?.[1]);
      const stage = Number(/--stage-opacity: calc\(100% - var\(--stage-tl-curve\) \* (\d+)%\)/.exec(block)?.[1]);
      expect(frame).toBeGreaterThanOrEqual(70);
      expect(frame).toBeLessThanOrEqual(90);
      expect(stage).toBeGreaterThanOrEqual(50);
      expect(stage).toBeLessThan(frame);
      expect(startup).toContain(`var(--boot-tl-curve) * ${frame}%`);
    }
    expect(nativeTlBlock).toContain("--chrome-ambient-a: transparent;");
    expect(nativeTlBlock).toContain("--chrome-ambient-b: transparent;");
    // Sticky wizard footer shares .dlg's unified glass surface when unscrolled and turns opaque while scrolled content passes behind it; dragging bottom sheet stays opaque.
    const wizFooterMatch = /\.dlg\.wiz:not\(\.is-mobile-sheet\)\s+\.dlg-f\.wiz-f\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0];
    expect(wizFooterMatch).toContain("background: transparent;");
    const wizScrollFooterMatch =
      /\.dlg\.wiz:not\(\.is-mobile-sheet\)\s+\.dlg-b\[data-scroll-more\]\s+\.dlg-f\.wiz-f\s*\{[\s\S]*?\n\}/.exec(
        baseCss,
      )?.[0];
    expect(wizScrollFooterMatch).toContain("background: var(--raised);");
    const touchCss = readFileSync(resolve(SRC_ROOT, "styles/touch.css"), "utf8");
    const rsheetDragMatch = /\.rsheet\[data-dragging="true"\]\s*\{[\s\S]*?\n\}/.exec(touchCss)?.[0];
    expect(rsheetDragMatch).toContain("background: var(--raised);");
    const glassOffMatch = /:root\[data-glass="off"\]\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0];
    expect(glassOffMatch).toBeTruthy();
    expect(glassOffMatch).toContain("--chrome-glass: 0;");
    expect(glassOffMatch).toContain("--glass-blur: none;");
    expect(glassOffMatch).toContain("--glass-veil-blur: none;");
    expect(glassOffMatch).toContain("--glass-tip-blur: none;");
    const reducedTpMatch = /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0];
    expect(reducedTpMatch).toBeTruthy();
    expect(reducedTpMatch).toContain("--tl: 0 !important;");
    expect(reducedTpMatch).toContain("--chrome-glass: 0 !important;");
    expect(reducedTpMatch).toContain("--glass-surface: 0 !important;");
    expect(reducedTpMatch).toContain("--stage-tl: 0 !important;");
    expect(reducedTpMatch).toContain("--stage-fill: var(--surface) !important;");
    expect(reducedTpMatch).toContain("--glass-blur: none !important;");
    expect(reducedTpMatch).toContain("--glass-veil-blur: none !important;");
    expect(reducedTpMatch).toContain("--glass-tip-blur: none !important;");
    const nativeReducedTpMatch = /:root\[data-native-reduced-transparency="true"\]\s*\{[\s\S]*?\n\}/.exec(baseCss)?.[0];
    expect(nativeReducedTpMatch).toBeTruthy();
    expect(nativeReducedTpMatch).toContain("--glass-blur: none !important;");
    expect(nativeReducedTpMatch).toContain("--stage-fill: var(--surface) !important;");
    expect(baseCss).toContain("--glass-rail-well: transparent;");

    // No naked 100vh anywhere outside base.css fallback.
    const cssFiles = collectFiles(SRC_ROOT, [".css"]);
    const vhLeaks: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "styles/base.css") continue;
      const raw = stripComments(readFileSync(file, "utf8"));
      const lines = raw.split("\n");
      for (let idx = 0; idx < lines.length; idx++) {
        if (/\b100vh\b/.test(lines[idx] ?? "")) {
          vhLeaks.push(`${rel}:${idx + 1}`);
        }
      }
    }
    expect(vhLeaks).toEqual([]);
  });

  it("enforces platform-io.ts boundary (zero direct window.open, <a download>, or navigator.clipboard text leaks)", () => {
    const tsFiles = collectFiles(SRC_ROOT, [".ts", ".tsx"]).filter(
      (f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"),
    );
    const leaks: string[] = [];

    for (const file of tsFiles) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "platform-io.ts" || rel === "platform.ts") continue;
      const raw = stripComments(readFileSync(file, "utf8"));
      const lines = raw.split("\n");
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx] ?? "";
        if (/\bwindow\.open\s*\(/.test(line)) {
          leaks.push(`${rel}:${idx + 1} -> direct window.open (use openExternalUrl)`);
        }
        if (/\bnavigator\.clipboard\??\.(writeText|readText)\b/.test(line)) {
          leaks.push(`${rel}:${idx + 1} -> direct navigator.clipboard text API (use copyClientText/readClientText)`);
        }
        if (/\.download\s*=|\sdownload=/.test(line)) {
          leaks.push(`${rel}:${idx + 1} -> direct anchor download (use saveClientFile)`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it.each([
    [undefined, "off"],
    ["unknown", "off"],
    ["auto", "auto"],
    ["standard", "standard"],
    ["large", "large"],
  ])("applies corner fit %s as %s before mount", (cornerFit, expected) => {
    const root = document.createElement("html");
    runInNewContext(generateWorkbenchBootScript(), {
      document: { documentElement: root, querySelector: () => null },
      window: { matchMedia: () => ({ matches: false }) },
      localStorage: { getItem: () => JSON.stringify({ state: { prefs: { cornerFit } } }) },
      navigator: { language: "en" },
    });
    expect(root.dataset.cornerFit).toBe(expected);
  });

  it.each([
    [75, false, "0.75"],
    [0, false, "0"],
    [75, true, "0"],
  ] as const)("applies saved glass %i with reduced transparency %s before mount", (glass, reduce, expected) => {
    const root = document.createElement("html");
    runInNewContext(generateWorkbenchBootScript(), {
      document: { documentElement: root, querySelector: () => null },
      window: { matchMedia: () => ({ matches: reduce }) },
      localStorage: { getItem: () => JSON.stringify({ state: { prefs: { glass } } }) },
      navigator: { language: "en" },
    });
    expect(root.style.getPropertyValue("--glass-surface")).toBe(expected);
    expect(root.dataset.glass).toBe(expected === "0" ? "off" : undefined);
    expect(root.style.getPropertyValue("--tl")).toBe("0");
    expect(root.hasAttribute("data-native-translucency")).toBe(false);
    expect(root.dataset.backdrop).toBe("none");
    expect(root.dataset.backdropActive).toBeUndefined();
  });

  it("hydrates ambient backdrop presets cleanly and disables backdrop-active for solid, native vibrancy, or reduced transparency", () => {
    const cases = [
      { prefs: {}, native: false, reduce: false, preset: "none", active: undefined },
      { prefs: { backdrop: "constructor" }, native: false, reduce: false, preset: "none", active: undefined },
      { prefs: { backdrop: "palette" }, native: false, reduce: false, preset: "palette", active: undefined },
      { prefs: { glass: 30, backdrop: "aurora" }, native: false, reduce: false, preset: "aurora", active: "true" },
      { prefs: { glass: 30, backdrop: "none" }, native: false, reduce: false, preset: "none", active: undefined },
      { prefs: { glass: 0, backdrop: "dusk" }, native: false, reduce: false, preset: "dusk", active: undefined },
      {
        prefs: { glass: 30, backdrop: "botanical" },
        native: true,
        reduce: false,
        preset: "botanical",
        active: undefined,
      },
      { prefs: { glass: 30, backdrop: "linen" }, native: false, reduce: true, preset: "linen", active: undefined },
    ];
    for (const c of cases) {
      const root = document.createElement("html");
      if (c.native) root.setAttribute("data-native-translucency", "");
      runInNewContext(generateWorkbenchBootScript(), {
        document: { documentElement: root, querySelector: () => null },
        window: { matchMedia: () => ({ matches: c.reduce }) },
        localStorage: { getItem: () => JSON.stringify({ state: { prefs: c.prefs } }) },
        navigator: { language: "en" },
      });
      expect(root.dataset.backdrop, JSON.stringify(c)).toBe(c.preset);
      expect(root.dataset.backdropActive, JSON.stringify(c)).toBe(c.active);
    }
  });

  it("defaults both appearances to opaque and preserves legacy and per-appearance values", () => {
    const cases = [
      { prefs: { appearance: "dark" }, expected: "0", stage: "0" },
      { prefs: { appearance: "dark", darkGlass: 80 }, expected: "0.8", stage: "0.45" },
      { prefs: { appearance: "dark", glass: 45 }, expected: "0.45" },
      { prefs: { appearance: "dark", glass: 75 }, expected: "0.75" },
      { prefs: { appearance: "dark", glass: 95 }, expected: "0.75" },
      { prefs: { appearance: "dark", glass: 0 }, expected: "0" },
      { prefs: { appearance: "dark", glass: 45, darkGlass: 25 }, expected: "0.25" },
      { prefs: { appearance: "light" }, expected: "0", stage: "0" },
      { prefs: { appearance: "light", glass: 80 }, expected: "0.8", stage: "0.45" },
      { prefs: { appearance: "light", glass: 30 }, expected: "0.3" },
      { prefs: { appearance: "light", glass: 50 }, expected: "0.5" },
      { prefs: { appearance: "dark", darkGlass: 50 }, expected: "0.5" },
    ];
    for (const c of cases) {
      const root = document.createElement("html");
      runInNewContext(generateWorkbenchBootScript(), {
        document: { documentElement: root, querySelector: () => null },
        window: { matchMedia: () => ({ matches: false }) },
        localStorage: { getItem: () => JSON.stringify({ state: { prefs: c.prefs } }) },
        navigator: { language: "en" },
      });
      expect(root.style.getPropertyValue("--glass-surface"), JSON.stringify(c.prefs)).toBe(c.expected);
      if (c.stage) expect(root.style.getPropertyValue("--stage-tl"), JSON.stringify(c.prefs)).toBe(c.stage);
    }
  });

  it.each([
    [390, 844],
    [860, 430],
  ])("ignores a hidden stage override at %i × %i before mount", (innerWidth, innerHeight) => {
    const root = document.createElement("html");
    runInNewContext(generateWorkbenchBootScript(), {
      document: { documentElement: root, querySelector: () => null },
      window: { innerWidth, innerHeight, matchMedia: () => ({ matches: false }) },
      localStorage: {
        getItem: () => JSON.stringify({ state: { prefs: { glass: 0, stageGlass: 85, backdrop: "custom" } } }),
      },
      navigator: { language: "en" },
    });
    expect(root.dataset.backdropActive).toBeUndefined();
    expect(root.dataset.stageGlass).toBe("off");
  });

  it("hydrates center-stage follow/override translucency and stageScale cleanly before first paint", () => {
    const cases = [
      // Follow master translucency at gentle ratio (Light 30% -> 15%, Dark 10% -> 5%, 0% -> 0%)
      {
        prefs: { appearance: "light", glass: 30 },
        stageTl: "0.15",
        stageOff: undefined,
        stageScale: "1",
      },
      {
        prefs: { appearance: "dark", darkGlass: 10 },
        stageTl: "0.05",
        stageOff: undefined,
        stageScale: "1",
      },
      {
        prefs: { appearance: "light", glass: 0 },
        stageTl: "0",
        stageOff: "off",
        stageScale: "1",
      },
      // Explicit stage override: solid paper over translucent chrome, and translucent stage over opaque chrome
      {
        prefs: { appearance: "light", glass: 60, stageGlass: 0, stageScale: 1.2 },
        stageTl: "0",
        stageOff: "off",
        stageScale: "1.2",
      },
      {
        prefs: { appearance: "light", glass: 0, stageGlass: 40, stageScale: 0.85 },
        stageTl: "0.4",
        stageOff: undefined,
        stageScale: "0.85",
      },
      {
        prefs: { appearance: "dark", darkGlass: 10, darkStageGlass: 35, stageScale: 2.4 },
        stageTl: "0.35",
        stageOff: undefined,
        stageScale: "1.5",
      },
    ];
    for (const c of cases) {
      const root = document.createElement("html");
      runInNewContext(generateWorkbenchBootScript(), {
        document: { documentElement: root, querySelector: () => null },
        window: { matchMedia: () => ({ matches: false }) },
        localStorage: { getItem: () => JSON.stringify({ state: { prefs: c.prefs } }) },
        navigator: { language: "en" },
      });
      expect(root.style.getPropertyValue("--stage-tl"), JSON.stringify(c.prefs)).toBe(c.stageTl);
      expect(root.dataset.stageGlass, JSON.stringify(c.prefs)).toBe(c.stageOff);
      expect(root.style.getPropertyValue("--stage-scale"), JSON.stringify(c.prefs)).toBe(c.stageScale);
    }
  });

  it("enforces monotonic surface elevation (inset < sidebar < surface <= raised) across all 6 light & dark palettes", () => {
    const relLum = (hex: string): number => {
      const ch = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map((part) => {
        const c = Number.parseInt(part, 16) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * (ch[0] ?? 0) + 0.7152 * (ch[1] ?? 0) + 0.0722 * (ch[2] ?? 0);
    };
    for (const palette of BOOT_PALETTES) {
      for (const appearance of ["light", "dark"] as const) {
        const header = `:root[data-theme="${palette}"][data-appearance="${appearance}"]`;
        const start = palettesCss.indexOf(header);
        const block = palettesCss.slice(palettesCss.indexOf("{", start), palettesCss.indexOf("}", start));
        const pick = (token: string) => {
          const hex = new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(block)?.[1];
          expect(hex, `${header} missing ${token}`).toBeTruthy();
          return relLum(hex!);
        };
        const inset = pick("--inset");
        const sidebar = pick("--sidebar");
        const surface = pick("--surface");
        const raised = pick("--raised");
        expect(inset, `${header} inset < sidebar`).toBeLessThan(sidebar);
        expect(sidebar, `${header} sidebar < surface`).toBeLessThan(surface);
        if (appearance === "dark") {
          expect(surface, `${header} surface < raised`).toBeLessThan(raised);
        } else {
          expect(surface, `${header} surface <= raised`).toBeLessThanOrEqual(raised);
        }
      }
    }
  });

  it("generates a unified boot script syncing theme, darkTheme, density, textScale, and surface glass", () => {
    const script = generateWorkbenchBootScript();
    expect(script).toContain(DEFAULT_THEME_PALETTE);
    expect(script).toContain("darkTheme");
    expect(script).toContain("r.dataset.density");
    expect(script).toContain("r.dataset.textScale");
    expect(script).toContain("r.dataset.cornerFit");
    expect(script).toContain("--text-scale");
    expect(script).toContain("--glass-surface");
    expect(script).toContain('r.dataset.glass = "off"');
    expect(script).toContain(PALETTE_CHROME_COLORS.neutral.dark.surface);
    expect(script).toContain(PALETTE_CHROME_COLORS.neutral.light.surface);
    expect(script).toContain("r.style.zoom = String(zoom)");
  });

  it("prevents horizontal scrollbars and content blowout across conversation, hub, history, and companion scroll views", () => {
    const threadCss = readFileSync(resolve(STYLES_DIR, "thread.css"), "utf8");
    const richCss = readFileSync(resolve(STYLES_DIR, "rich.css"), "utf8");
    const mobileCss = readFileSync(resolve(STYLES_DIR, "mobile.css"), "utf8");
    const shellCss = readFileSync(resolve(STYLES_DIR, "shell.css"), "utf8");
    const orchCardsCss = readFileSync(resolve(SRC_ROOT, "workbench/orchestration-cards.css"), "utf8");
    const historyCss = readFileSync(resolve(SRC_ROOT, "destinations/history/history.css"), "utf8");
    const companionStreamCss = readFileSync(resolve(SRC_ROOT, "companion/companion-stream.css"), "utf8");

    const blockOf = (css: string, selectorRe: RegExp, label: string) => {
      const m = selectorRe.exec(css);
      expect(m, `Missing CSS block ${label}`).toBeTruthy();
      return m?.[0] ?? "";
    };

    // Vertical-only scroll containers must explicitly disable horizontal scrolling (CSS computes
    // `overflow-x: visible` to `auto` whenever `overflow-y: auto` is set alone).
    for (const [css, re, label] of [
      [threadCss, /^\.scroll\s*\{[^}]*\}/m, ".scroll"],
      [threadCss, /\.compact-note:not\(\[data-find-hit="active"\]\)\s+\.compact-body\s*\{[^}]*\}/, ".compact-body"],
      [threadCss, /^\.ctx-doc\s*\{[^}]*\}/m, ".ctx-doc"],
      [threadCss, /^\.ctx-bundle-panel-doc\s*\{[^}]*\}/m, ".ctx-bundle-panel-doc"],
      [threadCss, /^\.composer textarea,\s*\n\.composer \.composer-editor\s*\{[^}]*\}/m, ".composer-editor"],
      [richCss, /^\.composer-preview-pane\s*\{[^}]*\}/m, ".composer-preview-pane"],
      [richCss, /^\.q-edit-composer \.composer-editor\s*\{[^}]*\}/m, ".q-edit-composer .composer-editor"],
      [richCss, /^\.user-edit-box \.composer-editor\s*\{[^}]*\}/m, ".user-edit-box .composer-editor"],
      [mobileCss, /^\.mob-hub-scroll\s*\{[^}]*\}/m, ".mob-hub-scroll"],
      [mobileCss, /^\.mob-create-scroll\s*\{[^}]*\}/m, ".mob-create-scroll"],
      [shellCss, /^\.pane-body\s*\{[^}]*\}/m, ".pane-body"],
      [historyCss, /^\.hist-scroll\s*\{[^}]*\}/m, ".hist-scroll"],
      [historyCss, /^\.hist-prev-body\s*\{[^}]*\}/m, ".hist-prev-body"],
      [companionStreamCss, /^\.companion-stream-scroll\s*\{[^}]*\}/m, ".companion-stream-scroll"],
      [
        companionStreamCss,
        /\.companion-talk-stage\[data-empty="true"\]\s*\{[^}]*\}/,
        ".companion-talk-stage[data-empty]",
      ],
    ] as const) {
      const blk = blockOf(css, re, label);
      expect(blk, `${label} must set overflow-x: hidden`).toContain("overflow-x: hidden;");
      expect(blk, `${label} must set overflow-y: auto`).toContain("overflow-y: auto;");
    }

    const scrollBar = blockOf(threadCss, /^\.scroll::-webkit-scrollbar\s*\{[^}]*\}/m, ".scroll::-webkit-scrollbar");
    expect(scrollBar).toContain("height: 0;");

    // Conversation reading column, assistant prose, inline code, and bare tables must never blow out horizontally
    const colBlock = blockOf(threadCss, /^\.col\s*\{[^}]*\}/m, ".col");
    expect(colBlock).toContain("width: 100%;");
    expect(colBlock).toContain("min-width: 0;");

    const proseA = blockOf(threadCss, /^\.prose-a\s*\{[^}]*\}/m, ".prose-a");
    expect(proseA).toContain("min-width: 0;");
    expect(proseA).toContain("max-width: 100%;");
    expect(proseA).toContain("overflow-wrap: anywhere;");
    expect(threadCss).toMatch(/\.prose-a :not\(pre\) > code\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(threadCss).toMatch(/\.prose-a pre code\s*\{[^}]*overflow-wrap:\s*normal;/);
    expect(threadCss).toMatch(/\.prose-a :not\(\.rich-table-scroll\) > table\s*\{[^}]*overflow-x:\s*auto;/);
    expect(threadCss).toMatch(/\.prose-a :not\(\.rich-table-scroll\) > table th\s*\{[^}]*white-space:\s*nowrap;/);
    expect(threadCss).toMatch(/\.prose-a th,\s*\n\.prose-a td\s*\{[^}]*overflow-wrap:\s*break-word;/);
    expect(richCss).toMatch(/\.rich-table tbody td\s*\{[^}]*overflow-wrap:\s*break-word;/);
    expect(richCss).toMatch(/\.prose-u :not\(\.rich-table-scroll\) > table\s*\{[^}]*overflow-x:\s*auto;/);
    expect(richCss).toMatch(/\.prose-u :not\(\.rich-table-scroll\) > table th\s*\{[^}]*white-space:\s*nowrap;/);
    expect(richCss).toMatch(
      /\.prose-u :not\(\.rich-table-scroll\) > table :is\(th, td\)\s*\{[^}]*overflow-wrap:\s*break-word;/,
    );

    // Multi-clause activity headings (`Tools` / `StepCluster` / `Fold`) and file path chips must shrink & ellipsize
    const actTitle = blockOf(threadCss, /^\.act-title\s*\{[^}]*\}/m, ".act-title");
    expect(actTitle).toContain("min-width: 0;");
    expect(actTitle).toContain("overflow: hidden;");
    expect(actTitle).toContain("text-overflow: ellipsis;");
    expect(actTitle).not.toContain("flex: none;");

    const actPreview = blockOf(threadCss, /^\.act-preview\s*\{[^}]*\}/m, ".act-preview");
    expect(actPreview).toContain("flex: 1 1 0%;");

    const workDur = blockOf(threadCss, /^\.work-dur\s*\{[^}]*\}/m, ".work-dur");
    expect(workDur).toContain("min-width: 0;");
    expect(workDur).toContain("overflow: hidden;");
    expect(workDur).toContain("text-overflow: ellipsis;");

    expect(threadCss).toMatch(
      /\.inline-material > \.mono\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(threadCss).toMatch(/\.diff-base\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(threadCss).toMatch(/\.think-text\s*\{[^}]*overflow-wrap:\s*anywhere;/s);

    // Single-column CSS Grid cards must bound tracks to minmax(0, 1fr) so wide children never inflate past 100%
    expect(blockOf(threadCss, /^\.ctx-card\s*\{[^}]*\}/m, ".ctx-card")).toContain(
      "grid-template-columns: minmax(0, 1fr);",
    );
    expect(blockOf(orchCardsCss, /^\.orch-card\s*\{[^}]*\}/m, ".orch-card")).toContain(
      "grid-template-columns: minmax(0, 1fr);",
    );

    // Mobile landscape conversation column respects horizontal safe-area insets
    expect(mobileCss).toMatch(
      /\.app\[data-tier="mobile"\] :is\(\.conv, \.mob-create-stage\) \.col\s*\{[^}]*padding-inline:[^}]*var\(--sal\)[^}]*var\(--sar\)/,
    );
  });
});
