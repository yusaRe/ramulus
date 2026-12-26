// Regression audit for Settings layout spacing, concentric alignment, disclosures,
// slide-over sheets, and responsive surface parity across all Settings pages.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = resolve(import.meta.dirname, "..");

function readSrc(relPath: string): string {
  return readFileSync(resolve(SRC_ROOT, relPath), "utf8");
}

describe("Settings layout, spacing & visual craft invariants", () => {
  const baseCss = readSrc("styles/base.css");
  const settingsCss = readSrc("styles/settings.css");
  const settingsPagesCss = readSrc("styles/settings-pages.css");
  const typographyCss = readSrc("settings/typography.css");
  const languagePickerCss = readSrc("ui/language-picker.css");
  const agentStoreCss = readSrc("settings/agents/agent-store.css");
  const hostConnectionsCss = readSrc("settings/host/host-connections.css");
  const ramulusAccountCss = readSrc("settings/host/ramulus-account.css");
  const cloudSyncCss = readSrc("settings/cloud-sync.css");
  const computerCss = readSrc("computer/computer.css");

  it("enforces vertical breathing room between consecutive .set-group cards and page heads", () => {
    expect(settingsCss).toMatch(
      /\.set-group\s*\+\s*\.set-group,\s*\.set-page-head\s*\+\s*\.set-group\s*\{\s*margin-top:/,
    );
    expect(settingsCss).toMatch(/\.set-note\s*\+\s*\.set-group\s*\{\s*margin-top:/);
    expect(settingsCss).toMatch(/\.set-section:empty\s*\{\s*display:\s*none;\s*\}/);
    expect(settingsCss).toMatch(/\.set-page-actions:empty\s*\{\s*display:\s*none;\s*\}/);
  });

  it("reserves the Settings navigation column before the lazy stylesheet arrives", () => {
    const shell = readSrc("styles/shell.css");
    expect(shell).toMatch(/\.app\[data-settings="on"\]\[data-left-seat="dock"\]\s*\{[^}]*--sbw:\s*var\(--setnav\)/);
    expect(shell).toMatch(
      /\.app\[data-left-seat="dock"\] \.set-veil\s*\{[^}]*grid-template-columns:\s*var\(--setnav\)/,
    );
    expect(shell).toMatch(/\.set-nav\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*2;/);
  });

  it("reserves the Settings page before the first import and during page switches", () => {
    expect(readSrc("styles/shell.css")).toMatch(
      /\.set-page\s*\{[\s\S]*?box-sizing:\s*border-box;[\s\S]*?min-height:\s*100%;[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;/,
    );
    expect(settingsCss).toMatch(
      /\.set-page\s*>\s*\.rm-ka-stack\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*100%;[\s\S]*?display:\s*flex;/,
    );
    expect(settingsCss).toMatch(
      /\.set-page\s*>\s*\.rm-ka-stack\s*>\s*\.rm-ka-panel\[data-panel-active="true"\]\s*>\s*\.surface-pending\s*\{[\s\S]*?min-height:\s*clamp\(220px,\s*42vh,\s*520px\);/,
    );
    expect(baseCss).toMatch(
      /\.spin\s*\{[\s\S]*?box-sizing:\s*border-box;[\s\S]*?flex:\s*0 0 auto;[\s\S]*?vertical-align:\s*middle;/,
    );
    expect(settingsPagesCss).toMatch(
      /\.spin\s*\{[\s\S]*?box-sizing:\s*border-box;[\s\S]*?flex:\s*0 0 auto;[\s\S]*?vertical-align:\s*middle;/,
    );
  });

  it("keeps page-level .set-note flush inside KeepAlivePanels while preserving card-internal inset", () => {
    expect(settingsCss).toMatch(
      /:where\(\.set-page,\s*\.set-root-results\)\s+\.set-note\s*\{\s*margin:\s*14px 0 0;\s*\}/,
    );
    expect(settingsCss).toMatch(/:where\(\.set-group,\s*\.svc\)\s+\.set-note\s*\{\s*margin:\s*10px 16px;\s*\}/);
    expect(settingsCss).not.toMatch(/\.set-page\s*>\s*\.set-note/);
    expect(settingsPagesCss).toMatch(/\.sysperm-action-note\s*\{[\s\S]*?margin:\s*12px 0 0;/);
    expect(settingsPagesCss).toMatch(/\.voice-runtime-err\s*>\s*\.set-note\s*\{\s*margin:\s*0;\s*\}/);
  });

  it("neutralizes base .rm-disc.is-section offsets inside Settings disclosures and pads nested .set-facts", () => {
    expect(settingsCss).toMatch(/\.rm-disc\.set-disc-in-group\s*\{[\s\S]*?margin-top:\s*0;/);
    expect(settingsCss).toMatch(
      /\.set-group\s*>\s*\.rm-disc\.set-disc-in-group:first-child,\s*\.svc\s*>\s*\.rm-disc\.set-disc-in-group:first-child,\s*\.set-group\s*>\s*div:first-child\s*>\s*\.rm-disc\.set-disc-in-group\s*\{\s*border-top:\s*0;\s*\}/,
    );
    expect(computerCss).toMatch(
      /\.comp-set-block\s*>\s*\.rm-disc\.set-disc-in-group:first-child\s*\{\s*border-top:\s*0;\s*\}/,
    );
    expect(settingsCss).toMatch(
      /\.rm-disc\.set-disc-in-group\s*>\s*\.rm-disc-sum\s*\{[\s\S]*?margin-inline-start:\s*0;/,
    );
    expect(settingsCss).toMatch(
      /\.rm-disc\.set-disc-standalone\s*>\s*\.rm-disc-sum\s*\{[\s\S]*?margin-inline-start:\s*0;/,
    );
    expect(settingsCss).toMatch(
      /\.rm-disc\.set-disc-standalone\s*>\s*\.rm-disc-body\s*>\s*\.set-facts[\s\S]*?padding:\s*6px 18px;/,
    );
  });

  it("wraps multiple narrow controls separately and keeps a single action aligned to the end", () => {
    const multi = ".set-row:not(.sysperm-row):has(> .ctl > * ~ *)";
    const single = '.set-row:has(> .ctl > .btn:only-child:not([aria-haspopup="menu"]))';
    const controls = settingsCss.slice(settingsCss.indexOf(multi), settingsCss.indexOf(single));
    expect(controls).toContain(':has(> .ctl > :is(.sl, .zrow, .pstep, .seg, button[aria-haspopup="menu"]:not(.ibtn)))');
    expect(controls).toMatch(/& > \.ctl\s*\{\s*flex: 1 0 100%;[^}]*flex-wrap: wrap;/);
    expect(controls).toMatch(/\.switch:not\(:only-child\)\s*\{\s*margin-inline-start: auto;/);
    const action = settingsCss.slice(settingsCss.indexOf(single));
    expect(action).toMatch(/^[^{]+\{[^}]*flex: 1 1 180px;[^}]*}\s*& > \.ctl\s*\{\s*margin-inline-start: auto;/);
  });

  it("preserves sheet width tokens and mobile safe areas", () => {
    expect(settingsCss).toMatch(
      /\.set-veil\[data-seat="push"\]\s+\.set-stage\s*>\s*\.set-sheet\s*\{[\s\S]*?var\(--set-sheet-w/,
    );
    expect(settingsCss).toMatch(/\.sheet-b\s*>\s*\.set-group\s*\{\s*margin-top:\s*14px;\s*\}/);
    expect(settingsCss).not.toMatch(/\.sheet-b\s+\.set-group\s*\{\s*margin-top:\s*14px;\s*\}/);
    expect(typographyCss).toMatch(/:root\[data-tier="mobile"\][\s\S]*?\.typo-sheet-hd\s*\{[\s\S]*?var\(--sat-eff\)/);
    expect(languagePickerCss).toMatch(
      /:root\[data-tier="mobile"\][\s\S]*?\.lang-sheet-hd\s*\{[\s\S]*?var\(--sat-eff\)/,
    );
    expect(agentStoreCss).toMatch(/\.sheet-h\.ag-sheet-h\s+\.ag-sheet-close\s*\{[\s\S]*?var\(--sat-eff\)/);
  });

  it("keeps Typography Studio dark/light preview contrast valid and avoids guaranteed-invalid initial tokens", () => {
    expect(typographyCss).not.toMatch(/--surface:\s*initial\s*;/);
    expect(typographyCss).not.toMatch(/--surface:\s*color-mix\([^)]*var\(--text\)/);
    expect(typographyCss).toMatch(
      /:root:not\(\[data-appearance="dark"\]\)\s+\.typo-studio\[data-studio-surface="dark"\]\s+\.typo-studio-stage/,
    );
    expect(typographyCss).toMatch(/\.typo-page\s*\{\s*display:\s*block;\s*\}/);
  });

  it("guards shared primitives, non-zero control gaps, card elevation, and mobile backdrop surface parity", () => {
    expect(baseCss).toMatch(/\.ibtn\.xs\s*\{/);
    expect(baseCss).toMatch(/\.pill\.ok\s*\{/);
    expect(baseCss).toMatch(/\.pill\.att\s*\{/);
    expect(baseCss).toMatch(/\.notice\.ok\s*\{/);
    expect(hostConnectionsCss).toMatch(/\.peer-dev-acts\s*\{[\s\S]*?gap:\s*6px;/);
    expect(ramulusAccountCss).toMatch(/\.rm-bill-tier\s*>\s*\.rm-acct-badge\s*\{\s*align-self:\s*flex-start;\s*\}/);
    expect(cloudSyncCss).toMatch(/\.rm-sync-ns-row\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    expect(settingsPagesCss).toMatch(/\.usage-page\s*\{\s*display:\s*block;\s*\}/);
    expect(settingsPagesCss).toMatch(/\.usage-alert-banner\s*\{[\s\S]*?margin:\s*16px 0 0;/);
    expect(settingsPagesCss).toMatch(/\.stepup-pending-code\s*\{/);
    expect(computerCss).toMatch(/\.comp-set-block:last-child\s*\{\s*border-bottom:\s*0;\s*\}/);
    expect(computerCss).toMatch(/\.companion-comp-perm-card\s*\{[\s\S]*?box-shadow:\s*var\(--elevation-raised\);/);
    expect(readSrc("computer/ComputerPermissionsCard.tsx")).toContain('import "./computer.css";');
    expect(readSrc("settings/AboutPage.tsx")).not.toContain("desk-upd-ctl");
    const mobileCards =
      /:root\[data-tier="mobile"\]:is\(\[data-backdrop-active="true"\],\s*\[data-native-translucency\]\)\s+\.set-veil\[data-seat="push"\]\s+:is\(([^)]+)\)\s*\{\s*background:\s*var\(--mob-card-bg,\s*var\(--raised\)\);/.exec(
        settingsCss,
      )?.[1];
    expect(mobileCards?.split(",").map((s) => s.trim())).toEqual(
      expect.arrayContaining([".rm-acct-card", ".rm-sync-card", ".typo-studio", ".about-release", ".usage-kpi-card"]),
    );
  });
});
