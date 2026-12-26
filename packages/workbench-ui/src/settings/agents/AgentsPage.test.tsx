import { type AgentSoftwareClient, createHostStore } from "@ramulus/client";
import type { AgentSoftwareStatus, Host } from "@ramulus/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import type { PlatformKind } from "../../platform.ts";
import { preloadSettings, Workbench } from "../../Workbench.tsx";
import { preloadSettingsCss } from "../SettingsPages.tsx";
import { useAgentSoftware } from "./use-agent-software.ts";
import "./AgentsPage.tsx";

// Keep cold module transforms outside the interaction assertions, as in the other Settings suites.
beforeAll(async () => {
  await Promise.all([preloadSettings(), preloadSettingsCss()]);
}, 30_000);

const JOB = "aaa3c367-7f36-4f39-9dad-eeea4d59f16b";

function makeStatus(overrides: Partial<AgentSoftwareStatus> & { executor: string }): AgentSoftwareStatus {
  return {
    source: "missing",
    provenance: null,
    available: true,
    canInstall: true,
    canUpdate: false,
    canRollback: false,
    canUninstall: false,
    requiresInstallConfirmation: false,
    installSummary: "npm i -g opencode",
    updateStrategyLabel: null,
    availableStrategies: ["native_default", "ramulus_managed"],
    installedVersion: null,
    latestVersion: null,
    comparison: "missing",
    updateAvailable: false,
    activeRunCount: 0,
    phase: "idle",
    operation: null,
    operationId: null,
    progress: null,
    downloadedBytes: null,
    totalBytes: null,
    bytesPerSecond: null,
    stepLabel: null,
    logTail: [],
    checkedAt: null,
    error: null,
    ...overrides,
  };
}

const OPENCODE = makeStatus({ executor: "opencode", source: "missing", canInstall: true });
const CHECKED = makeStatus({
  executor: "opencode",
  source: "missing",
  canInstall: true,
  phase: "complete",
  latestVersion: "2.4.1",
  checkedAt: 1,
  operation: "check",
  operationId: JOB,
});
const CODEX = makeStatus({
  executor: "codex",
  source: "managed",
  provenance: { kind: "ramulus_managed", root: "/tmp/managed/codex", version: "0.172.0", label: "Ramulus 托管" },
  canInstall: false,
  canUpdate: true,
  canRollback: true,
  canUninstall: true,
  comparison: "behind",
  updateAvailable: true,
  installedVersion: "0.172.0",
  latestVersion: "0.173.0-beta.2",
  phase: "complete",
  checkedAt: 1,
  operation: "check",
  operationId: JOB,
});
const CLAUDE = makeStatus({
  executor: "claude",
  source: "external",
  provenance: { kind: "homebrew", formula: "claude-code", isCask: false, label: "Homebrew" },
  available: true,
  canInstall: false,
  canUpdate: true,
  installedVersion: "2.1.332",
  comparison: "current",
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function openAgents({
  kind = "desktop",
  hostKind = "local",
  baseUrl = "http://127.0.0.1:4317",
  agentSoftware,
  probing,
}: {
  kind?: PlatformKind;
  hostKind?: Host["kind"];
  baseUrl?: string;
  agentSoftware?: AgentSoftwareClient;
  probing?: { id: string; wait: Promise<void> };
}) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore({
    ...client,
    baseUrl,
    snapshot: async (signal) => {
      const snapshot = await client.snapshot(signal);
      const checking = snapshot.executors.find((e) => e.id === probing?.id);
      if (checking) checking.readiness = { ...checking.readiness, status: "probing" };
      return { ...snapshot, host: { ...snapshot.host, kind: hostKind } };
    },
    ...(probing
      ? {
          async refreshExecutor(id: string) {
            await probing.wait;
            return client.refreshExecutor?.(id) ?? null;
          },
        }
      : {}),
    ...(agentSoftware ? { agentSoftware } : {}),
  });
  const view = render(<Workbench store={store} platform={{ kind }} storageKey={null} />);
  try {
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: /Settings|设置/ });
    const navigation = dialog.querySelector<HTMLElement>(".set-nav");
    if (!navigation) throw Error("Missing Settings navigation");
    fireEvent.click(within(navigation).getByRole("button", { name: "Agents" }));
    await within(dialog).findByRole("heading", { name: "Agents" }, { timeout: 5_000 });
    return {
      container: view.container,
      close() {
        view.unmount();
        client.dispose();
      },
    };
  } catch (error) {
    view.unmount();
    client.dispose();
    throw error;
  }
}

describe("Unified Agents Page in Settings", () => {
  it("announces probing once without repeating a visible label across the row and detail sheet", async () => {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const view = await openAgents({ probing: { id: "claude", wait } });
    try {
      const row = view.container.querySelector<HTMLElement>('[data-setting="agents.claude"]')!;
      const checkPending = (el: HTMLElement) => {
        const pill = within(el).getByRole("button", { name: "检测中…" });
        expect(pill.getAttribute("aria-busy")).toBe("true");
        expect(pill.hasAttribute("disabled")).toBe(true);
        expect(el.textContent).not.toContain("检测中…");
      };
      checkPending(row);
      fireEvent.click(row.querySelector(".eh-main")!);
      const dialog = await screen.findByRole("dialog", { name: "Claude Code" });
      checkPending(dialog);
      finish();
      await within(dialog).findByRole("button", { name: "使用" });
      expect(row.querySelector('[aria-busy="true"]')).toBeNull();
    } finally {
      view.close();
    }
  });

  it("shows unified single-column Installed & Available sections, status filters, Update All, Get install pill, and cancel flow", async () => {
    let state = CHECKED;
    let codex = CODEX;
    const list = vi.fn<AgentSoftwareClient["list"]>(async () => [state, codex, CLAUDE]);
    const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => [state, codex, CLAUDE]);
    const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({
      started: ["codex"],
      queued: [],
      skipped: [],
    }));
    const request = vi.fn<AgentSoftwareClient["request"]>(async (executor, input) => {
      if (executor === "codex" && input.action === "update") {
        codex = { ...CODEX, phase: "activating", operation: "update", progress: 92 };
        return codex;
      }
      if (input.action === "install") {
        state = { ...CHECKED, phase: "verifying", operation: "install", progress: 80, operationId: JOB };
      }
      if (input.action === "cancel") {
        state = { ...state, phase: "cancelled", progress: null };
      }
      return state;
    });
    const view = await openAgents({ agentSoftware: { list, checkAll, updateAll, request } });
    try {
      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");

      // Single unified view: no My Agents / Discover tab split
      expect(within(main).queryByRole("tablist")).toBeNull();

      // Interactive status filter strip + Update All (1) button
      const updateAllBtn = await within(main).findByRole("button", { name: "全部更新 (1)" });
      const claudeRow = main.querySelector<HTMLElement>('[data-setting="agents.claude"]');
      if (!claudeRow) throw new Error("Missing Claude row");
      expect(claudeRow.querySelector(".ag-prov-badge")).toBeNull();
      expect(claudeRow.querySelector(".set-sub")?.textContent).toContain("Homebrew");
      // Ready agent action pill is labeled "使用" rather than "打开"
      expect(within(claudeRow).getByRole("button", { name: "使用" })).toBeTruthy();
      expect(within(claudeRow).queryByRole("button", { name: "打开" })).toBeNull();

      // Clicking "全部更新 (1)" invokes updateAll
      await act(async () => fireEvent.click(updateAllBtn));
      expect(updateAll).toHaveBeenCalledTimes(1);

      // Filtering by "可更新" shows Codex and hides up-to-date Claude
      const updatesFilter = within(main).getByRole("button", { name: /可更新/ });
      fireEvent.click(updatesFilter);
      expect(main.querySelector('[data-setting="agents.codex"]')).toBeTruthy();
      expect(main.querySelector('[data-setting="agents.claude"]')).toBeNull();

      // Reset to "全部"
      fireEvent.click(within(main).getByRole("button", { name: /全部\s*\d+/ }));

      // Clicking "更新" on the canonical Codex row triggers in-place update on Codex
      const codexRow = main.querySelector<HTMLElement>('[data-setting="agents.codex"]');
      if (!codexRow) throw new Error("Missing Codex row");
      await act(async () => fireEvent.click(within(codexRow).getByRole("button", { name: "更新" })));
      expect(request).toHaveBeenLastCalledWith(
        "codex",
        { action: "update", version: "0.173.0-beta.2" },
        expect.any(AbortSignal),
      );

      // Not-installed OpenCode is directly visible in the same single column under "可安装"
      const opencodeRow = main.querySelector<HTMLElement>('[data-setting="agents.opencode"]');
      if (!opencodeRow) throw new Error("Missing OpenCode row in unified list");
      const getBtn = within(opencodeRow).getByRole("button", { name: "获取" });
      await act(async () => fireEvent.click(getBtn));
      expect(request).toHaveBeenLastCalledWith(
        "opencode",
        { action: "install", version: "2.4.1" },
        expect.any(AbortSignal),
      );

      // Morphing pill transforms to working circle with cancel button
      const cancelBtn = await screen.findByRole("button", { name: "取消 OpenCode 的软件操作" });
      await act(async () => fireEvent.click(cancelBtn));
      expect(request).toHaveBeenLastCalledWith(
        "opencode",
        { action: "cancel", operationId: JOB },
        expect.any(AbortSignal),
      );
    } finally {
      view.close();
    }
  });

  it.each([{ kind: "mobile" }, { hostKind: "remote" }, { baseUrl: "https://remote.example" }] as const)(
    "hides software mutations and skips list when unauthorized for %j",
    async (target) => {
      const list = vi.fn<AgentSoftwareClient["list"]>(async () => [OPENCODE]);
      const request = vi.fn<AgentSoftwareClient["request"]>();
      const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => []);
      const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({
        started: [],
        queued: [],
        skipped: [],
      }));
      const view = await openAgents({ ...target, agentSoftware: { list, request, checkAll, updateAll } });
      try {
        expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
        expect(list).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
      } finally {
        view.close();
      }
    },
  );

  it("opens the App Store Detail Sheet with 4-cell metrics, overflow menu, collapsible Model Catalog, and closes on Escape", async () => {
    const view = await openAgents({});
    try {
      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");
      const codexBtn = within(main).getByRole("button", { name: /Codex/ });
      fireEvent.click(codexBtn);
      const sheet = await screen.findByRole("dialog", { name: "Codex" });
      expect(within(sheet).getByText("当前版本")).toBeTruthy();
      expect(within(sheet).getByText("接入协议")).toBeTruthy();
      // Overflow `···` menu button is present in Detail Sheet hero
      expect(within(sheet).getByRole("button", { name: "更多操作" })).toBeTruthy();
      // Collapsible model catalog Disclosure expands when clicked
      const catalogSummary = within(sheet)
        .getAllByText(/模型目录/)
        .map((el) => el.closest("summary"))
        .find((el): el is HTMLElement => el !== null);
      expect(catalogSummary).toBeTruthy();
      const details = catalogSummary?.closest("details");
      if (!details || !catalogSummary) throw new Error("Missing catalog disclosure");
      expect(details.querySelector(".ag-models-grid")).toBeNull();
      fireEvent.click(catalogSummary);
      expect(details.open).toBe(true);
      fireEvent(details, new Event("toggle"));
      await waitFor(() => expect(details.querySelector(".ag-models-grid")).not.toBeNull());
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Codex" })).toBeNull());
      expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
    } finally {
      view.close();
    }
  });
  it("renders live MB/speed download progress and compact version upgrade transition, and retries the actual failed operation", async () => {
    const downloadingCodex = makeStatus({
      ...CODEX,
      phase: "downloading",
      operation: "update",
      operationId: JOB,
      progress: 41,
      downloadedBytes: Math.round(18.4 * 1024 * 1024),
      totalBytes: Math.round(45.2 * 1024 * 1024),
      bytesPerSecond: Math.round(3.2 * 1024 * 1024),
      stepLabel: "正在通过 npm 就地更新 @openai/codex@0.173.0…",
    });
    const failedCheckClaude = makeStatus({
      ...CLAUDE,
      phase: "failed",
      operation: "check",
      stepLabel: "网络超时",
      error: "网络超时",
    });
    const list = vi.fn<AgentSoftwareClient["list"]>(async () => [downloadingCodex, failedCheckClaude]);
    const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => [downloadingCodex, failedCheckClaude]);
    const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({ started: [], queued: [], skipped: [] }));
    const request = vi.fn<AgentSoftwareClient["request"]>(async () => failedCheckClaude);

    const view = await openAgents({ agentSoftware: { list, checkAll, updateAll, request } });
    try {
      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");
      expect(await within(main).findByRole("button", { name: "全部更新 (1)" })).toBeTruthy();

      // Installed row renders ONLY the App Store morphing circular ring pill + inline live transfer subtitle (no horizontal bar)
      const codexRow = main.querySelector<HTMLElement>('[data-setting="agents.codex"]');
      if (!codexRow) throw new Error("Missing Codex row");
      expect(within(codexRow).getByText("18.4 / 45.2 MB · 41% · 3.2 MB/s")).toBeTruthy();
      expect(codexRow.querySelector(".ag-xfer")).toBeNull();
      expect(codexRow.querySelector(".eb")).toBeNull();
      const workingPill = codexRow.querySelector<HTMLButtonElement>('.ag-pill[data-state="working"]');
      expect(workingPill).toBeTruthy();
      expect(workingPill?.dataset.progress).toBe("41");
      expect(workingPill?.querySelector(".ag-pill-ring .ring-arc")?.getAttribute("stroke-dashoffset")).toBe("59");
      expect(codexRow.querySelector(".ag-prov-badge")).toBeNull();
      const codexSub = codexRow.querySelector(".set-sub")?.textContent ?? "";
      expect(codexSub).toContain("正在通过 npm 就地更新 @openai/codex@0.173.0…");
      expect(codexSub).toContain("18.4 / 45.2 MB · 41% · 3.2 MB/s");

      // Failed row shows error once in the alert row without duplicating stepLabel in the subtitle
      const claudeRow = main.querySelector<HTMLElement>('[data-setting="agents.claude"]');
      if (!claudeRow) throw new Error("Missing Claude row");
      expect(claudeRow.querySelector(".set-sub")?.textContent ?? "").not.toContain("网络超时");
      expect(claudeRow.querySelector('[role="alert"]')?.textContent).toContain("网络超时");

      // Retrying a failed `check` retries `check` rather than forcing `update`
      const retryBtn = await within(main).findByRole("button", { name: "重试" });
      await act(async () => fireEvent.click(retryBtn));
      expect(request).toHaveBeenLastCalledWith("claude", { action: "check" }, expect.any(AbortSignal));
    } finally {
      view.close();
    }
  });

  it("renders only the indeterminate App Store ring without horizontal progress bars or log drawers, and keeps clean idle meta", async () => {
    const standaloneUpdatingCodex = makeStatus({
      ...CODEX,
      source: "external",
      provenance: {
        kind: "native_self_managed",
        root: "/Users/demo/.codex/packages/standalone",
        label: "Native standalone install (~/.codex)",
      },
      installedVersion: "0.172.0",
      latestVersion: "0.174.0",
      phase: "downloading",
      operation: "update",
      operationId: JOB,
      progress: null,
      downloadedBytes: Math.round(14.2 * 1024 * 1024),
      totalBytes: null,
      bytesPerSecond: Math.round(3.8 * 1024 * 1024),
      stepLabel: "Downloading Codex CLI",
      logTail: ["$ /Users/demo/.local/bin/codex update", "==> Downloading Codex CLI"],
    });
    const minimalClaude = makeStatus({
      ...CLAUDE,
      installedVersion: null,
      latestVersion: null,
      phase: "idle",
      operation: null,
      operationId: null,
      logTail: ["$ brew upgrade claude-code", "==> Already up-to-date"],
    });
    const list = vi.fn<AgentSoftwareClient["list"]>(async () => [standaloneUpdatingCodex, minimalClaude]);
    const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => [standaloneUpdatingCodex, minimalClaude]);
    const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({ started: [], queued: [], skipped: [] }));
    const request = vi.fn<AgentSoftwareClient["request"]>(async () => standaloneUpdatingCodex);

    const view = await openAgents({ agentSoftware: { list, checkAll, updateAll, request } });
    try {
      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");
      const codexRow = await waitFor(() => {
        const el = main.querySelector<HTMLElement>('[data-setting="agents.codex"]');
        if (!el || !el.querySelector('.ag-pill[data-state="working"]')) throw new Error("Waiting for Codex progress");
        return el;
      });
      expect(codexRow.querySelector(".ag-xfer")).toBeNull();
      expect(codexRow.querySelector(".eb")).toBeNull();
      const workingPill = codexRow.querySelector<HTMLButtonElement>('.ag-pill[data-state="working"]');
      expect(workingPill?.dataset.progress).toBe("indeterminate");
      expect(workingPill?.querySelector(".ag-pill-ring .ring-arc.indet")).toBeTruthy();
      expect(codexRow.querySelector(".ag-prov-badge")).toBeNull();
      expect(codexRow.querySelector(".set-sub")?.textContent).toBe("Downloading Codex CLI · 14.2 MB · 3.8 MB/s");

      // Neither the inline row nor the detail sheet renders a Show Logs toggle, log drawer, or horizontal progress bar
      expect(within(codexRow).queryByRole("button", { name: /查看日志|收起日志|Show Logs|Hide Logs/ })).toBeNull();
      expect(codexRow.querySelector(".ag-log-box")).toBeNull();

      const codexMain = codexRow.querySelector<HTMLButtonElement>(".eh-main");
      if (!codexMain) throw new Error("Missing Codex row trigger");
      fireEvent.click(codexMain);
      const codexSheet = await screen.findByRole("dialog", { name: "Codex" });
      expect(codexSheet.querySelector(".ag-xfer")).toBeNull();
      expect(codexSheet.querySelector('.ag-pill[data-state="working"]')).toBeTruthy();
      expect(codexSheet.querySelector(".ag-sheet-h .set-sub")?.textContent).toBe(
        "Downloading Codex CLI · 14.2 MB · 3.8 MB/s",
      );
      expect(within(codexSheet).queryByText(/查看日志|Show Logs/)).toBeNull();
      expect(codexSheet.querySelector(".ag-log-box")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Codex" })).toBeNull());

      // Idle installed row omits .eb even when logTail is non-empty, shows clean provenance in subtitle, and Detail Sheet uses neutral badge
      const claudeRow = main.querySelector<HTMLElement>('[data-setting="agents.claude"]');
      if (!claudeRow) throw new Error("Missing Claude row");
      expect(claudeRow.querySelector(".eb")).toBeNull();
      expect(claudeRow.querySelector(".ag-prov-badge")).toBeNull();
      const claudeSub = claudeRow.querySelector(".set-sub")?.textContent ?? "";
      expect(claudeSub).toBe("Homebrew");
      expect(claudeSub).not.toMatch(/^\s*·/);

      fireEvent.click(within(claudeRow).getByRole("button", { name: /Claude Code/ }));
      const sheet = await screen.findByRole("dialog", { name: "Claude Code" });
      expect(sheet.querySelector(".ag-log-box")).toBeNull();
      const sheetProv = sheet.querySelector(".ag-prov-badge");
      expect(sheetProv?.textContent).toBe("Homebrew");
      expect(sheetProv?.classList.contains("is-native")).toBe(false);
    } finally {
      view.close();
    }
  });

  it("uses the chosen executor when clicking '使用' and retries single-executor probe on error rows", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const refreshExecutor = vi.fn(async () => null);
    const store = createHostStore({
      ...client,
      baseUrl: "http://127.0.0.1:4317",
      snapshot: async (signal) => {
        const snap = await client.snapshot(signal);
        return {
          ...snap,
          executors: snap.executors.map((e) =>
            e.id === "opencode"
              ? {
                  ...e,
                  readiness: {
                    ...e.readiness,
                    status: "error",
                    version: null,
                    message: "OpenCode could not report its version: timed out",
                  },
                }
              : e,
          ),
        };
      },
      refreshExecutor,
    });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      const navigation = view.container.querySelector<HTMLElement>(".set-nav");
      if (!navigation) throw Error("Missing Settings navigation");
      fireEvent.click(within(navigation).getByRole("button", { name: "Agents" }));
      await screen.findByRole("heading", { name: "Agents" });

      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");

      // Error row shows "重试" (not "登录") and retries the probe
      const opencodeRow = main.querySelector<HTMLElement>('[data-setting="agents.opencode"]');
      if (!opencodeRow) throw new Error("Missing OpenCode row");
      expect(opencodeRow.querySelector(".ag-prov-badge")).toBeNull();
      const retryBtn = within(opencodeRow).getByRole("button", { name: "重试" });
      expect(within(opencodeRow).queryByRole("button", { name: "登录" })).toBeNull();
      await act(async () => fireEvent.click(retryBtn));
      expect(refreshExecutor).toHaveBeenCalledWith("opencode", undefined, expect.any(Function), "manual");

      // Disconnected built-in engine row must never be rendered in Agents settings
      expect(main.querySelector('[data-setting="agents.ramulus"]')).toBeNull();

      // Ready external executor uses "使用" button to start a draft with that executor
      const claudeRow = main.querySelector<HTMLElement>('[data-setting="agents.claude"]');
      if (!claudeRow) throw new Error("Missing Claude row");
      const useBtn = within(claudeRow).getByRole("button", { name: "使用" });
      await act(async () => fireEvent.click(useBtn));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
    } finally {
      view.unmount();
      client.dispose();
    }
  });

  it("prioritizes Sign In over Update on needs-login rows in All view, and shows Update when filtered to Updates", async () => {
    const geminiUpdatable = makeStatus({
      executor: "gemini",
      source: "external",
      provenance: {
        kind: "package_manager",
        manager: "npm",
        packageName: "@google/gemini-cli",
        prefix: null,
        scope: "global",
        label: "npm global",
      },
      canInstall: false,
      canUpdate: true,
      comparison: "behind",
      updateAvailable: true,
      installedVersion: "0.65.0",
      latestVersion: "0.73.0",
      phase: "complete",
      checkedAt: 1,
    });
    const list = vi.fn<AgentSoftwareClient["list"]>(async () => [geminiUpdatable, CLAUDE, OPENCODE]);
    const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => [geminiUpdatable, CLAUDE, OPENCODE]);
    const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({ started: [], queued: [], skipped: [] }));
    const request = vi.fn<AgentSoftwareClient["request"]>(async () => geminiUpdatable);
    const view = await openAgents({ agentSoftware: { list, checkAll, updateAll, request } });
    try {
      const main = view.container.querySelector<HTMLElement>(".set-main");
      if (!main) throw new Error("Missing .set-main");

      // In All view, Gemini CLI (needs-login + updateAvailable) prioritizes Sign In ("登录")
      await within(main).findByRole("button", { name: "全部更新 (1)" });
      const geminiRow = main.querySelector<HTMLElement>('[data-setting="agents.gemini"]');
      if (!geminiRow) throw new Error("Missing Gemini row");
      expect(within(geminiRow).getByRole("button", { name: "登录" })).toBeTruthy();

      // In Updates filter, Gemini CLI exposes Update ("更新") directly
      fireEvent.click(within(main).getByRole("button", { name: /可更新/ }));
      const filteredGeminiRow = main.querySelector<HTMLElement>('[data-setting="agents.gemini"]');
      if (!filteredGeminiRow) throw new Error("Missing filtered Gemini row");
      expect(within(filteredGeminiRow).getByRole("button", { name: "更新" })).toBeTruthy();

      // Opening not-installed OpenCode Detail Sheet shows Installation strategies instead of false "可用" auth card
      fireEvent.click(within(main).getByRole("button", { name: /全部\s*\d+/ }));
      const opencodeRow = main.querySelector<HTMLElement>('[data-setting="agents.opencode"]');
      if (!opencodeRow) throw new Error("Missing OpenCode row");
      fireEvent.click(within(opencodeRow).getByRole("button", { name: /OpenCode/ }));
      const sheet = await screen.findByRole("dialog", { name: "OpenCode" });
      expect(within(sheet).getByText("安装")).toBeTruthy();
      expect(within(sheet).queryByText("原生账号")).toBeNull();
    } finally {
      view.close();
    }
  });
});

it("reconciles an ambiguous write and stops polling on exit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let resolveStatus: ((statuses: AgentSoftwareStatus[]) => void) | undefined;
  const next = new Promise<AgentSoftwareStatus[]>((resolve) => {
    resolveStatus = resolve;
  });
  const list = vi.fn<AgentSoftwareClient["list"]>().mockResolvedValueOnce([CHECKED]).mockReturnValueOnce(next);
  const request = vi.fn<AgentSoftwareClient["request"]>().mockRejectedValueOnce(new Error("Response lost"));
  const checkAll = vi.fn<AgentSoftwareClient["checkAll"]>(async () => [CHECKED]);
  const updateAll = vi.fn<AgentSoftwareClient["updateAll"]>(async () => ({ started: [], queued: [], skipped: [] }));
  const client = { list, request, checkAll, updateAll };
  const { result, unmount } = renderHook(() => useAgentSoftware(client, true));
  await act(async () => {});
  await act(async () => {
    await result.current.request("opencode", { action: "install", version: "2.4.1" });
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(result.current.reconciling).toBe(true);
  await act(async () => resolveStatus?.([{ ...CHECKED, phase: "installing", operation: "install" }]));
  expect(result.current.statuses?.[0]?.phase).toBe("installing");
  unmount();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(list).toHaveBeenCalledTimes(2);
});
