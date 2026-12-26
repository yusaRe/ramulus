import { createHostStore } from "@ramulus/client";
import type { ExecutorInfo } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { ShellContext } from "../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext } from "../shell/environment.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { ModelChip, type ModelChipProps } from "./ModelPicker.tsx";
import { useEffortShortcut } from "./use-effort-shortcut.ts";
import { useActiveExecutorCatalog, useExecutorInventory } from "./use-executor-catalog.ts";
import { useModelEffortOptions } from "./use-model-effort-options.ts";

afterEach(() => cleanup());

const CODEX_EXEC: ExecutorInfo = {
  id: "codex",
  name: "Codex",
  kind: "external",
  protocol: "app-server JSON-RPC",
  readiness: {
    status: "ready",
    version: "0.172.0",
    binary: "/usr/local/bin/codex",
    message: null,
    loginCommand: "codex login",
    models: [
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen · router",
        efforts: ["minimal", "low", "medium", "high", "ultra"],
        defaultEffort: "medium",
        isDefault: true,
      },
      {
        id: "gpt-5-codex",
        label: "GPT-5-Codex",
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        isDefault: false,
      },
    ],
  },
  capabilities: {
    permissionRequests: true,
    permissionModes: ["ask", "auto", "full"],
    questions: true,
    plans: true,
    cancel: true,
    steer: true,
    resume: true,
    fork: true,
    modelCatalog: true,
  },
};

const SEVEN_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const SEVEN_FULL_LABELS = ["Low", "Medium", "High", "Extra high", "Max", "Ultra", "Persistent"];
const SEVEN_STOP_LABELS = ["Low", "Med", "High", "XHigh", "Max", "Ultra", "Persist"];
const SEVEN_LEVEL_EXEC: ExecutorInfo = {
  ...CODEX_EXEC,
  readiness: {
    ...CODEX_EXEC.readiness,
    models: [{ ...CODEX_EXEC.readiness.models[0]!, efforts: SEVEN_EFFORTS }],
  },
};

function Harness({
  exec = CODEX_EXEC,
  locale = "zh-CN",
  modelId = "gemini-4-hydrogen",
  observed,
  workspaceExec,
  effort = "medium",
  fast,
  pinnedDefault,
  onPinDefault,
  onClearPinnedDefault,
  onPick = () => {},
  modelEffortOptions,
}: {
  exec?: ExecutorInfo;
  locale?: "en" | "zh-CN";
  modelId?: string | null;
  observed?: ModelChipProps["observed"];
  workspaceExec?: ExecutorInfo;
  effort?: string | null;
  fast?: boolean;
  pinnedDefault?: ModelChipProps["pinnedDefault"];
  onPinDefault?: ModelChipProps["onPinDefault"];
  onClearPinnedDefault?: ModelChipProps["onClearPinnedDefault"];
  onPick?: (c: { model?: string | null; effort?: string | null; fast?: boolean }) => void;
  modelEffortOptions?: (
    workspaceId: string,
    executor: string,
    model: string,
  ) => Promise<{
    efforts: string[];
    defaultEffort: string | null;
  }>;
}) {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const client = modelEffortOptions ? { ...fixture, modelEffortOptions } : fixture;
  const store = createHostStore(client);
  if (workspaceExec) {
    // The primary Host can expose the same executor ID with a different model list.
    vi.spyOn(store, "getState").mockReturnValue({ ...store.getState(), executors: [CODEX_EXEC] });
    store.executorsForWorkspace = (id) => (id === "ws-1" ? [workspaceExec] : []);
  }

  function Inner() {
    const overlays = useOverlays();
    return (
      <ShellContext.Provider value={{ overlays } as never}>
        <ModelChip
          exec={exec}
          allowNativeDefault
          workspaceId="ws-1"
          modelId={modelId}
          observed={observed}
          effort={effort}
          {...(fast !== undefined ? { fast } : {})}
          pinnedDefault={pinnedDefault}
          onPinDefault={onPinDefault}
          onClearPinnedDefault={onClearPinnedDefault}
          onPick={onPick}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={createI18n(locale)}>
      <HostProvider store={store}>
        <OverlayProvider>
          <Inner />
        </OverlayProvider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("model cache expiry", () => {
  it("shares passive inventory checks while preserving focus, picker, reconnect, retry and expiry checks", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const check = vi.fn(async () => {});
    const store = createHostStore(client);
    let connected = true;
    const live = {
      ...store,
      client: { ...client, checkExecutorChanges: check },
      getState: () => ({ ...store.getState(), connection: connected ? ("live" as const) : ("reconnecting" as const) }),
    };
    vi.useFakeTimers();
    try {
      const hook = renderHook(
        ({ visible, passive }) => {
          useExecutorInventory(visible, "codex", undefined, passive);
          useExecutorInventory(visible, "claude", undefined, passive);
        },
        {
          initialProps: { visible: true, passive: true },
          wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
        },
      );
      const show = async (visible: boolean, passive = true) => {
        hook.rerender({ visible, passive });
        await Promise.resolve();
      };
      await show(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await show(true);
      expect(check).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event("focus"));
      await show(false);
      expect(check).toHaveBeenCalledTimes(2);
      await show(true, false);
      expect(check).toHaveBeenCalledTimes(3);
      connected = false;
      await show(true);
      connected = true;
      await show(true);
      expect(check).toHaveBeenCalledTimes(4);
      await show(false);
      await vi.advanceTimersByTimeAsync(31_000);
      window.dispatchEvent(new Event("focus"));
      expect(check).toHaveBeenCalledTimes(4);
      check.mockRejectedValueOnce(new Error("offline"));
      await show(true);
      await show(false);
      await show(true);
      expect(check).toHaveBeenCalledTimes(6);
      hook.unmount();
    } finally {
      vi.useRealTimers();
      store.dispose?.();
      client.dispose();
    }
  });

  it("rechecks only the visible selection at its deadline without polling", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const refreshExecutorModels = vi.fn(async () => CODEX_EXEC);
    const live = {
      ...store,
      getState: () => ({ ...store.getState(), connection: "live" as const }),
      refreshExecutorModels,
    };
    vi.useFakeTimers();
    try {
      const exec = { ...CODEX_EXEC, readiness: { ...CODEX_EXEC.readiness, catalogExpiresAt: Date.now() + 1000 } };
      const hook = renderHook((enabled: boolean) => useActiveExecutorCatalog(exec, enabled), {
        initialProps: true,
        wrapper: ({ children }) => <HostProvider store={live}>{children}</HostProvider>,
      });
      hook.rerender(false);
      await act(() => vi.advanceTimersByTimeAsync(500));
      hook.rerender(true);
      await act(() => vi.advanceTimersByTimeAsync(499));
      expect(refreshExecutorModels).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(refreshExecutorModels).toHaveBeenCalledWith("codex", undefined, "auto");
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(refreshExecutorModels).toHaveBeenCalledTimes(1);
      hook.unmount();
    } finally {
      vi.useRealTimers();
      store.dispose?.();
      client.dispose();
    }
  });

  it("shows yesterday's dynamic tiers while the daily lookup is pending", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const initial = { efforts: ["low", "high"], defaultEffort: "low" };
    const latest = { efforts: ["low", "medium", "high"], defaultEffort: "medium" };
    let resolve!: (value: typeof latest) => void;
    const promise = new Promise<typeof latest>((done) => {
      resolve = done;
    });
    const read = vi.fn().mockResolvedValueOnce(initial).mockReturnValue(promise);
    const store = createHostStore({ ...client, modelEffortOptions: read });
    const open = () =>
      renderHook(() => useModelEffortOptions("ws", "opencode", "m1"), {
        wrapper: ({ children }) => <HostProvider store={store}>{children}</HostProvider>,
      });
    vi.useFakeTimers();
    try {
      const first = open();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(first.result.current.data).toEqual(initial);
      first.unmount();
      vi.advanceTimersByTime(24 * 60 * 60_000 - 1);
      const fresh = open();
      expect(read).toHaveBeenCalledTimes(1);
      fresh.unmount();
      vi.advanceTimersByTime(1);
      const stale = open();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(read).toHaveBeenCalledTimes(2);
      expect(stale.result.current.data).toEqual(initial);
      await act(async () => {
        resolve(latest);
      });
      expect(stale.result.current.data).toEqual(latest);
      stale.unmount();
    } finally {
      vi.useRealTimers();
      store.dispose?.();
      client.dispose();
    }
  });
});

describe("<ModelChip> & ModelPopover", () => {
  it("uses the workspace catalog name and selected effort even when the runtime reports only an ID", () => {
    const id = "gpt-6.3-astra";
    const label = "GPT-6.3 Astra · router";
    const exec = {
      ...SEVEN_LEVEL_EXEC,
      readiness: {
        ...SEVEN_LEVEL_EXEC.readiness,
        models: [{ id, label, efforts: SEVEN_EFFORTS, defaultEffort: "medium", isDefault: false }],
      },
    };
    render(
      <Harness locale="en" exec={exec} workspaceExec={exec} modelId={id} observed={{ model: id, effort: null }} />,
    );
    const chip = document.querySelector(".chip.model")!;
    expect(chip.querySelector(".mn")?.textContent).toBe(label);
    expect(chip.querySelector(".ef-txt")?.textContent).toBe("Medium");
    fireEvent.click(chip);
    expect(document.querySelector(".mv-trigger-name")?.textContent).toBe(label);
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("Medium");
  });

  it("keeps the model and tier controls without a native badge on an implicit selection", () => {
    render(<Harness modelId={null} effort={null} />);
    const chip = document.querySelector(".chip.model")!;
    expect(chip.getAttribute("aria-label")).not.toContain("原生");
    fireEvent.click(chip);
    expect(document.querySelector(".mv-trigger-sub")?.textContent).toContain("Codex");
    expect(document.querySelector(".mv-trigger-sub .mv-def-pill")).toBeNull();
    expect(screen.getByText("切换模型")).toBeTruthy();
    expect(screen.getByText("默认档位")).toBeTruthy();
    fireEvent.click(document.querySelector(".mv-trigger")!);
    expect(screen.queryByRole("button", { name: "使用 Agent 默认模型" })).toBeNull();
    expect(screen.getAllByRole("menuitemradio", { checked: true })).toHaveLength(1);
  });

  it("returns to native even with a populated catalog and keeps raw defaults for Fast", () => {
    const onPick = vi.fn();
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, fastTier: true } };
    render(<Harness locale="en" exec={exec} effort={null} fast={false} onPick={onPick} />);
    fireEvent.click(document.querySelector(".chip.model")!);
    fireEvent.click(document.querySelector(".effort-fast")!);
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: null, fast: true });
    fireEvent.click(document.querySelector(".mv-trigger")!);
    const reset = screen.getByRole("button", { name: "Use Agent default" });
    expect(reset.closest(".mv-head")).not.toBeNull();
    expect(reset.hasAttribute("aria-pressed")).toBe(false);
    expect(screen.queryByText("Use Agent default")).toBeNull();
    fireEvent.click(reset);
    expect(onPick).toHaveBeenLastCalledWith({ model: null, effort: null, fast: false });
  });

  it("keeps the selected model, effort and Fast visible when the runtime differs", () => {
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, fastTier: true } };
    const { container } = render(
      <Harness locale="en" exec={exec} fast observed={{ model: "route/observed", effort: "high" }} />,
    );
    const chip = container.querySelector(".chip.model")!;
    expect(chip.textContent).toContain("Gemini 4 Hydrogen");
    expect(chip.textContent).toContain("Medium");
    expect(chip.getAttribute("data-fast")).toBe("true");
    expect(chip.getAttribute("aria-label")).toContain("Runtime · route/observed · High");
    fireEvent.click(chip);
    fireEvent.click(document.querySelector(".mv-trigger")!);
    fireEvent.click(screen.getByText("GPT-5-Codex"));
    expect(document.querySelector(".mv-trigger-name")?.textContent).toBe("GPT-5-Codex");
  });

  it("tracks fractional pointer positions and rolls back both readouts on cancel", () => {
    const onPick = vi.fn();
    render(<Harness locale="en" onPick={onPick} />);
    const chip = document.querySelector(".chip.model")!;
    fireEvent.click(chip);
    const range = screen.getByRole("slider");
    const slider = range.parentElement!;
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 220, 20));
    fireEvent.pointerDown(range, { pointerId: 7, clientX: 110 });
    for (const [clientX, label] of [
      [155, "High"],
      [210, "Ultra"],
      [65, "Low"],
    ] as const) {
      fireEvent.pointerMove(window, { pointerId: 7, clientX });
      expect(slider.style.getPropertyValue("--p")).toBe(String((clientX - 10) / 200));
      expect(range.getAttribute("aria-valuetext")).toBe(label);
      expect(chip.textContent).toContain(label);
    }
    fireEvent.pointerUp(window, { pointerId: 8 });
    expect(chip.textContent).toContain("Low");
    fireEvent.pointerCancel(window, { pointerId: 7 });
    expect(chip.textContent).toContain("Medium");
    expect(range.getAttribute("aria-valuetext")).toBe("Medium");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("drops late shortcut reads after switching conversations and skips single-level models", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const levels = { efforts: ["low", "high"], defaultEffort: "low" };
    let finish!: (options: typeof levels) => void;
    const delayed = new Promise<typeof levels>((resolve) => {
      finish = resolve;
    });
    const read = vi.fn(() => delayed);
    const store = createHostStore({ ...client, modelEffortOptions: read });
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, modelEffortOptions: true } };
    const apply = vi.fn(async () => null);
    const model = { ...CODEX_EXEC.readiness.models[0]!, efforts: [], defaultEffort: null };
    const hook = renderHook(
      ({ target, efforts }: { target: string; efforts: string[] }) =>
        useEffortShortcut(target, "ws", exec, { model: { ...model, efforts }, modelId: model.id, effort: null }, apply),
      {
        initialProps: { target: "first", efforts: [] as string[] },
        wrapper: ({ children }) => (
          <I18nProvider i18n={createI18n("en")}>
            <HostProvider store={store}>
              <ShellContext.Provider value={{ overlays: { toast: vi.fn() } } as never}>
                {children}
              </ShellContext.Provider>
            </HostProvider>
          </I18nProvider>
        ),
      },
    );
    try {
      expect(hook.result.current.handle(new KeyboardEvent("keydown"))).toBe(true);
      hook.rerender({ target: "second", efforts: [] });
      await act(async () => {
        finish(levels);
        await delayed;
      });
      hook.rerender({ target: "third", efforts: ["medium"] });
      expect(hook.result.current.handle(new KeyboardEvent("keydown"))).toBe(false);
      expect(hook.result.current.hint).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      hook.unmount();
      store.dispose?.();
      client.dispose();
    }
  });

  it("renders tier-tagged trigger chip, switches efforts via stops, and resets to default", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);

    const trigger = screen.getByRole("button", { name: /Gemini 4 Hydrogen/ });
    expect(trigger.dataset.effortTier).toBe("medium");

    fireEvent.click(trigger);

    // Effort panel opens at medium (default) with disabled Fast slot and default tag
    expect(document.querySelector(".effort-panel")?.getAttribute("data-tier")).toBe("medium");
    expect(screen.getByText("默认档位")).toBeTruthy();
    const fastBtn = screen.getByRole("button", { name: "Fast 档位" }) as HTMLButtonElement;
    expect(fastBtn.disabled).toBe(true);

    // Clicking the Ultra stop updates tier to "max" and emits onPick
    fireEvent.click(screen.getByRole("button", { name: "Ultra" }));
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "ultra" });
    expect(document.querySelector(".effort-panel")?.getAttribute("data-tier")).toBe("max");

    // Reset button restores native defaultEffort ("medium")
    fireEvent.click(screen.getByRole("button", { name: "重置为默认" }));
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "medium" });
    expect(document.querySelector(".effort-panel")?.getAttribute("data-tier")).toBe("medium");
  });

  it("compacts long stop labels on 7-level scales while preserving full live badge, tooltip, and accessible names", () => {
    const onPick = vi.fn();
    render(<Harness exec={SEVEN_LEVEL_EXEC} locale="en" onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));

    const control = document.querySelector(".effort-control");
    expect(control?.getAttribute("data-dense")).toBe("true");
    const slider = screen.getByRole("slider", { name: "Reasoning effort" }) as HTMLInputElement;
    const stops = screen.getByRole("group", { name: "Reasoning effort" }).querySelectorAll("button");
    const badge = () => document.querySelector(".effort-section-head .effort-badge-val")?.textContent;
    expect(Array.from(stops, (button) => button.textContent)).toEqual(SEVEN_STOP_LABELS);
    expect(slider.max).toBe("6");
    stops.forEach((button, index) => {
      const fullLabel = SEVEN_FULL_LABELS[index]!;
      fireEvent.click(button);
      expect(slider.valueAsNumber).toBe(index);
      expect(slider.getAttribute("aria-valuetext")).toBe(fullLabel);
      expect(badge()).toBe(fullLabel);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      if (SEVEN_STOP_LABELS[index] !== fullLabel) {
        expect(button.getAttribute("aria-label")).toBe(fullLabel);
        expect(button.getAttribute("data-shortened")).toBe("true");
      } else {
        expect(button.getAttribute("aria-label")).toBeNull();
      }
      expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: SEVEN_EFFORTS[index] });
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(slider.value).toBe("1");
    expect(badge()).toBe("Medium");
    expect(stops[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(stops[6]?.getAttribute("aria-pressed")).toBe("false");
  });

  it("preserves full stop labels on compact 4-level scales without unnecessary abbreviation", () => {
    const fourExec: ExecutorInfo = {
      ...CODEX_EXEC,
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [{ ...CODEX_EXEC.readiness.models[0]!, efforts: ["low", "medium", "high", "xhigh"] }],
      },
    };
    render(<Harness exec={fourExec} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));

    expect(document.querySelector(".effort-control")?.getAttribute("data-dense")).toBeNull();
    const stops = screen.getByRole("group", { name: "Reasoning effort" }).querySelectorAll("button");
    expect(Array.from(stops, (button) => button.textContent)).toEqual(["Low", "Medium", "High", "Extra high"]);
  });

  it("shows only the live effort on phones and commits a swipe once on release", () => {
    const phone = buildDeviceEnvironment("mobile", "web", {
      primaryPointer: "coarse",
      canHover: false,
      lastInput: "touch",
      keyboardMode: "virtual",
    });
    const onPick = vi.fn();
    render(
      <DeviceEnvironmentContext.Provider value={phone}>
        <Harness exec={SEVEN_LEVEL_EXEC} locale="en" onPick={onPick} />
      </DeviceEnvironmentContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    const slider = screen.getByRole("slider", { name: "Reasoning effort" });
    const current = () => document.querySelector(".effort-section-head .effort-badge-val");
    expect(screen.queryByRole("group", { name: "Reasoning effort" })).toBeNull();
    expect(document.querySelectorAll(".effort-dots i")).toHaveLength(7);
    expect(current()?.textContent).toBe("Medium");

    fireEvent.pointerDown(slider);
    for (const [index, label] of SEVEN_FULL_LABELS.entries()) {
      fireEvent.change(slider, { target: { value: String(index) } });
      expect(current()?.textContent).toBe(label);
      expect(current()?.getAttribute("data-dir")).toBe("none");
      expect(slider.getAttribute("aria-valuetext")).toBe(label);
    }
    expect(document.querySelector(".effort-ripple, .effort-sparks")).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith({ model: "gemini-4-hydrogen", effort: "persistent" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(current()?.textContent).toBe("Medium");
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "medium" });
  });

  it("holds the unfiltered height through empty results and preserves search focus on clear", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    fireEvent.click(screen.getByTitle("Gemini 4 Hydrogen · router"));
    const input = screen.getByRole("textbox");
    const list = document.querySelector<HTMLElement>(".mv-list")!;
    const measure = vi.spyOn(list, "offsetHeight", "get").mockReturnValue(212);
    input.focus();
    fireEvent.change(input, { target: { value: "c" } });
    measure.mockReturnValue(64);
    fireEvent.change(input, { target: { value: "no-such-result" } });
    expect(list.style.height).toBe("212px");
    const clear = document.querySelector<HTMLButtonElement>(".mv-clear")!;
    expect(fireEvent.mouseDown(clear)).toBe(false);
    clear.focus();
    fireEvent.click(clear);
    expect(document.activeElement).toBe(input);
    expect(list.style.height).toBe("");
    measure.mockRestore();
  });

  it("supports searchable, keyboard-navigable model browsing and Escape back to effort", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);

    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    fireEvent.click(screen.getByTitle("Gemini 4 Hydrogen · router"));

    const search = screen.getByRole("textbox", { name: "搜索模型" });
    fireEvent.change(search, { target: { value: "GPT-5" } });
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);

    // Escape clears search first without leaving browse view
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);

    // ArrowDown + Enter picks the second model and returns to effort view
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenLastCalledWith({ model: "gpt-5-codex", effort: "medium" });
    expect(document.querySelector('.model-view[data-view="effort"]')).toBeTruthy();
  });

  it("wires the Fast lightning toggle inside effort view without losing state across interactions", () => {
    const onPick = vi.fn();
    const fastExec: ExecutorInfo = {
      ...CODEX_EXEC,
      capabilities: { ...CODEX_EXEC.capabilities, fastTier: true },
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          ...CODEX_EXEC.readiness.models,
          {
            id: "legacy-slow",
            label: "Legacy Slow",
            efforts: ["low", "high"],
            defaultEffort: "low",
            supportsFast: false,
            isDefault: false,
          },
        ],
      },
    };
    render(<Harness exec={fastExec} fast={true} onPick={onPick} />);

    const trigger = screen.getByRole("button", { name: /Gemini 4 Hydrogen/ });
    expect(trigger.dataset.fast).toBe("true");
    expect(trigger.dataset.tip).toContain("Fast");

    fireEvent.click(trigger);
    const fastBtn = screen.getByRole("button", { name: "Fast 档位" }) as HTMLButtonElement;
    expect(fastBtn.disabled).toBe(false);
    expect(fastBtn.getAttribute("aria-pressed")).toBe("true");

    // Toggle off and back on inside the same open popover
    fireEvent.click(fastBtn);
    expect(fastBtn.getAttribute("aria-pressed")).toBe("false");
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "medium", fast: false });

    fireEvent.click(fastBtn);
    expect(fastBtn.getAttribute("aria-pressed")).toBe("true");
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "medium", fast: true });

    // Changing effort while popover stays open preserves fast: true
    fireEvent.click(screen.getByRole("button", { name: "高" }));
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "high", fast: true });

    // Switching to a model that explicitly sets supportsFast: false disables Fast and emits fast: false
    fireEvent.click(screen.getByTitle("Gemini 4 Hydrogen · router"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Legacy Slow/ }));
    expect(onPick).toHaveBeenLastCalledWith({ model: "legacy-slow", effort: "high", fast: false });
    const nextFastBtn = screen.getByRole("button", { name: "Fast 档位" }) as HTMLButtonElement;
    expect(nextFastBtn.disabled).toBe(true);
    expect(nextFastBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("retains the confirmed label through a compact snapshot but never across selections", () => {
    const compact = { ...CODEX_EXEC, readiness: { ...CODEX_EXEC.readiness, models: [], modelsOmitted: true } };
    const chip = (exec: ExecutorInfo, id: string) => (
      <ModelChip exec={exec} workspaceId="ws" modelId={id} effort="medium" onPick={vi.fn()} />
    );
    const { rerender, container } = render(chip(CODEX_EXEC, "gpt-5-codex"), {
      wrapper: ({ children }) => (
        <I18nProvider i18n={createI18n("en")}>
          <OverlayProvider>{children}</OverlayProvider>
        </I18nProvider>
      ),
    });
    const label = () => container.querySelector(".mn")?.textContent;
    rerender(chip(compact, "gpt-5-codex"));
    expect(label()).toBe("GPT-5-Codex");
    expect(container.querySelector(".loading-dots")).toBeNull();
    rerender(chip(compact, "auto/private-id"));
    expect(container.querySelector('.model[aria-busy="true"] .loading-dots')).toBeTruthy();
    expect(container.querySelector(".model")?.getAttribute("aria-label")).toContain("Checking…");
    expect(container.textContent).not.toContain("Checking…");
    rerender(chip(CODEX_EXEC, "gemini-4-hydrogen"));
    expect(container.querySelector(".loading-dots")).toBeNull();
    expect(label()).toBe("Gemini 4 Hydrogen · router");
  });

  it("keeps speed out of the reasoning label for legacy combined effort tokens", () => {
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, fastTier: true } };
    render(<Harness exec={exec} locale="en" modelId="uncached" effort="high-priority" fast />);
    const trigger = screen.getByRole("button", { name: /Unknown/ });
    expect(trigger.querySelector(".ef-txt")?.textContent).toBe("High");
    expect(trigger.querySelectorAll('svg[data-ic="bolt"]')).toHaveLength(1);
  });

  it("only shows the lightning toggle when an older Host still advertises speed aliases", () => {
    const onPick = vi.fn();
    const cached = { ...CODEX_EXEC.readiness.models[0]!, supportsFast: true, serviceTiers: ["priority", "fast"] };
    const exec = {
      ...CODEX_EXEC,
      capabilities: { ...CODEX_EXEC.capabilities, fastTier: true },
      readiness: { ...CODEX_EXEC.readiness, models: [cached] },
    };
    render(<Harness exec={exec} locale="en" fast={false} onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    expect(screen.queryByRole("button", { name: /^(priority|fast)$/i })).toBeNull();
    const bolt = screen.getByRole("button", { name: "Fast tier" });
    fireEvent.click(bolt);
    fireEvent.click(bolt);
    expect(onPick.mock.calls).toEqual([
      [{ model: cached.id, effort: "medium", fast: true }],
      [{ model: cached.id, effort: "medium", fast: false }],
    ]);
  });

  it("keeps Fast and pin as named icon buttons while reset changes only the reasoning level", () => {
    const onPinDefault = vi.fn();
    const onClearPinnedDefault = vi.fn();
    const onPick = vi.fn();
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, fastTier: true } };
    const props = { exec, onPinDefault, onClearPinnedDefault, onPick, fast: false };
    const { rerender } = render(<Harness {...props} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    const model = screen.getByTitle("Gemini 4 Hydrogen · router");
    const card = model.closest(".mv-selection");
    const pin = screen.getByRole("button", { name: "Pin as default for Codex" });
    const fast = screen.getByRole("button", { name: "Fast tier" });
    expect(fast.textContent).toBe("");
    expect(fast.querySelector('svg[data-ic="bolt"]')).toBeTruthy();
    expect(pin.textContent).toBe("");
    expect(pin.querySelector('svg[data-ic="pin"]')).toBeTruthy();
    expect(card?.contains(pin)).toBe(true);
    expect(card?.contains(fast)).toBe(true);
    expect(model.contains(pin)).toBe(false);
    expect(model.contains(fast)).toBe(false);
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(fast);
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    const reset = screen.getByRole("button", { name: "Reset to default" });
    expect(reset.closest(".effort-section-head")).toBeTruthy();
    fireEvent.click(reset);
    expect(onPick).toHaveBeenLastCalledWith({ model: "gemini-4-hydrogen", effort: "medium", fast: true });
    expect(fast.getAttribute("aria-pressed")).toBe("true");
    expect(fast.textContent).toBe("");
    expect(onPinDefault).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    fireEvent.click(pin);
    const saved = { model: "gemini-4-hydrogen", effort: "high", fast: true };
    expect(onPinDefault).toHaveBeenCalledWith(saved);
    rerender(<Harness {...props} fast effort="high" locale="en" pinnedDefault={saved} />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    const clear = screen.getByRole("button", { name: "Clear pinned model default" });
    expect(clear.getAttribute("aria-pressed")).toBe("true");
    expect(clear.textContent).toBe("");
    expect(clear.querySelector('svg[data-ic="pin"]')).toBeTruthy();
    fireEvent.click(clear);
    expect(onClearPinnedDefault).toHaveBeenCalledOnce();
    expect(onPinDefault).toHaveBeenCalledOnce();
  });

  it("keeps Fast beside the current model in the browser when the model has no effort stops", () => {
    const onPick = vi.fn();
    const noEffortExec: ExecutorInfo = {
      ...CODEX_EXEC,
      capabilities: { ...CODEX_EXEC.capabilities, fastTier: true },
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          {
            id: "codex/gpt-6-luna",
            label: "codex/gpt-6-luna",
            efforts: [],
            defaultEffort: null,
            isDefault: true,
          },
          {
            id: "gpt-5-codex",
            label: "GPT-5-Codex",
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
            isDefault: false,
          },
        ],
      },
    };
    render(<Harness exec={noEffortExec} modelId="codex/gpt-6-luna" effort={null} fast={false} onPick={onPick} />);

    const trigger = screen.getByRole("button", { name: /codex\/gpt-6-luna/ });
    expect(trigger.dataset.fast).toBeUndefined();

    fireEvent.click(trigger);
    expect(document.querySelector('.model-view[data-view="browse"]')).toBeTruthy();

    const fastBtn = screen.getByRole("button", { name: "Fast 档位" }) as HTMLButtonElement;
    expect(fastBtn.closest(".mv-selection")?.querySelector(".mv-trigger-name")?.textContent).toBe("codex/gpt-6-luna");
    expect(fastBtn.disabled).toBe(false);
    expect(fastBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(fastBtn);
    expect(fastBtn.getAttribute("aria-pressed")).toBe("true");
    expect(onPick).toHaveBeenLastCalledWith({ model: "codex/gpt-6-luna", effort: null, fast: true });
  });

  it("shows loading skeleton and retryable error for unprobed dynamic effort models, while rendering prewarmed dynamic models immediately without live fetches", async () => {
    const unprobedExec: ExecutorInfo = {
      ...CODEX_EXEC,
      id: "opencode",
      name: "OpenCode",
      capabilities: { ...CODEX_EXEC.capabilities, modelEffortOptions: true },
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen · router",
            efforts: [],
            defaultEffort: null,
            isDefault: true,
          },
          {
            id: "prewarmed-model",
            label: "Prewarmed Model",
            efforts: ["default", "low", "high", "high-fast"],
            defaultEffort: "default",
            isDefault: false,
          },
          {
            id: "verified-no-effort",
            label: "Verified No Effort",
            efforts: [],
            defaultEffort: null,
            effortsKnown: true,
            isDefault: false,
          },
        ],
      },
    };
    let attempt = 0;
    const modelEffortOptions = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("catalog offline");
      return { efforts: ["low", "high"], defaultEffort: "low" };
    });

    const { unmount } = render(<Harness exec={unprobedExec} effort={null} modelEffortOptions={modelEffortOptions} />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));

    expect(await screen.findByText("catalog offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "高" })).toBeTruthy());
    expect(modelEffortOptions).toHaveBeenCalledTimes(2);
    unmount();

    // Older catalogs may include speed variants alongside their base effort.
    modelEffortOptions.mockClear();
    render(
      <Harness
        exec={unprobedExec}
        modelId="prewarmed-model"
        effort="default"
        modelEffortOptions={modelEffortOptions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Prewarmed Model/ }));
    expect(screen.getByRole("button", { name: "默认" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "高" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "高 Fast" })).toBeNull();
    expect(document.querySelectorAll(".effort-dots i")).toHaveLength(3);
    expect(modelEffortOptions).not.toHaveBeenCalled();
  });

  it("previews smoothly while dragging the range slider and commits once on pointer release", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);

    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    const range = screen.getByRole("slider", { name: "推理强度" }) as HTMLInputElement;

    fireEvent.pointerDown(range);
    fireEvent.change(range, { target: { value: "3" } });
    fireEvent.change(range, { target: { value: "4" } });
    fireEvent.change(range, { target: { value: "3" } });
    fireEvent.change(range, { target: { value: "4" } });
    expect(onPick).not.toHaveBeenCalled();
    expect(document.querySelector(".effort-panel")?.getAttribute("data-tier")).toBe("max");

    fireEvent.pointerUp(window);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith({ model: "gemini-4-hydrogen", effort: "ultra" });
  });

  it("displays the concrete resolved model name for default aliases across chip, effort header and browser", () => {
    const claudeExec: ExecutorInfo = {
      ...CODEX_EXEC,
      id: "claude",
      name: "Claude Code",
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          {
            id: "default",
            label: "Opus 5.5",
            resolvedModel: "auto/claude-opus-5-5",
            efforts: ["low", "medium", "high", "xhigh", "max"],
            defaultEffort: null,
            isDefault: true,
          },
          {
            id: "legacy-default",
            label: "Default (recommended)",
            resolvedModel: "auto/claude-fable-5-2",
            efforts: ["low", "high"],
            defaultEffort: null,
            isDefault: false,
          },
        ],
      },
    };
    render(<Harness exec={claudeExec} modelId="default" effort="max" />);

    const chip = screen.getByRole("button", { name: /Opus 5\.5/ });
    expect(chip.textContent).toContain("Opus 5.5");
    expect(chip.textContent).not.toContain("Default (recommended)");

    fireEvent.click(chip);
    const modelHeader = screen.getByTitle("Opus 5.5 (auto/claude-opus-5-5)");
    expect(modelHeader.textContent).toContain("Opus 5.5");
    expect(modelHeader.textContent).toContain("默认");

    fireEvent.click(modelHeader);
    expect(screen.getByText("default · auto/claude-opus-5-5")).toBeTruthy();
    expect(screen.getByText("auto/claude-fable-5-2")).toBeTruthy();

    const search = screen.getByRole("textbox", { name: "搜索模型" });
    fireEvent.change(search, { target: { value: "auto/claude-opus" } });
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
  });

  it("exposes compact effort data-short for verbose English tiers while preserving full accessible name", () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const exec: ExecutorInfo = {
      ...CODEX_EXEC,
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            efforts: ["minimal", "low", "medium", "high", "xhigh"],
            defaultEffort: "medium",
            isDefault: true,
          },
        ],
      },
    };
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <OverlayProvider>
            <ModelChip exec={exec} workspaceId="ws-1" modelId="gemini-4-neon" effort="xhigh" onPick={() => {}} />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>,
    );

    const trigger = screen.getByRole("button", { name: /Gemini 4 Neon.*Extra high/ });
    const ef = trigger.querySelector(".ef");
    expect(ef?.getAttribute("data-short")).toBe("XHigh");
    expect(ef?.querySelector(".ef-txt")?.textContent).toBe("Extra high");
  });

  it("shows empty effort note when a dynamic-effort model reports fewer than 2 effort stops", async () => {
    const dynamicExec: ExecutorInfo = {
      ...CODEX_EXEC,
      id: "qoder",
      name: "Qoder",
      capabilities: { ...CODEX_EXEC.capabilities, modelEffortOptions: true },
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [
          {
            id: "magpie/claude/claude-haiku-4-5",
            label: "Claude Haiku 4.5",
            efforts: [],
            defaultEffort: null,
            isDefault: false,
          },
        ],
      },
    };
    const modelEffortOptions = vi.fn(async () => ({ efforts: ["medium"], defaultEffort: "medium" }));
    render(
      <Harness
        exec={dynamicExec}
        modelId="magpie/claude/claude-haiku-4-5"
        effort={null}
        modelEffortOptions={modelEffortOptions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Claude Haiku 4\.5/ }));
    expect(await screen.findByText("此模型没有可调的推理档位。")).toBeTruthy();
  });

  it.each([
    ["rechecking", "正在核对", "status"],
    ["failed", "刷新失败", "alert"],
    ["empty", "未返回模型", "status"],
    ["reduced", "模型减少", "status"],
  ] as const)("shows %s with the previous verification date and keeps the list searchable", (reason, label, role) => {
    const exec = {
      ...CODEX_EXEC,
      id: "stale",
      readiness: {
        ...CODEX_EXEC.readiness,
        catalogFallback: { reason, verifiedAt: new Date(2026, 4, 6, 14, 12).valueOf() },
      },
    };
    render(<Harness exec={exec} />);
    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    fireEvent.click(screen.getByText("切换模型"));
    const message = screen.getByRole(role).textContent;
    expect(message).toContain(label);
    expect(message).toContain("14:12");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "GPT" } });
    expect(screen.getByText("GPT-5-Codex", { selector: "b" })).toBeTruthy();
  });

  it("leaves a remembered model alone until the user chooses the native default while empty", () => {
    const exec = {
      ...CODEX_EXEC,
      capabilities: { ...CODEX_EXEC.capabilities, modelEffortOptions: true, fastTier: true },
      readiness: { ...CODEX_EXEC.readiness, models: [] },
    };
    const onPick = vi.fn();
    const modelEffortOptions = vi.fn();
    render(
      <Harness
        exec={exec}
        modelId="remembered"
        effort="high"
        fast
        onPick={onPick}
        modelEffortOptions={modelEffortOptions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /未知/ }));
    expect(modelEffortOptions).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "使用 Agent 默认模型" }));
    expect(onPick).toHaveBeenCalledWith({ model: null, effort: null, fast: false });
  });

  it("restores an empty open catalog and keeps the query without committing a model change", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const empty = { ...CODEX_EXEC, readiness: { ...CODEX_EXEC.readiness, models: [] } };
    const snapshot = await client.snapshot();
    let complete!: (value: ExecutorInfo) => void;
    const refreshExecutor = vi.fn(
      () =>
        new Promise<ExecutorInfo>((resolve) => {
          complete = resolve;
        }),
    );
    const store = createHostStore({
      ...client,
      snapshot: async () => ({ ...snapshot, executors: [empty] }),
      refreshExecutor,
    });
    const onPick = vi.fn();
    store.start();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      render(
        <I18nProvider i18n={createI18n("en")}>
          <HostProvider store={store}>
            <OverlayProvider>
              <ModelChip exec={empty} workspaceId="ws-1" modelId={null} effort={null} onPick={onPick} />
              <OverlayLayer />
            </OverlayProvider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /Default/i }));
      await waitFor(() =>
        expect(refreshExecutor).toHaveBeenCalledWith("codex", undefined, expect.any(Function), "auto"),
      );
      const search = screen.getByRole("textbox") as HTMLInputElement;
      fireEvent.change(search, { target: { value: "gpt" } });
      expect(screen.getByRole("radiogroup").getAttribute("aria-busy")).toBe("true");
      complete(CODEX_EXEC);
      expect(await screen.findByRole("menuitemradio", { name: /GPT-5-Codex/ })).toBeTruthy();
      expect(search.value).toBe("gpt");
      expect(refreshExecutor).toHaveBeenCalledTimes(1);
      expect(onPick).not.toHaveBeenCalled();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("positions the selection on entry and clearing search, but not when a refresh reorders it", async () => {
    const reordered = {
      ...CODEX_EXEC,
      readiness: { ...CODEX_EXEC.readiness, models: [...CODEX_EXEC.readiness.models].reverse() },
    };
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(
      { ...client, refreshExecutor: async () => reordered },
      { cachedTree: { ...(await client.snapshot()), executors: [CODEX_EXEC] } },
    );
    const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      render(
        <I18nProvider i18n={createI18n("en")}>
          <HostProvider store={store}>
            <OverlayProvider>
              <ModelChip
                exec={CODEX_EXEC}
                workspaceId="ws-1"
                modelId="gpt-5-codex"
                effort="medium"
                initialView="browse"
                onPick={vi.fn()}
              />
              <OverlayLayer />
            </OverlayProvider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /GPT-5-Codex/ }));
      expect(reveal).toHaveBeenCalledTimes(1);
      const search = screen.getByRole("textbox");
      const list = screen.getByRole("radiogroup");
      fireEvent.change(search, { target: { value: "GPT" } });
      fireEvent.change(search, { target: { value: "" } });
      expect(reveal).toHaveBeenCalledTimes(2);
      list.scrollTop = 420;
      fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
      await waitFor(() => expect(list.firstElementChild?.getAttribute("aria-checked")).toBe("true"));
      expect(list.scrollTop).toBe(420);
    } finally {
      reveal.mockRestore();
      store.dispose?.();
    }
  });

  it("keeps the search and selection through a failed refresh and a same-size retry", async () => {
    const updated = {
      ...CODEX_EXEC,
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [CODEX_EXEC.readiness.models[0]!, { ...CODEX_EXEC.readiness.models[1]!, label: "GPT replacement" }],
      },
    };
    const refreshExecutor = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(updated);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(
      { ...client, refreshExecutor },
      {
        cachedTree: { ...(await client.snapshot()), executors: [CODEX_EXEC] },
      },
    );
    const onPick = vi.fn();
    const view = render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <OverlayProvider>
            <ModelChip
              exec={CODEX_EXEC}
              workspaceId="ws-1"
              modelId="gpt-5-codex"
              effort="medium"
              initialView="browse"
              onPick={onPick}
            />
            <OverlayLayer />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>,
    );
    try {
      fireEvent.click(screen.getByRole("button", { name: /GPT-5-Codex/ }));
      const search = screen.getByRole("textbox") as HTMLInputElement;
      fireEvent.change(search, { target: { value: "GPT" } });
      const refresh = screen.getByRole("button", { name: "Refresh models" }) as HTMLButtonElement;
      fireEvent.click(refresh);
      expect(refresh.disabled).toBe(true);
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(screen.getByText("GPT-5-Codex", { selector: "b" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("GPT replacement");
      expect(refreshExecutor).toHaveBeenCalledTimes(2);
      expect(refreshExecutor).toHaveBeenLastCalledWith("codex", undefined, expect.any(Function), "manual");
      expect(search.value).toBe("GPT");
      expect(screen.getByRole("menuitemradio").getAttribute("aria-checked")).toBe("true");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(onPick).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.dispose?.();
    }
  });

  it("refreshes the selected dynamic tiers explicitly and keeps the previous list on failure", async () => {
    const exec = { ...CODEX_EXEC, capabilities: { ...CODEX_EXEC.capabilities, modelEffortOptions: true } };
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValue({ efforts: ["low", "xhigh"], defaultEffort: "low" });
    const store = createHostStore(
      {
        ...fixture,
        refreshExecutor: async () => ({ ...exec, readiness: { ...exec.readiness, modelRevision: "v2" } }),
        modelEffortOptions: read,
      },
      { cachedTree: { ...(await fixture.snapshot()), executors: [exec] } },
    );
    const view = render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <OverlayProvider>
            <ModelChip
              exec={exec}
              workspaceId="ws-1"
              modelId="gpt-5-codex"
              effort="medium"
              initialView="browse"
              onPick={vi.fn()}
            />
            <OverlayLayer />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>,
    );
    try {
      fireEvent.click(screen.getByRole("button", { name: /GPT-5-Codex/ }));
      expect(read).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
      await screen.findByRole("alert");
      expect(screen.getByText("GPT-5-Codex", { selector: "b" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(read).toHaveBeenLastCalledWith("ws-1", "codex", "gpt-5-codex", expect.anything(), true);
      fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
      await waitFor(() => expect(document.querySelectorAll(".effort-stop")).toHaveLength(2));
    } finally {
      view.unmount();
      store.dispose?.();
    }
  });

  it("lazily calls ensureExecutorModels when opening a compact executor popover and displays total modelCount", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(fixture);
    const compactExec: ExecutorInfo = {
      ...CODEX_EXEC,
      id: "codex-compact",
      name: "Codex Compact",
      readiness: {
        ...CODEX_EXEC.readiness,
        models: [CODEX_EXEC.readiness.models[0]!],
        modelsOmitted: true,
        modelCount: 12,
      },
    };
    const ensureSpy = vi.fn(async () => {});
    const fakeStore = {
      ...store,
      getState: () => ({ ...store.getState(), connection: "live" as const, executors: [compactExec] }),
      ensureExecutorModels: ensureSpy,
    };

    render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <HostProvider store={fakeStore}>
          <OverlayProvider>
            <ModelChip
              exec={compactExec}
              workspaceId="ws-1"
              modelId={compactExec.readiness.models[0]!.id}
              effort="medium"
              onPick={() => {}}
            />
            <OverlayLayer />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Gemini 4 Hydrogen/ }));
    await waitFor(() => expect(ensureSpy).toHaveBeenCalledTimes(1));
    expect(ensureSpy).toHaveBeenCalledWith(compactExec.id);
    // Effort view still offers switching because modelCount (12) > 1 even before full hydration resolves.
    expect(screen.getByText("切换模型")).toBeTruthy();
  });
});
