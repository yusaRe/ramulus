// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import {
  type LocalNetworkTestResult,
  type SystemPermissionEntry,
  type SystemPermissionGuideOpenOptions,
  type SystemPermissionGuideState,
  type SystemPermissionId,
  type SystemPermissionsSnapshot,
  type WorkbenchPlatform,
  type WorkbenchSystemPermissionsAdapter,
  webPlatform,
} from "../platform.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";

beforeAll(() => preloadSettings(), 30_000);

afterEach(cleanup);

function createMockSystemPermissions(initial?: Partial<Record<SystemPermissionId, SystemPermissionEntry["status"]>>) {
  let entries: SystemPermissionEntry[] = [
    {
      id: "microphone",
      status: initial?.microphone ?? "granted",
      canRequest: (initial?.microphone ?? "granted") === "not_determined",
      canOpenSettings: true,
    },
    {
      id: "camera",
      status: initial?.camera ?? "not_determined",
      canRequest: (initial?.camera ?? "not_determined") === "not_determined",
      canOpenSettings: true,
    },
    {
      id: "screen_recording",
      status: initial?.screen_recording ?? "granted",
      canRequest: (initial?.screen_recording ?? "granted") !== "granted",
      canOpenSettings: true,
    },
    {
      id: "accessibility",
      status: initial?.accessibility ?? "not_determined",
      canRequest: (initial?.accessibility ?? "not_determined") !== "granted",
      canOpenSettings: true,
    },
    {
      id: "full_disk_access",
      status: initial?.full_disk_access ?? "granted",
      canRequest: false,
      canOpenSettings: true,
      detail: (initial?.full_disk_access ?? "granted") === "granted" ? "app_granted" : null,
    },
    {
      id: "automation",
      status: initial?.automation ?? "check_manually",
      canRequest: true,
      canOpenSettings: true,
      detail: null,
    },
    {
      id: "local_network",
      status: "managed_by_os",
      canRequest: true,
      canOpenSettings: true,
    },
    {
      id: "notifications",
      status: "managed_by_os",
      canRequest: true,
      canOpenSettings: true,
    },
  ];
  let lastLocalNetworkTest: LocalNetworkTestResult | null = null;

  const setStatus = (id: SystemPermissionId, status: SystemPermissionEntry["status"]) => {
    entries = entries.map((e) => (e.id === id ? { ...e, status, canRequest: status === "not_determined" } : e));
  };

  const inspect = vi.fn(async () => ({
    platform: "darwin" as const,
    checkedAt: Date.now(),
    inheritsPrivacyEnvelope: true,
    canRelaunch: true,
    liveTccProbed: true,
    permissions: entries.map((e) => ({ ...e })),
    lastLocalNetworkTest,
    dragTarget: {
      bundleName: "Ramulus.app",
      isPackaged: true,
      supportedPermissions: ["accessibility", "screen_recording", "full_disk_access"] as SystemPermissionId[],
    },
  }));

  const request = vi.fn<WorkbenchSystemPermissionsAdapter["request"]>(async (id) => {
    if (id === "camera") {
      setStatus("camera", "granted");
      return { id, action: "request" as const, triggered: true, status: "granted" as const, message: null };
    }
    if (id === "accessibility") {
      return {
        id,
        action: "open_settings" as const,
        triggered: true,
        status: "not_determined" as const,
        message: null,
      };
    }
    if (id === "local_network") {
      entries = entries.map((e) => (e.id === id ? { ...e, detail: "probe_sent" } : e));
    }
    if (id === "automation") {
      entries = entries.map((e) => (e.id === id ? { ...e, status: "granted", detail: "system_events_ok" } : e));
      return {
        id,
        action: "request" as const,
        triggered: true,
        status: "granted" as const,
        message: "system_events_ok",
      };
    }
    return { id, action: "request" as const, triggered: true, status: "managed_by_os" as const, message: null };
  });

  const openSettings = vi.fn(async (_id: SystemPermissionId) => true);
  const testLocalNetwork = vi.fn(async (target?: string | null) => {
    const clean = target?.trim() || "mDNS (224.0.0.251:5353)";
    if (clean.includes("8.8.8.8")) {
      return { ok: false, target: clean, latencyMs: null, checkedAt: Date.now(), message: "non_lan_target" };
    }
    const res: LocalNetworkTestResult = { ok: true, target: clean, latencyMs: 8, checkedAt: Date.now(), message: null };
    lastLocalNetworkTest = res;
    return res;
  });
  const relaunchApp = vi.fn(async () => true);
  let guideState: SystemPermissionGuideState = { active: false, pane: null, phase: "idle", queue: [] };
  const guideListeners = new Set<(state: SystemPermissionGuideState) => void>();
  const permListeners = new Set<(snapshot: SystemPermissionsSnapshot) => void>();
  const emitGuide = (next: SystemPermissionGuideState) => {
    guideState = { ...next, queue: [...next.queue] };
    for (const fn of guideListeners) fn({ ...guideState, queue: [...guideState.queue] });
  };
  const openDragGuide = vi.fn(async (opts: SystemPermissionGuideOpenOptions) => {
    emitGuide({
      active: true,
      pane: opts.pane,
      phase: "ready",
      queue: [...(opts.queue ?? [opts.pane])],
    });
    return true;
  });
  const closeDragGuide = vi.fn(async () => {
    emitGuide({ active: false, pane: null, phase: "idle", queue: [] });
    return true;
  });
  const getDragGuideState = vi.fn(async () => ({ ...guideState, queue: [...guideState.queue] }));
  const onDragGuideChange = (listener: (state: typeof guideState) => void) => {
    guideListeners.add(listener);
    return () => {
      guideListeners.delete(listener);
    };
  };
  const onPermissionsChanged = (listener: (snapshot: SystemPermissionsSnapshot) => void) => {
    permListeners.add(listener);
    return () => {
      permListeners.delete(listener);
    };
  };
  const pushPermissions = async () => {
    const snap = await inspect();
    for (const fn of permListeners) fn(snap);
  };
  const revealAppBundle = vi.fn(async () => true);

  const adapter: WorkbenchSystemPermissionsAdapter = {
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    relaunchApp,
    openDragGuide,
    closeDragGuide,
    getDragGuideState,
    onDragGuideChange,
    onPermissionsChanged,
    revealAppBundle,
  };

  return {
    adapter,
    setStatus,
    emitGuide,
    pushPermissions,
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    relaunchApp,
    openDragGuide,
    closeDragGuide,
    revealAppBundle,
  };
}

function mountWorkbench(platformOverrides?: Partial<WorkbenchPlatform>) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const platform: WorkbenchPlatform = {
    ...webPlatform(),
    ...platformOverrides,
  };
  const rendered = render(<Workbench store={store} platform={platform} storageKey={null} />);
  return {
    ...rendered,
    store,
    client,
    dispose() {
      rendered.unmount();
      store.stop();
      client.dispose();
    },
  };
}

async function openSettingsDialog() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^设置/ }));
  return screen.findByRole("dialog", { name: "设置" });
}

describe("Settings › System Permissions (macOS Permissions)", () => {
  it("hides the System permissions page on Web platforms without a native systemPermissions adapter", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      expect(within(nav).queryByRole("button", { name: "系统权限" })).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("stops before requesting LAN if the guide closes while System Events is responding", async () => {
    const sys = createMockSystemPermissions({ camera: "granted", accessibility: "granted" });
    let respond!: () => void;
    const response = new Promise<void>((resolve) => {
      respond = resolve;
    });
    sys.request.mockImplementationOnce(async (id) => {
      await response;
      sys.setStatus(id, "granted");
      return { id, action: "request", triggered: true, status: "granted", message: "system_events_ok" };
    });
    const app = mountWorkbench({ kind: "desktop", systemPermissions: sys.adapter });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      fireEvent.click(await within(dlg).findByRole("button", { name: "一键配置剩余项 (2)" }));
      await waitFor(() => expect(sys.request).toHaveBeenCalledWith("automation"));
      const guide = dlg.querySelector<HTMLElement>(".sysperm-guide-bar")!;
      fireEvent.click(within(guide).getByRole("button", { name: "关闭" }));
      respond();
      await within(dlg).findByRole("button", { name: "一键配置剩余项 (1)" });
      expect(sys.request.mock.calls).toEqual([["automation"]]);
    } finally {
      app.dispose();
    }
  });

  it("offers only the LAN request after System Events is granted without altering the five verified grants", async () => {
    const sys = createMockSystemPermissions({ camera: "granted", accessibility: "granted", automation: "granted" });
    const app = mountWorkbench({ kind: "desktop", systemPermissions: sys.adapter });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      const setup = await within(dlg).findByRole("button", { name: "一键配置剩余项 (1)" });
      expect(sys.request).not.toHaveBeenCalled();
      expect(within(dlg).getByText("全部可检测权限已就绪")).toBeTruthy();
      fireEvent.click(setup);
      await waitFor(() => expect(sys.request.mock.calls).toEqual([["local_network"]]));
      await waitFor(() => expect(dlg.querySelector(".sysperm-guide-bar")).toBeNull());
      expect(dlg.querySelector(".sysperm-env-cta")).toBeNull();
      expect(dlg.querySelector('[data-perm-id="local_network"]')?.getAttribute("data-status")).toBe("managed_by_os");
      expect(sys.testLocalNetwork).not.toHaveBeenCalled();
      expect(sys.openDragGuide).not.toHaveBeenCalled();
    } finally {
      app.dispose();
    }
  });

  it("renders all 8 macOS permissions, runs one-click guided setup, auto-refreshes on focus, tests Local Network and confirms relaunch", async () => {
    const sys = createMockSystemPermissions();
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
      openSystemPrivacySettings: sys.openSettings,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;

      // Navigate directly from the Settings sidebar to System Permissions
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));

      // Lands on dedicated macOS Permissions page
      await within(dlg).findByRole("heading", { name: "macOS 权限" });
      await waitFor(() => expect(within(dlg).getByText("已授权 3 / 5 项可检测权限")).toBeTruthy());

      // All 8 permission rows present inside the active System Permissions panel
      const panel = dlg.querySelector<HTMLElement>('[data-keep-alive-panel="systemPermissions"]') ?? dlg;
      for (const label of [
        "麦克风",
        "摄像头",
        "屏幕录制",
        "辅助功能",
        "完全磁盘访问权限",
        "自动化",
        "本地网络",
        "通知",
      ]) {
        expect(within(panel).getAllByText(label).length).toBeGreaterThanOrEqual(1);
      }

      // Run the request-only steps before handing off to the native drag guide.
      fireEvent.click(within(dlg).getByRole("button", { name: "一键配置剩余项 (4)" }));
      await waitFor(() => expect(sys.request.mock.calls).toEqual([["camera"], ["automation"], ["local_network"]]));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility"],
          }),
        ),
      );
      await waitFor(() => expect(within(dlg).getByText("一键连续配置 · 第 4 / 4 项")).toBeTruthy());

      // Simulate user granting Accessibility in System Settings and switching focus back to Ramulus
      sys.setStatus("accessibility", "granted");
      // Wait briefly past focus cooldown and dispatch window focus
      await new Promise((r) => setTimeout(r, 380));
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(within(dlg).getByText("全部可检测权限已就绪")).toBeTruthy());
      fireEvent.click(within(dlg).getByRole("button", { name: "完成" }));

      // Trigger Automation prompt -> inline confirmation appears
      fireEvent.click(within(dlg).getByRole("button", { name: "触发授权弹窗" }));
      await waitFor(() => expect(sys.request).toHaveBeenCalledTimes(4));
      await waitFor(() =>
        expect(within(dlg).getByText("已通过 System Events 验证；其他目标应用请在系统设置中核对。")).toBeTruthy(),
      );

      // Expand Local Network Test connection disclosure -> test invalid public IP then valid LAN IP
      const localNetSummary = within(dlg).getByText("测试局域网连通性").closest("summary");
      expect(localNetSummary).toBeTruthy();
      fireEvent.click(localNetSummary!);
      const lanInput = within(dlg).getByRole("textbox", { name: "测试局域网连通性" });
      fireEvent.change(lanInput, { target: { value: "8.8.8.8:53" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(within(dlg).getByText("仅支持局域网私有 IP 或 .local 主机地址。")).toBeTruthy());

      fireEvent.change(lanInput, { target: { value: "192.168.1.42:4317" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(within(dlg).getByText("已连通 192.168.1.42:4317（8 ms）")).toBeTruthy());
      expect(within(dlg).getByText("上次测试成功 · 192.168.1.42:4317（8 ms）")).toBeTruthy();

      // Open Full Disk Access settings -> relaunch banner appears -> confirm relaunch
      const fdaRow = dlg.querySelector<HTMLElement>('[data-perm-id="full_disk_access"]');
      expect(fdaRow).toBeTruthy();
      fireEvent.click(within(fdaRow!).getByRole("button", { name: "打开设置" }));
      await waitFor(() => expect(sys.openSettings).toHaveBeenCalledWith("full_disk_access"));
      const relaunchBtn = await within(dlg).findByRole("button", { name: "退出并重新打开" });
      fireEvent.click(relaunchBtn);
      const confirmDlg = await screen.findByRole("dialog", { name: "退出并重新打开 Ramulus？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "退出并重新打开" }));
      await waitFor(() => expect(sys.relaunchApp).toHaveBeenCalledTimes(1));
    } finally {
      app.dispose();
    }
  });

  it("supports Settings search jumping straight to a specific macOS permission row", async () => {
    const sys = createMockSystemPermissions();
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      const searchInput = within(nav).getByRole("textbox", { name: "搜索设置" });
      fireEvent.change(searchInput, { target: { value: "完全磁盘访问" } });
      const stage = dlg.querySelector<HTMLElement>(".set-main") ?? dlg;
      fireEvent.click(await within(stage).findByRole("button", { name: /完全磁盘访问\s*权限/ }));
      await within(stage).findByRole("heading", { name: "macOS 权限" });
      await waitFor(() => expect(stage.querySelector('[data-setting="sysPerm.full_disk_access"]')).toBeTruthy());
    } finally {
      app.dispose();
    }
  });

  it("reconciles stale Electron caches with live Computer daemon probes, surfaces signing drift, and resets stale grants after confirmation", async () => {
    const sys = createMockSystemPermissions({
      microphone: "granted",
      camera: "granted",
      screen_recording: "denied",
      accessibility: "not_determined",
      full_disk_access: "granted",
    });
    const resetPermission = vi.fn(async (id: SystemPermissionId) => ({ id, ok: true, message: null }));
    const customAdapter: WorkbenchSystemPermissionsAdapter = {
      ...sys.adapter,
      inspect: vi.fn(async () => ({
        ...(await sys.adapter.inspect()),
        liveTccProbed: false,
        permissions: [
          { id: "microphone", status: "granted", canRequest: false, canOpenSettings: true, canReset: true },
          { id: "camera", status: "granted", canRequest: false, canOpenSettings: true, canReset: true },
          { id: "screen_recording", status: "denied", canRequest: true, canOpenSettings: true, canReset: true },
          { id: "accessibility", status: "not_determined", canRequest: true, canOpenSettings: true, canReset: true },
          {
            id: "full_disk_access",
            status: "granted",
            canRequest: false,
            canOpenSettings: true,
            canReset: true,
            detail: "app_granted",
          },
          { id: "automation", status: "check_manually", canRequest: true, canOpenSettings: true, canReset: true },
          { id: "local_network", status: "managed_by_os", canRequest: true, canOpenSettings: true },
          { id: "notifications", status: "managed_by_os", canRequest: true, canOpenSettings: true },
        ] satisfies SystemPermissionEntry[],
        signature: {
          kind: "developer_id" as const,
          identifier: "dev.ramulus.desktop",
          authority: "Developer ID Application: Example (ABCDE12345)",
          teamId: "ABCDE12345",
          requirementHash: "2222222222222222",
          changedSinceLastLaunch: true,
          previousKind: "local_cert" as const,
          previousAuthority: "Ramulus Local",
          appVersionChanged: true,
          previousAppVersion: "0.1.0",
          currentAppVersion: "0.1.1",
          lostAfterUpdate: ["accessibility"] satisfies SystemPermissionId[],
        },
      })),
      resetPermission,
      testLocalNetwork: vi.fn(async () => ({
        ok: false,
        target: "mDNS (224.0.0.251:5353)",
        latencyMs: null,
        checkedAt: Date.now(),
        message: "mdns_no_reply",
      })),
    };

    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: customAdapter,
      openSystemPrivacySettings: sys.openSettings,
    });
    // Override fixture computer.status so Screen Recording is LIVE granted (stale Electron cache) while Accessibility is missing.
    app.client.computer.status = vi.fn(async () => ({
      ready: false,
      status: "permissions-required" as const,
      version: "0.1.0",
      message: null,
      connected: true,
      platform: "macos",
      arch: "aarch64",
      encoders: [],
      capabilities: { targetedRecording: true, pointerShape: true, backgroundInput: true },
      permissions: { accessibility: false, screenRecording: true, restartRequired: true },
      activeSessions: 0,
    }));

    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));

      await within(dlg).findByRole("heading", { name: "macOS 权限" });

      // Screen Recording was promoted from stale Electron "denied" to live "granted" + "需重启生效" -> 4 / 5 granted!
      await waitFor(() => expect(within(dlg).getByText("已授权 4 / 5 项可检测权限")).toBeTruthy());
      const srRow = dlg.querySelector<HTMLElement>('[data-perm-id="screen_recording"]');
      expect(srRow?.getAttribute("data-status")).toBe("granted");
      expect(within(srRow!).getByText("需重启生效")).toBeTruthy();

      // App relaunch note automatically surfaces when Electron cache is behind live TCC.
      expect(
        within(dlg).getByText(
          "macOS 已授予该权限，但当前运行中的应用仍缓存着旧状态。退出并重新打开 Ramulus 即可生效。",
        ),
      ).toBeTruthy();

      // Signature-change drift banner appears with Reset stale grants action.
      const driftEl = dlg.querySelector<HTMLElement>('[data-drift-kind="signature_changed"]');
      expect(driftEl).toBeTruthy();
      expect(driftEl?.textContent).toContain("Ramulus Local");

      fireEvent.click(within(driftEl!).getByRole("button", { name: "重置旧授权" }));
      const confirmDlg = await screen.findByRole("dialog", { name: "重置 macOS 权限记录？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "确认重置" }));
      await waitFor(() => expect(resetPermission).toHaveBeenCalledExactlyOnceWith("accessibility"));

      // Honest mDNS no-reply error message when no remote LAN responder replies.
      const localNetSummary = within(dlg).getByText("测试局域网连通性").closest("summary");
      fireEvent.click(localNetSummary!);
      fireEvent.click(within(dlg).getByRole("button", { name: "测试连接" }));
      await waitFor(() =>
        expect(
          within(dlg).getByText(
            "已发送 mDNS 探测，但局域网内未收到其他设备响应；请输入局域网设备的 IP:端口 进行 TCP 实测。",
          ),
        ).toBeTruthy(),
      );
    } finally {
      app.dispose();
    }
  });

  it("automatically launches the native floating drag guide from row actions, tracks live drop & TCC updates, and keeps a single primary CTA", async () => {
    const sys = createMockSystemPermissions({
      accessibility: "not_determined",
      screen_recording: "not_determined",
      full_disk_access: "granted",
    });
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
      openSystemPrivacySettings: sys.openSettings,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      await within(dlg).findByRole("heading", { name: "macOS 权限" });

      // No competing launcher card or duplicate drag-guide CTA — only the unified readiness CTA
      await within(dlg).findByRole("button", { name: "一键配置剩余项 (5)" });
      expect(within(dlg).queryByRole("button", { name: "打开拖拽引导" })).toBeNull();

      // Clicking Authorize directly on Accessibility launches the native floating drag guide with remaining drag queue
      const accRow = dlg.querySelector<HTMLElement>('[data-perm-id="accessibility"]');
      expect(accRow).toBeTruthy();
      fireEvent.click(within(accRow!).getByRole("button", { name: "请求权限" }));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility", "screen_recording"],
            copy: expect.objectContaining({
              paneLabels: expect.objectContaining({ accessibility: "辅助功能" }),
            }),
          }),
        ),
      );

      // Single inline live strip inside the readiness card reflects floating panel, Finder fallback, drop + live TCC push
      await within(dlg).findByText("拖拽引导浮窗已停靠在系统设置下方 · 等待开启「辅助功能」");
      fireEvent.click(within(dlg).getByRole("button", { name: "在访达中显示" }));
      await waitFor(() => expect(sys.revealAppBundle).toHaveBeenCalledTimes(1));

      sys.emitGuide({
        active: true,
        pane: "accessibility",
        phase: "dropped",
        queue: ["accessibility", "screen_recording"],
      });
      await within(dlg).findByText("Ramulus.app 已拖入列表 · 请在系统设置中完成 Touch ID 或密码验证");

      // Push live TCC grant from Main -> UI updates immediately without manual reload
      sys.setStatus("accessibility", "granted");
      await sys.pushPermissions();
      await waitFor(() => expect(within(dlg).getByText("已授权 3 / 5 项可检测权限")).toBeTruthy());

      // Closing guide hides live strip
      fireEvent.click(within(dlg).getByRole("button", { name: "关闭浮窗" }));
      await waitFor(() => expect(sys.closeDragGuide).toHaveBeenCalledTimes(1));
    } finally {
      app.dispose();
    }
  });

  it("keeps a quiet re-authorize footer inside the readiness card when all drag-capable permissions are granted", async () => {
    const sys = createMockSystemPermissions({
      accessibility: "granted",
      screen_recording: "granted",
      full_disk_access: "granted",
    });
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      await within(dlg).findByRole("heading", { name: "macOS 权限" });

      await within(dlg).findByText("重装 Ramulus.app 后权限失效？");
      fireEvent.click(within(dlg).getByRole("button", { name: "重新拖入授权" }));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility", "screen_recording", "full_disk_access"],
          }),
        ),
      );
    } finally {
      app.dispose();
    }
  });
});
