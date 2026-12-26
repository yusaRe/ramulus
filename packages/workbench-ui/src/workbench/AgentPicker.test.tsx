import { createHostStore } from "@ramulus/client";
import type { ExecutorInfo } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { ShellContext } from "../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext } from "../shell/environment.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { ExecChip } from "./AgentPicker.tsx";

afterEach(() => cleanup());

function makeExec(
  id: ExecutorInfo["id"],
  name: string,
  status: ExecutorInfo["readiness"]["status"],
  overrides: {
    kind?: ExecutorInfo["kind"];
    version?: string | null;
    protocol?: string;
    message?: string | null;
  } = {},
): ExecutorInfo {
  return {
    id,
    name,
    kind: overrides.kind ?? "external",
    protocol: overrides.protocol ?? "ACP",
    readiness: {
      status,
      version: overrides.version ?? (status === "ready" ? "1.2.3" : null),
      binary: status === "ready" ? `/usr/local/bin/${id}` : null,
      message: overrides.message ?? null,
      loginCommand: `${id} login`,
      models: [],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask"],
      questions: false,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: false,
    },
  };
}

const SAMPLE_EXECUTORS: ExecutorInfo[] = [
  makeExec("codex", "Codex", "ready", { version: "0.172.0", protocol: "app-server JSON-RPC" }),
  makeExec("claude", "Claude Code", "ready", { version: "2.1.332", protocol: "stream-json" }),
  makeExec("ramulus", "Ramulus 内置引擎", "ready", {
    kind: "builtin",
    version: "builtin",
    protocol: "内置直连",
  }),
  makeExec("gemini", "Gemini CLI", "needs-login", { protocol: "stream-json", message: "尚未登录" }),
  makeExec("opencode", "OpenCode", "not-installed", { protocol: "ACP" }),
  makeExec("goose", "Goose", "not-installed", { protocol: "ACP" }),
  makeExec("grok", "Grok Build", "unsupported", { protocol: "ACP", message: "后续版本提供" }),
];

function Harness({
  workspaceId,
  executors = SAMPLE_EXECUTORS,
  execId = "codex",
  fixed = false,
  pinnedDefaultExecutor = null,
  onPick = vi.fn(),
  onPinDefaultExecutor,
  openSettings = vi.fn(),
}: {
  workspaceId?: string;
  executors?: ExecutorInfo[];
  execId?: string | null;
  fixed?: boolean;
  pinnedDefaultExecutor?: string | null;
  onPick?: (e: ExecutorInfo) => void;
  onPinDefaultExecutor?: (execId: string | null) => void;
  openSettings?: (page: string) => void;
}) {
  const exec = executors.find((e) => e.id === execId);

  function Inner() {
    const overlays = useOverlays();
    return (
      <ShellContext.Provider value={{ overlays, openSettings } as never}>
        <ExecChip
          workspaceId={workspaceId}
          executors={executors}
          exec={exec}
          execId={execId}
          fixed={fixed}
          pinnedDefaultExecutor={pinnedDefaultExecutor}
          onPick={onPick}
          onPinDefaultExecutor={onPinDefaultExecutor}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={createI18n("zh-CN")}>
      <OverlayProvider>
        <Inner />
      </OverlayProvider>
    </I18nProvider>
  );
}

describe("<ExecChip> & AgentPickerPopover", () => {
  it("checks an empty catalog as soon as the user picks a newly available Agent, without opening models", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const newAgent = makeExec("grove", "Grove", "ready");
    newAgent.capabilities.modelCatalog = true;
    const snapshot = await client.snapshot();
    const refreshExecutor = vi.fn(async () => newAgent);
    const store = createHostStore({
      ...client,
      snapshot: async () => ({ ...snapshot, executors: [...SAMPLE_EXECUTORS, newAgent] }),
      refreshExecutor,
    });
    const onPick = vi.fn();
    store.start();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      render(
        <HostProvider store={store}>
          <Harness workspaceId="ws-1" onPick={onPick} />
        </HostProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
      expect(refreshExecutor).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Grove"));
      expect(onPick).toHaveBeenCalledWith(newAgent);
      expect(refreshExecutor).toHaveBeenCalledWith("grove", undefined, expect.any(Function), "auto");
      expect(refreshExecutor).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("groups external executors by readiness, hides disconnected built-in entries, and picks on click", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);

    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    const menu = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    if (!menu) throw new Error("expected agent picker menu");

    // Section grouping: Ready (2 external; built-in ramulus is hidden), Needs setup (1), More Agents (3)
    const groups = [...menu.querySelectorAll(".ap-section")].map((s) => s.getAttribute("data-group"));
    expect(groups).toEqual(["ready", "setup", "more"]);

    // Ready summary badge reflects only external ready executors
    expect(menu.querySelector(".ap-summary")?.textContent).toContain("2 个可用");

    // Built-in harness must never appear in the picker
    expect(menu.textContent).not.toContain("Ramulus 内置引擎");
    expect(menu.textContent).not.toContain("内置直连");

    // Selected row carries aria-checked="true"
    const codexRow = within(menu).getByText("Codex").closest("button");
    expect(codexRow?.getAttribute("aria-checked")).toBe("true");

    // Picking Claude Code calls onPick and closes popover
    fireEvent.click(within(menu).getByText("Claude Code"));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]?.[0]?.id).toBe("claude");
    expect(document.querySelector(".pop.agent-picker")).toBeNull();
  });

  it("holds the unfiltered height through empty results and preserves search focus on clear", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    const input = screen.getByRole("textbox");
    const list = document.querySelector<HTMLElement>(".ap-list")!;
    const measure = vi.spyOn(list, "offsetHeight", "get").mockReturnValue(212);
    input.focus();
    fireEvent.change(input, { target: { value: "c" } });
    measure.mockReturnValue(64);
    fireEvent.change(input, { target: { value: "no-such-result" } });
    expect(list.style.height).toBe("212px");
    const clear = document.querySelector<HTMLButtonElement>(".ap-clear")!;
    expect(fireEvent.mouseDown(clear)).toBe(false);
    clear.focus();
    fireEvent.click(clear);
    expect(document.activeElement).toBe(input);
    expect(list.style.height).toBe("");
    measure.mockRestore();
  });

  it.each(["touch", "pen"] as const)("keeps the first %s search result neutral until navigation", (lastInput) => {
    const phone = buildDeviceEnvironment("mobile", "web", {
      primaryPointer: "coarse",
      canHover: false,
      lastInput,
      keyboardMode: "virtual",
    });
    const onPick = vi.fn();
    render(
      <DeviceEnvironmentContext.Provider value={phone}>
        <Harness onPick={onPick} />
      </DeviceEnvironmentContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    expect(document.querySelector('.ap-row[aria-checked="true"]')?.textContent).toContain("Codex");
    const search = screen.getByRole("textbox", { name: "搜索 Agent" });
    fireEvent.change(search, { target: { value: "claude" } });
    const result = screen.getByRole("menuitemradio", { name: /Claude Code/ });
    expect(result.getAttribute("aria-checked")).toBe("false");
    expect(result.hasAttribute("data-active")).toBe(false);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.pointerMove(result, { pointerType: lastInput });
    expect(result.hasAttribute("data-active")).toBe(false);
    if (lastInput === "touch") fireEvent.keyDown(search, { key: "ArrowDown" });
    else fireEvent.pointerMove(result, { pointerType: "mouse" });
    expect(result.getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick.mock.calls[0]?.[0]?.id).toBe("claude");
  });

  it("supports search filtering, keyboard navigation skipping disabled rows, and staged Escape", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);

    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    const search = screen.getByRole("textbox", { name: "搜索 Agent" });

    // Filter down to Claude Code
    fireEvent.change(search, { target: { value: "claude" } });
    const rows = document.querySelectorAll(".ap-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Claude Code");

    // First Escape clears the search query without closing the popover
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    expect(document.querySelector(".pop.agent-picker")).not.toBeNull();

    // ArrowDown moves highlight from Codex (0) to Claude Code (1), Enter selects it
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.querySelector('.ap-row[data-active="true"]')?.textContent).toContain("Claude Code");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]?.[0]?.id).toBe("claude");
  });

  it("routes not-installed rows and the footer manage button to Settings › Agents", () => {
    const openSettings = vi.fn();
    render(<Harness openSettings={openSettings} />);

    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    fireEvent.click(screen.getByText("OpenCode"));
    expect(openSettings).toHaveBeenCalledWith("agents");

    openSettings.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "管理 Agents" }));
    expect(openSettings).toHaveBeenCalledWith("agents");
  });

  it("renders a concise locked summary card when executor is fixed on an existing conversation", () => {
    const onPick = vi.fn();
    const openSettings = vi.fn();
    render(<Harness fixed onPick={onPick} openSettings={openSettings} />);

    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    const menu = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    if (!menu) throw new Error("expected locked agent picker menu");
    expect(menu.textContent).toContain("当前 Agent");
    expect(menu.textContent).toContain("Codex");
    expect(menu.textContent).toContain("Agent 创建后不能更换执行器");
    expect(menu.querySelectorAll(".ap-row")).toHaveLength(0);

    fireEvent.click(within(menu).getByRole("button", { name: "管理 Agents" }));
    expect(openSettings).toHaveBeenCalledWith("agents");
  });

  it("orders executors canonically (codex, claude, agy, pi, ...) regardless of input order", () => {
    const unsorted: ExecutorInfo[] = [
      makeExec("ramulus", "Ramulus 内置引擎", "ready", {
        kind: "builtin",
        version: "builtin",
        protocol: "Built-in Direct",
      }),
      makeExec("opencode", "OpenCode", "ready", { version: "2.3.2", protocol: "ACP" }),
      makeExec("cline", "Cline", "ready", { version: "3.0.76", protocol: "ACP" }),
      makeExec("pi", "Pi", "ready", { version: "1.8.0", protocol: "RPC" }),
      makeExec("copilot", "GitHub Copilot CLI", "ready", { version: "1.0.120", protocol: "ACP" }),
      makeExec("claude", "Claude Code", "ready", { version: "2.1.337", protocol: "stream-json" }),
      makeExec("agy", "Antigravity", "ready", { version: "1.0.0", protocol: "ACP" }),
      makeExec("codex", "Codex", "ready", { version: "0.174.0", protocol: "app-server JSON-RPC" }),
      makeExec("grok", "Grok Build", "ready", { version: "1.0.97", protocol: "ACP" }),
    ];
    render(<Harness executors={unsorted} execId="codex" />);

    fireEvent.click(screen.getByRole("button", { name: "执行器：Codex" }));
    const menu = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    if (!menu) throw new Error("expected agent picker menu");

    const rowNames = [...menu.querySelectorAll(".ap-row .ap-row-top b")].map((el) => el.textContent);
    expect(rowNames).toEqual([
      "Codex",
      "Claude Code",
      "Antigravity",
      "Pi",
      "OpenCode",
      "Grok Build",
      "GitHub Copilot CLI",
      "Cline",
    ]);
  });

  it("shows pinned default tag and pins/clears default Agent from the picker footer", () => {
    const onPinDefaultExecutor = vi.fn();
    const { rerender } = render(
      <Harness execId="claude" pinnedDefaultExecutor={null} onPinDefaultExecutor={onPinDefaultExecutor} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "执行器：Claude Code" }));
    const menu = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    if (!menu) throw new Error("expected agent picker menu");
    const pinBtn = within(menu).getByRole("button", { name: /设为默认 Agent/ });
    fireEvent.click(pinBtn);
    expect(onPinDefaultExecutor).toHaveBeenCalledWith("claude");

    rerender(<Harness execId="claude" pinnedDefaultExecutor="claude" onPinDefaultExecutor={onPinDefaultExecutor} />);
    fireEvent.click(screen.getByRole("button", { name: "执行器：Claude Code" }));
    const menu2 = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    if (!menu2) throw new Error("expected agent picker menu");
    expect(menu2.querySelector(".ap-tag.is-def")?.textContent).toBe("默认");
    fireEvent.click(within(menu2).getByRole("button", { name: "取消固定默认" }));
    expect(onPinDefaultExecutor).toHaveBeenLastCalledWith(null);
  });
});
