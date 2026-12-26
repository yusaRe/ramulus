import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LocalHostReview } from "@ramulus/host-service";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RamulusDesktopBridge } from "../preload/index.ts";

interface TestFrame {
  url: string;
}
type NavigationHandler = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void;

const native = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (event: { sender: object; senderFrame: TestFrame | null }, ...args: unknown[]) => unknown
  >();
  const onHandlers = new Map<
    string,
    (event: { sender: object; senderFrame: TestFrame | null }, ...args: unknown[]) => void
  >();
  const events = new Map<string, NavigationHandler>();
  const mainFrame = { url: "" };
  const webContents = {
    mainFrame,
    isFocused: vi.fn(() => true),
    isDestroyed: vi.fn(() => false),
    on: vi.fn((event: string, handler: NavigationHandler) => events.set(event, handler)),
    send: vi.fn(),
    startDrag: vi.fn(),
    setWindowOpenHandler: vi.fn<(handler: (details: { url: string }) => unknown) => void>(),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  };
  const win = {
    webContents,
    getBounds: vi.fn(() => ({ x: 20, y: 20, width: 1440, height: 900 })),
    isMaximized: vi.fn(() => false),
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    setFullScreen: vi.fn<(active: boolean) => void>(),
    on: vi.fn(),
    once: vi.fn(),
    loadFile: vi.fn<(path: string) => void>(),
    setWindowButtonPosition: vi.fn<(pos: { x: number; y: number }) => void>(),
    setTitleBarOverlay: vi.fn(),
    setVibrancy: vi.fn<(type: string | null) => void>(),
    setBackgroundColor: vi.fn<(color: string) => void>(),
    setBackgroundMaterial: vi.fn(),
    flashFrame: vi.fn(),
    setOverlayIcon: vi.fn(),
  };
  const createWindow = vi.fn<(options: unknown) => void>();
  const effects = {
    connection: vi.fn(),
    status: vi.fn(),
    diagnose: vi.fn(),
    recover: vi.fn(),
    review: vi.fn(),
    apply: vi.fn(),
    deferRestart: vi.fn(),
    cancelDeferredRestart: vi.fn(),
    operation: vi.fn(),
    bootstrap: vi.fn(async () => {}),
    reconcileBuild: vi.fn(async () => null),
    loadHostBindings: vi.fn(),
    saveHostBindings: vi.fn(),
    snapshot: vi.fn(),
    openExternal: vi.fn(),
    isTrustedAccessibilityClient: vi.fn<(prompt: boolean) => boolean>(() => false),
    getMediaAccessStatus: vi.fn<(mediaType: string) => string>(() => "not-determined"),
    getDesktopSources: vi.fn<() => Promise<unknown[]>>(async () => []),
    reveal: vi.fn(),
    pickFolder: vi.fn(),
    saveDialog: vi.fn(),
    writeImage: vi.fn(),
    writeText: vi.fn(),
    setLoginItemSettings: vi.fn(),
    setDockBadge: vi.fn(),
    setBadgeCount: vi.fn(),
    registerGlobalShortcut: vi.fn<(acc: string, cb: () => void) => boolean>(() => true),
    unregisterGlobalShortcut: vi.fn<(acc: string) => void>(),
    computerEmergencyStop: vi.fn<
      (
        sessionId?: string | "all",
        reason?: string,
        signal?: AbortSignal,
        requestId?: string,
      ) => Promise<{ stoppedCount: number; sessionId?: string; requestId?: string; state?: "stopped" | "unconfirmed" }>
    >(async () => ({ stoppedCount: 1 })),
    crashReporterStart: vi.fn(),
    traySetToolTip: vi.fn(),
    traySetTitle: vi.fn(),
    traySetImage: vi.fn(),
    traySetContextMenu: vi.fn(),
    trayPopUpContextMenu: vi.fn(),
    trayDestroy: vi.fn(),
    setZoomFactor: vi.fn<(factor: number) => void>(),
  };
  const event = { sender: webContents as object, senderFrame: mainFrame as TestFrame | null };
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error("unexpected channel");
    return handler(event, ...args);
  });
  const sendIpc = vi.fn((channel: string, ...args: unknown[]) => {
    const handler = onHandlers.get(channel);
    handler?.(event, ...args);
  });
  const expose = vi.fn<(key: string, bridge: RamulusDesktopBridge) => void>();
  const setName = vi.fn();
  const setPath = vi.fn();
  const fromPartition = vi.fn(() => ({
    on: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    cookies: { set: vi.fn() },
    clearCache: vi.fn(),
    clearStorageData: vi.fn(),
    extensions: { getAllExtensions: vi.fn(() => []), loadExtension: vi.fn(), removeExtension: vi.fn() },
  }));
  const themeState = {
    source: "system" as "system" | "light" | "dark",
    systemDark: false,
  };
  const nativeTheme = {
    prefersReducedTransparency: false,
    get themeSource() {
      return themeState.source;
    },
    set themeSource(value: "system" | "light" | "dark") {
      themeState.source = value;
    },
    get shouldUseDarkColors() {
      return themeState.source === "system" ? themeState.systemDark : themeState.source === "dark";
    },
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const powerListeners = new Map<string, (() => void)[]>();
  const powerMonitor = {
    on: vi.fn((event: string, listener: () => void) => {
      const list = powerListeners.get(event) ?? [];
      list.push(listener);
      powerListeners.set(event, list);
    }),
  };
  const protocolHandlers = new Map<string, (request: Request) => Response | Promise<Response>>();
  const registerSchemesAsPrivileged = vi.fn();
  const protocolHandle = vi.fn((scheme: string, handler: (request: Request) => Response | Promise<Response>) => {
    protocolHandlers.set(scheme, handler);
  });
  const appListeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const quickEntryWebContents = {
    mainFrame: { url: "data:text/html;charset=utf-8,quick-entry" },
    on: vi.fn(),
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  };
  const quickEntryWin = {
    webContents: quickEntryWebContents,
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => false),
    on: vi.fn(),
    once: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    destroy: vi.fn(),
    loadURL: vi.fn(),
    setPosition: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setAlwaysOnTop: vi.fn(),
  };
  const liveCapsuleWebContents = {
    mainFrame: { url: "data:text/html;charset=utf-8,live-capsule" },
    on: vi.fn(),
    once: vi.fn(),
    send: vi.fn(),
    isLoading: vi.fn(() => false),
    setWindowOpenHandler: vi.fn(),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  };
  const liveCapsuleWin = {
    webContents: liveCapsuleWebContents,
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => false),
    on: vi.fn(),
    once: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    destroy: vi.fn(),
    loadURL: vi.fn(),
    setPosition: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setAlwaysOnTop: vi.fn(),
  };
  return {
    handlers,
    onHandlers,
    events,
    win,
    quickEntryWin,
    liveCapsuleWin,
    createWindow,
    effects,
    event,
    invoke,
    sendIpc,
    expose,
    setName,
    setPath,
    fromPartition,
    themeState,
    nativeTheme,
    powerMonitor,
    powerListeners,
    protocolHandlers,
    registerSchemesAsPrivileged,
    protocolHandle,
    appListeners,
  };
});

vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    getAppPath: () => "/controlled-app",
    getVersion: () => "0.1.0-test",
    getName: () => "Ramulus",
    getLocale: () => "en-US",
    getPreferredSystemLanguages: () => ["en-US"],
    getPath: () => "/controlled-crash-dumps",
    isReady: () => true,
    whenReady: async () => {},
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = native.appListeners.get(event) ?? [];
      list.push(listener);
      native.appListeners.set(event, list);
    }),
    setName: native.setName,
    setPath: native.setPath,
    requestSingleInstanceLock: vi.fn(() => true),
    setAsDefaultProtocolClient: vi.fn(() => true),
    setLoginItemSettings: native.effects.setLoginItemSettings,
    setBadgeCount: native.effects.setBadgeCount,
    dock: { setBadge: native.effects.setDockBadge, setIcon: vi.fn(), bounce: vi.fn() },
    quit: vi.fn(),
  },
  BrowserWindow: class BrowserWindow {
    static workbench: typeof native.win;
    constructor(opts?: { title?: string }) {
      if (opts?.title === "Ramulus Quick Entry" || opts?.title === "Ramulus 快捷入口") {
        Object.assign(this, native.quickEntryWin);
      } else if (opts?.title === "Ramulus Live") {
        Object.assign(this, native.liveCapsuleWin);
      } else {
        native.createWindow(opts);
        native.win.isDestroyed.mockReturnValue(false);
        BrowserWindow.workbench = Object.assign(this, native.win);
      }
    }
    static fromWebContents(wc?: unknown) {
      if (wc === native.quickEntryWin.webContents) return native.quickEntryWin;
      if (wc === native.liveCapsuleWin.webContents) return native.liveCapsuleWin;
      return BrowserWindow.workbench ?? native.win;
    }
    static getAllWindows() {
      return [BrowserWindow.workbench ?? native.win];
    }
  },
  ipcMain: {
    handle: (channel: string, handler: Parameters<typeof native.handlers.set>[1]) =>
      native.handlers.set(channel, handler),
    on: (channel: string, handler: Parameters<typeof native.onHandlers.set>[1]) =>
      native.onHandlers.set(channel, handler),
    removeHandler: (channel: string) => native.handlers.delete(channel),
  },
  ipcRenderer: { invoke: native.invoke, send: native.sendIpc, on: vi.fn(), removeListener: vi.fn() },
  webFrame: { setZoomFactor: native.effects.setZoomFactor },
  contextBridge: { exposeInMainWorld: native.expose },
  crashReporter: { start: native.effects.crashReporterStart },
  dialog: { showOpenDialog: native.effects.pickFolder, showSaveDialog: native.effects.saveDialog },
  desktopCapturer: { getSources: native.effects.getDesktopSources },
  globalShortcut: {
    register: native.effects.registerGlobalShortcut,
    unregister: native.effects.unregisterGlobalShortcut,
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({
      isEmpty: () => false,
      resize: () => ({ isEmpty: () => false, setTemplateImage: vi.fn(), addRepresentation: vi.fn() }),
      setTemplateImage: vi.fn(),
      addRepresentation: vi.fn(),
    })),
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => false,
      setTemplateImage: vi.fn(),
      addRepresentation: vi.fn(),
    })),
    createEmpty: vi.fn(() => ({ isEmpty: () => true, setTemplateImage: vi.fn(), addRepresentation: vi.fn() })),
  },
  Tray: class {
    on = vi.fn();
    setToolTip = native.effects.traySetToolTip;
    setTitle = native.effects.traySetTitle;
    setImage = native.effects.traySetImage;
    setContextMenu = native.effects.traySetContextMenu;
    popUpContextMenu = native.effects.trayPopUpContextMenu;
    getBounds = vi.fn(() => ({ x: 1200, y: 0, width: 28, height: 24 }));
    destroy = native.effects.trayDestroy;
    isDestroyed = vi.fn(() => false);
  },
  nativeTheme: native.nativeTheme,
  powerMonitor: native.powerMonitor,
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn(), isStarted: vi.fn(() => false) },
  protocol: {
    registerSchemesAsPrivileged: native.registerSchemesAsPrivileged,
    handle: native.protocolHandle,
  },
  Menu: {
    buildFromTemplate: vi.fn((template: unknown) => ({ template })),
    setApplicationMenu: vi.fn(),
  },
  Notification: class {
    static isSupported() {
      return true;
    }
    on = vi.fn();
    show = vi.fn();
    close = vi.fn();
  },
  screen: {
    getDisplayMatching: (bounds: { x: number }) => ({ id: bounds.x >= 1920 ? 2 : 1 }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    getCursorScreenPoint: () => ({ x: 400, y: 300 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  },
  shell: { openExternal: native.effects.openExternal, showItemInFolder: native.effects.reveal },
  systemPreferences: {
    isTrustedAccessibilityClient: native.effects.isTrustedAccessibilityClient,
    getMediaAccessStatus: native.effects.getMediaAccessStatus,
  },
  clipboard: { write: native.effects.writeImage, writeText: native.effects.writeText },
  ClipboardItem: class {
    readonly items: Record<string, unknown>;
    constructor(items: Record<string, unknown>) {
      this.items = items;
    }
  },
  session: { fromPartition: native.fromPartition },
}));
vi.mock("@ramulus/host-service/client", () => ({ createLocalHostControl: () => native.effects }));
vi.mock("@ramulus/client/desktop-main", () => ({
  createDesktopHostClient: () => ({
    snapshot: native.effects.snapshot,
    getSystemDoctor: vi.fn(async () => null),
    notifyPowerResume: vi.fn(async () => ({ ok: true, woken: 0, scheduled: 0 })),
    notifyPowerSuspend: vi.fn(async () => ({ ok: true })),
    computer: { emergencyStop: native.effects.computerEmergencyStop },
  }),
}));
vi.mock("./host-bindings.ts", () => ({
  loadHostBindings: native.effects.loadHostBindings,
  saveHostBindings: native.effects.saveHostBindings,
}));

describe("Desktop renderer bridge", () => {
  let bridge: RamulusDesktopBridge;
  let files: string;
  let workspace: string;
  let unregistered: string;
  let remote: string;
  let retargeted: string;
  let entry: string;
  let launchBadges: unknown[][];
  const connection = { baseUrl: "http://127.0.0.1:49179", token: "controlled-test-token" };

  beforeAll(async () => {
    files = await realpath(await mkdtemp(join(tmpdir(), "ramulus-bridge-")));
    vi.stubEnv("RAMULUS_HOME", files);
    vi.stubEnv("RAMULUS_COMPUTER_BIN", join(files, "missing-ramulus-computer"));
    await import("./index.ts");
    launchBadges = [...native.effects.setDockBadge.mock.calls];
    const [path] = native.win.loadFile.mock.calls[0] ?? [];
    if (!path) throw new Error("Renderer was not loaded");
    entry = pathToFileURL(path).href;
    for (const [event, listener] of native.win.once.mock.calls) {
      if (event === "ready-to-show") listener();
    }
    await vi.waitFor(() => expect(native.effects.traySetToolTip).toHaveBeenCalled());
    Reflect.set(process, "isMainFrame", true);
    try {
      await import("../preload/index.ts");
    } finally {
      Reflect.deleteProperty(process, "isMainFrame");
    }
    const [key, value] = native.expose.mock.calls[0] ?? [];
    if (!value) throw new Error("Preload did not expose the bridge");
    expect(key).toBe("ramulusDesktop");
    bridge = value;

    workspace = join(files, "workspace");
    unregistered = join(files, "unregistered");
    remote = join(files, "remote");
    retargeted = join(files, "retargeted");
    await Promise.all([mkdir(workspace), mkdir(unregistered), mkdir(remote)]);
    await symlink(unregistered, retargeted, "dir");
  });

  it("clears legacy Dock badges on launch and activation only on macOS", () => {
    const calls = native.effects.setDockBadge.mock.calls;
    const mac = process.platform === "darwin";
    expect(launchBadges).toEqual(mac ? [[""]] : []);
    for (const activate of native.appListeners.get("activate") ?? []) activate();
    expect(calls).toEqual(mac ? [[""]] : []);
  });

  it("provisions alpha at creation only for the macOS main window", () => {
    const [options] = native.createWindow.mock.calls[0] ?? [];
    if (process.platform === "darwin") {
      expect(options).toMatchObject({
        transparent: true,
        backgroundColor: "#00000000",
        vibrancy: "popover",
        visualEffectState: "active",
      });
    } else {
      expect(options).not.toHaveProperty("transparent", true);
    }
  });

  it("overlays caption buttons on Windows and Linux and keeps the macOS inset", () => {
    const [options] = native.createWindow.mock.calls[0] ?? [];
    if (process.platform === "win32" || process.platform === "linux") {
      expect(options).toMatchObject({
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#00000000", symbolColor: "#000000", height: 44 },
      });
    } else {
      expect(options).not.toHaveProperty("titleBarOverlay");
      expect(options).toHaveProperty("titleBarStyle", process.platform === "darwin" ? "hiddenInset" : "default");
    }
  });

  it("exposes the themed application menu only on Windows", () => {
    const windows = process.platform === "win32";
    expect(Boolean(bridge.appMenu)).toBe(windows);
    for (const channel of ["ramulus:get-app-menu", "ramulus:run-app-menu-item", "ramulus:show-app-menu"]) {
      expect(native.handlers.has(channel)).toBe(windows);
    }
  });

  it("names the application and scopes both Electron data paths to the selected product home", () => {
    expect(native.setName).toHaveBeenCalledExactlyOnceWith("Ramulus");
    expect(native.setPath.mock.calls).toEqual([
      ["userData", join(files, "desktop")],
      ["sessionData", join(files, "desktop")],
    ]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (files) await rm(files, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const mock of Object.values(native.effects)) mock.mockReset();
    native.event.sender = native.win.webContents;
    native.event.senderFrame = native.win.webContents.mainFrame;
    native.win.webContents.mainFrame.url = `${entry}#workbench`;
    native.win.isDestroyed.mockReturnValue(false);
    native.win.setFullScreen.mockClear();
    native.effects.connection.mockImplementation(async (authenticate = true) =>
      authenticate ? connection : { ...connection, token: null },
    );
    native.effects.status.mockResolvedValue({
      connection: "connected",
      instance: { hostId: "local", id: "current-instance" },
    });
    native.effects.snapshot.mockResolvedValue({
      host: { id: "local", kind: "local", instanceId: "current-instance" },
      workspaces: [
        { hostId: "local", path: workspace },
        { hostId: "away", path: remote },
        { hostId: "local", path: retargeted },
      ],
    });
    native.effects.pickFolder.mockResolvedValue({ canceled: false, filePaths: [workspace] });
    native.effects.isTrustedAccessibilityClient.mockReturnValue(false);
    native.effects.getMediaAccessStatus.mockReturnValue("not-determined");
    native.effects.getDesktopSources.mockResolvedValue([]);
    native.effects.registerGlobalShortcut.mockReturnValue(true);
    native.effects.computerEmergencyStop.mockImplementation(async (sessionId, _reason, _signal, requestId) => ({
      stoppedCount: 1,
      ...(sessionId && requestId ? { sessionId, requestId, state: "stopped" as const } : {}),
    }));
    native.effects.saveDialog.mockResolvedValue({ canceled: true, filePath: "" });
  });

  it("connects the preload methods to their intended main-process effects", async () => {
    expect(bridge.micaSupported).toBe(false);
    expect(Object.keys(bridge).sort()).toEqual([
      ...(process.platform === "win32" ? ["appMenu"] : []),
      "applyLocalHost",
      "browser",
      "cancelDeferredRestartLocalHost",
      "computerLive",
      "consumePendingDeepLinks",
      "copyFile",
      "copyImage",
      "deferRestartLocalHost",
      "desktop",
      "diagnoseLocalHost",
      "dismissNotification",
      "getWindowFullscreen",
      "host",
      "loadHostBindings",
      "localHostOperation",
      "localHostStatus",
      "micaSupported",
      "notify",
      "onDeepLink",
      "onMenuAction",
      "onNotificationClick",
      "onOpenFile",
      "onPowerResume",
      "onPowerSuspend",
      "onQuickEntrySubmit",
      "onTrayAction",
      "onWebviewShortcut",
      "onWindowActivity",
      "onWindowFullscreenChanged",
      "onWindowResizePhase",
      "openExternal",
      "openSystemPrivacySettings",
      "pickFolder",
      "pickFolders",
      "platform",
      "recoverLocalHost",
      "refreshComputerRuntime",
      "revealLocalHostLog",
      "revealPath",
      "reviewLocalHost",
      "sandboxFrame",
      "saveFile",
      "saveHostBindings",
      "setWindowAppearance",
      "setWindowTranslucency",
      "setWindowZoomFactor",
      "systemPermissions",
      "toggleWindowFullscreen",
    ]);
    await expect(bridge.host(false)).resolves.toEqual({ ...connection, token: null });
    expect(native.effects.connection).toHaveBeenCalledExactlyOnceWith(false);
    await expect(bridge.host()).resolves.toEqual(connection);
    await bridge.browser.copyText("Captured element #preview");
    expect(native.effects.writeText).toHaveBeenCalledExactlyOnceWith("Captured element #preview");
    await expect(native.invoke("ramulus:browser-copy-text", { text: "invalid" })).rejects.toThrow(
      "Invalid browser clipboard text",
    );
    expect(native.effects.writeText).toHaveBeenCalledTimes(1);
    await expect(bridge.pickFolder()).resolves.toBe(workspace);
    expect(native.effects.pickFolder).toHaveBeenCalledWith(native.win, {
      properties: ["openDirectory", "createDirectory"],
    });
    await expect(bridge.pickFolders()).resolves.toEqual([workspace]);
    expect(native.effects.pickFolder).toHaveBeenLastCalledWith(native.win, {
      properties: ["openDirectory", "createDirectory", "multiSelections"],
    });
    await bridge.openExternal("https://example.com/help");
    expect(native.effects.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/help");
    if (process.platform === "darwin") {
      native.effects.openExternal.mockClear();
      await expect(bridge.openSystemPrivacySettings("accessibility")).resolves.toBe(true);
      expect(native.effects.isTrustedAccessibilityClient).toHaveBeenNthCalledWith(1, false);
      expect(native.effects.isTrustedAccessibilityClient).toHaveBeenNthCalledWith(2, true);
      expect(native.effects.openExternal).toHaveBeenCalledExactlyOnceWith(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );

      native.effects.openExternal.mockClear();
      await expect(bridge.openSystemPrivacySettings("screen_recording")).resolves.toBe(true);
      expect(native.effects.getMediaAccessStatus).toHaveBeenCalledWith("screen");
      expect(native.effects.getDesktopSources).toHaveBeenCalledWith({
        types: ["screen"],
        thumbnailSize: { width: 1, height: 1 },
      });
      expect(native.effects.openExternal).toHaveBeenCalledExactlyOnceWith(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );

      native.effects.openExternal.mockClear();
      await expect(bridge.systemPermissions.openSettings("full_disk_access")).resolves.toBe(true);
      expect(native.effects.openExternal).toHaveBeenCalledExactlyOnceWith(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
      );
      const snap = await bridge.systemPermissions.inspect();
      expect(snap.platform).toBe("darwin");
      expect(snap.permissions.map((p) => p.id)).toEqual([
        "microphone",
        "camera",
        "screen_recording",
        "accessibility",
        "full_disk_access",
        "automation",
        "local_network",
        "notifications",
      ]);
      const badLan = await bridge.systemPermissions.testLocalNetwork("example.com:80");
      expect(badLan.ok).toBe(false);
      expect(badLan.message).toBe("non_lan_target");
      expect(typeof bridge.systemPermissions.openDragGuide).toBe("function");
      expect(typeof bridge.systemPermissions.closeDragGuide).toBe("function");
      expect(typeof bridge.systemPermissions.getDragGuideState).toBe("function");
      expect(typeof bridge.systemPermissions.onDragGuideChange).toBe("function");
      expect(typeof bridge.systemPermissions.onPermissionsChanged).toBe("function");
      expect(typeof bridge.systemPermissions.revealAppBundle).toBe("function");
      const guideState = await bridge.systemPermissions.getDragGuideState?.();
      expect(guideState).toEqual({ active: false, pane: null, phase: "idle", queue: [] });
      await expect(native.invoke("ramulus:system-permissions-guide-open", "invalid")).rejects.toThrow(
        "Invalid permission guide options",
      );
    } else {
      await expect(bridge.openSystemPrivacySettings("accessibility")).resolves.toBe(false);
    }
    await expect(native.invoke("ramulus:open-system-privacy", "Privacy_AllFiles")).rejects.toThrow(
      "Invalid system privacy pane",
    );
    await expect(native.invoke("ramulus:system-permissions-request", "invalid_perm")).rejects.toThrow(
      "Invalid system permission id",
    );
    await expect(native.invoke("ramulus:system-permissions-open-settings", "Privacy_AllFiles")).rejects.toThrow(
      "Invalid system privacy pane",
    );
    await expect(native.invoke("ramulus:system-permissions-test-local-network", { host: "10.0.0.1" })).rejects.toThrow(
      "Invalid local network test target",
    );
    await expect(native.invoke("ramulus:system-permissions-reset", "invalid_perm")).rejects.toThrow(
      "Invalid system permission id",
    );
    if (process.platform === "darwin") {
      await expect(bridge.systemPermissions.resetPermission?.("local_network")).resolves.toEqual({
        id: "local_network",
        ok: false,
        message: "not_resettable",
      });
    }
    await expect(bridge.refreshComputerRuntime()).resolves.toBe(false);
    await bridge.revealPath(workspace);
    expect(native.effects.reveal).toHaveBeenCalledExactlyOnceWith(workspace);
    native.effects.loadHostBindings.mockResolvedValue('{"bindings":[]}');
    await expect(bridge.loadHostBindings()).resolves.toBe('{"bindings":[]}');
    expect(native.effects.loadHostBindings).toHaveBeenCalledExactlyOnceWith(join(files, "desktop"));
    await bridge.saveHostBindings('{"bindings":[]}');
    expect(native.effects.saveHostBindings).toHaveBeenCalledExactlyOnceWith(join(files, "desktop"), '{"bindings":[]}');
    await expect(bridge.setWindowAppearance("dark")).resolves.toBe("dark");
    expect(native.themeState.source).toBe("dark");
    await expect(bridge.setWindowAppearance("system")).resolves.toBe("light");
    expect(native.themeState.source).toBe("system");
    await expect(native.invoke("ramulus:set-appearance", "neon")).rejects.toThrow("Invalid window appearance");
    native.win.setVibrancy.mockClear();
    native.win.setBackgroundColor.mockClear();
    // The first native window already has its material.
    await expect(bridge.setWindowTranslucency(true, "#f4f5f1")).resolves.toBe(true);
    if (process.platform === "darwin") expect(native.win.setVibrancy).not.toHaveBeenCalled();
    native.win.setVibrancy.mockClear();
    native.win.setBackgroundColor.mockClear();
    await expect(bridge.setWindowTranslucency(true, "#f4f5f1")).resolves.toBe(true);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).not.toHaveBeenCalled();
      expect(native.win.setBackgroundColor).not.toHaveBeenCalled();
    }
    await expect(bridge.setWindowTranslucency(false, "#f4f5f1")).resolves.toBe(false);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenCalledExactlyOnceWith(null);
      expect(native.win.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#f4f5f1");
      // Restores opaque background before clearing vibrancy so disabling translucency never flashes clear/black.
      expect(native.win.setBackgroundColor.mock.invocationCallOrder[0]).toBeLessThan(
        native.win.setVibrancy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    }
    // Redundant calls with unchanged state/color do not re-invoke native vibrancy/background APIs.
    await expect(bridge.setWindowTranslucency(false, "#f4f5f1")).resolves.toBe(false);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenCalledTimes(1);
      expect(native.win.setBackgroundColor).toHaveBeenCalledTimes(1);
    }
    // Palette/appearance change while opaque updates background color without re-toggling vibrancy.
    await expect(bridge.setWindowTranslucency(false, "#1e2420")).resolves.toBe(false);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenCalledTimes(1);
      expect(native.win.setBackgroundColor).toHaveBeenLastCalledWith("#1e2420");
    }
    await expect(bridge.setWindowTranslucency(true, "#f4f5f1")).resolves.toBe(true);
    if (process.platform === "darwin") {
      expect(native.win.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
      expect(native.win.setVibrancy).toHaveBeenLastCalledWith("popover");
      // Attaches vibrancy before clearing the opaque canvas so enabling translucency never paints an unbacked frame.
      expect(native.win.setVibrancy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        native.win.setBackgroundColor.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
      );
    }
    await expect(native.invoke("ramulus:set-translucency", "yes")).rejects.toThrow("Invalid window translucency");
    await expect(native.invoke("ramulus:set-translucency", false, "red")).rejects.toThrow(
      "Invalid window background color",
    );
    bridge.setWindowZoomFactor(1.5, 44);
    expect(native.effects.setZoomFactor).toHaveBeenCalledWith(1.5);
    await expect(native.invoke("ramulus:set-window-zoom", 1.5, 44)).resolves.toBe(1.5);
    if (process.platform === "darwin") {
      expect(native.win.setWindowButtonPosition).toHaveBeenCalledWith({ x: 14, y: 27 });
    } else if (process.platform === "win32" || process.platform === "linux") {
      expect(native.win.setTitleBarOverlay).toHaveBeenCalledWith({ height: 66 });
    }
    await expect(native.invoke("ramulus:set-window-zoom", "bad")).rejects.toThrow("Invalid window zoom factor");
  });

  it("toggles macOS popover vibrancy in non-flashing order without redundant native calls", async () => {
    await bridge.setWindowTranslucency(false, "#f1eff8");
    native.win.setVibrancy.mockClear();
    native.win.setBackgroundColor.mockClear();
    await expect(bridge.setWindowTranslucency(true, "#f1eff8")).resolves.toBe(true);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenCalledExactlyOnceWith("popover");
      expect(native.win.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#00000000");
      expect(native.win.setVibrancy.mock.invocationCallOrder[0]).toBeLessThan(
        native.win.setBackgroundColor.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    }
    native.win.setVibrancy.mockClear();
    native.win.setBackgroundColor.mockClear();
    await expect(bridge.setWindowTranslucency(false, "#f1eff8")).resolves.toBe(false);
    if (process.platform === "darwin") {
      expect(native.win.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#f1eff8");
      expect(native.win.setVibrancy).toHaveBeenCalledExactlyOnceWith(null);
      expect(native.win.setBackgroundColor.mock.invocationCallOrder[0]).toBeLessThan(
        native.win.setVibrancy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    }
    await expect(bridge.setWindowTranslucency(false, "#f1eff8")).resolves.toBe(false);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenCalledTimes(1);
      expect(native.win.setBackgroundColor).toHaveBeenCalledTimes(1);
    }
    await expect(bridge.setWindowTranslucency(true, "#f1eff8")).resolves.toBe(true);
    if (process.platform === "darwin") {
      expect(native.win.setVibrancy).toHaveBeenLastCalledWith("popover");
      expect(native.win.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
      expect(native.win.setVibrancy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        native.win.setBackgroundColor.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
      );
    }
  });

  it("refreshes active macOS glass once per settled display, zoom or fullscreen change", async () => {
    const { win, nativeTheme } = native;
    const emit = (event: string) => win.on.mock.calls.find(([name]) => name === event)?.[1]();
    const bounds = win.getBounds();
    await bridge.setWindowTranslucency(true, "#f4f5f1");
    win.setVibrancy.mockClear();
    win.setBackgroundColor.mockClear();
    vi.useFakeTimers();
    try {
      emit("move");
      emit("resize");
      vi.advanceTimersByTime(500);
      expect(win.setVibrancy).not.toHaveBeenCalled();

      win.getBounds.mockReturnValue({ ...bounds, x: 1960 });
      emit("move");
      vi.advanceTimersByTime(200);
      emit("move");
      vi.advanceTimersByTime(200);
      expect(win.setVibrancy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(300);
      win.isMaximized.mockReturnValue(true);
      emit("maximize");
      emit("resize");
      vi.advanceTimersByTime(500);
      win.isMaximized.mockReturnValue(false);
      emit("unmaximize");
      vi.advanceTimersByTime(500);
      expect(win.setVibrancy.mock.calls).toEqual(
        process.platform === "darwin" ? [["popover"], ["popover"], ["popover"]] : [],
      );
      expect(win.setBackgroundColor).not.toHaveBeenCalled();

      win.setVibrancy.mockClear();
      win.isFullScreen.mockReturnValue(true);
      emit("resize");
      emit("enter-full-screen");
      vi.advanceTimersByTime(500);
      win.isFullScreen.mockReturnValue(false);
      emit("leave-full-screen");
      expect(win.setVibrancy.mock.calls).toEqual(process.platform === "darwin" ? [["popover"], ["popover"]] : []);
      win.setVibrancy.mockClear();
      nativeTheme.prefersReducedTransparency = true;
      win.getBounds.mockReturnValue(bounds);
      emit("move");
      vi.advanceTimersByTime(500);
      expect(win.setVibrancy).not.toHaveBeenCalled();
      await bridge.setWindowTranslucency(true, "#f4f5f1");
      expect(win.setVibrancy).not.toHaveBeenCalledWith("popover");
      nativeTheme.prefersReducedTransparency = false;
      await bridge.setWindowTranslucency(true, "#f4f5f1");
      if (process.platform === "darwin") expect(win.setVibrancy).toHaveBeenLastCalledWith("popover");
      emit("maximize");
      win.isMaximized.mockReturnValue(true);
      await bridge.setWindowTranslucency(false, "#f4f5f1");
      win.setVibrancy.mockClear();
      vi.advanceTimersByTime(500);
      expect(win.setVibrancy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      nativeTheme.prefersReducedTransparency = false;
      win.getBounds.mockReturnValue(bounds);
      win.isFullScreen.mockReturnValue(false);
      win.isMaximized.mockReturnValue(false);
      await bridge.setWindowTranslucency(true, "#f4f5f1");
    }
  });

  it.runIf(process.platform === "darwin")(
    "reconciles macOS accessibility and renderer updates in either order",
    async () => {
      const { nativeTheme, win } = native;
      const update = () => {
        for (const [event, listener] of nativeTheme.on.mock.calls) if (event === "updated") listener();
      };
      try {
        await bridge.setWindowTranslucency(true, "#f4f5f1");
        win.setVibrancy.mockClear();
        nativeTheme.prefersReducedTransparency = true;
        update();
        expect(win.setVibrancy.mock.calls).toEqual([[null]]);
        await bridge.setWindowTranslucency(true, "#f4f5f1");
        expect(win.setVibrancy).toHaveBeenCalledTimes(1);
        nativeTheme.prefersReducedTransparency = false;
        update();
        update();
        expect(win.setVibrancy.mock.calls).toEqual([[null], ["popover"]]);

        await bridge.setWindowTranslucency(false, "#f4f5f1");
        win.setVibrancy.mockClear();
        nativeTheme.prefersReducedTransparency = true;
        update();
        nativeTheme.prefersReducedTransparency = false;
        update();
        expect(win.setVibrancy).not.toHaveBeenCalled();
      } finally {
        nativeTheme.prefersReducedTransparency = false;
        update();
        await bridge.setWindowTranslucency(true, "#f4f5f1");
      }
    },
  );

  it("can inspect a stopped Host and review an action without issuing it", async () => {
    const status = { state: "closed", startup: "suppressed" } as LocalHostReview["target"];
    const review: LocalHostReview = {
      id: "ab5371be-e555-4f38-9ead-222222222222",
      action: "start",
      target: status,
      createdAt: 0,
      expiresAt: 100,
      impact: { activeAgents: null, pendingAgents: null, coverage: "partial" },
    };
    native.effects.connection.mockReturnValue({ ...connection, token: null });
    native.effects.status.mockResolvedValue(status);
    native.effects.review.mockResolvedValue(review);
    await expect(bridge.host()).resolves.toEqual({ ...connection, token: null });
    await expect(bridge.localHostStatus()).resolves.toEqual(status);
    await expect(bridge.reviewLocalHost("start")).resolves.toEqual(review);
    expect(native.effects.apply).not.toHaveBeenCalled();
    await bridge.applyLocalHost(review);
    expect(native.effects.apply).toHaveBeenCalledWith({ id: review.id });
    await bridge.localHostOperation(review.id);
    expect(native.effects.operation).toHaveBeenCalledWith(review.id);
    await expect(native.invoke("ramulus:local-host-review", "arbitrary-command")).rejects.toThrow(
      "Invalid local Host action",
    );
    expect(native.effects.review).toHaveBeenCalledTimes(1);

    const deferredResult = { mode: "deferred" as const, status, operation: null, deferred: null };
    native.effects.deferRestart.mockResolvedValue(deferredResult);
    await expect(bridge.deferRestartLocalHost({ reason: "build_outdated" })).resolves.toEqual(deferredResult);
    expect(native.effects.deferRestart).toHaveBeenCalledWith({ reason: "build_outdated" });
    await expect(native.invoke("ramulus:local-host-defer-restart", { reason: "evil" })).rejects.toThrow(
      "Invalid local Host defer-restart reason",
    );
    native.effects.cancelDeferredRestart.mockResolvedValue(status);
    await expect(bridge.cancelDeferredRestartLocalHost()).resolves.toEqual(status);
    expect(native.effects.cancelDeferredRestart).toHaveBeenCalledTimes(1);

    native.effects.diagnose.mockResolvedValue(status);
    await expect(bridge.diagnoseLocalHost()).resolves.toEqual(status);
    expect(native.effects.diagnose).toHaveBeenCalledTimes(1);

    const recoveryResult = {
      ok: true,
      strategy: "switch_port" as const,
      baseUrl: "http://127.0.0.1:4318",
      previousBaseUrl: "http://127.0.0.1:4317",
      operation: null,
      status,
      message: null,
    };
    native.effects.recover.mockResolvedValue(recoveryResult);
    await expect(bridge.recoverLocalHost({ strategy: "switch_port", port: 4318 })).resolves.toEqual(recoveryResult);
    expect(native.effects.recover).toHaveBeenCalledWith({ strategy: "switch_port", port: 4318 });
    await expect(native.invoke("ramulus:local-host-recover", { strategy: "kill_all" })).rejects.toThrow(
      "Invalid local Host recovery strategy",
    );
    await expect(native.invoke("ramulus:local-host-recover", { strategy: "switch_port", port: 80 })).rejects.toThrow(
      "Invalid local Host recovery port",
    );
    await expect(
      native.invoke("ramulus:local-host-recover", { strategy: "takeover_port", expectedPid: -5 }),
    ).rejects.toThrow("Invalid local Host recovery PID");
    expect(native.effects.recover).toHaveBeenCalledTimes(1);
  });

  it("reports and toggles the native window's full-screen state", async () => {
    await expect(bridge.getWindowFullscreen()).resolves.toBe(false);
    await bridge.toggleWindowFullscreen();
    expect(native.win.setFullScreen).toHaveBeenCalledExactlyOnceWith(true);

    native.win.isFullScreen.mockReturnValueOnce(true);
    native.win.on.mock.calls.find(([event]) => event === "enter-full-screen")?.[1]();
    expect(native.win.webContents.send).toHaveBeenCalledWith("ramulus:window-fullscreen-changed", true);

    native.win.isFullScreen.mockReturnValueOnce(true);
    await bridge.toggleWindowFullscreen();
    expect(native.win.setFullScreen).toHaveBeenLastCalledWith(false);
    native.win.on.mock.calls.find(([event]) => event === "leave-full-screen")?.[1]();
    expect(native.win.webContents.send).toHaveBeenCalledWith("ramulus:window-fullscreen-changed", false);
  });

  it("updates menu shortcuts from the trusted Workbench and restores defaults", async () => {
    const { Menu } = await import("electron");
    await bridge.desktop.setShortcutBindings?.({ "new-agent": [] });
    const items = vi.mocked(Menu.buildFromTemplate).mock.lastCall?.[0] ?? [];
    const keys = items.flatMap((item) =>
      Array.isArray(item.submenu) ? item.submenu.map((entry) => entry.accelerator) : [],
    );
    expect(keys).toContain("CmdOrCtrl+O");
    expect(keys).not.toContain("CmdOrCtrl+T");
    await bridge.desktop.setShortcutBindings?.({});
    const restored = vi.mocked(Menu.buildFromTemplate).mock.lastCall?.[0] ?? [];
    expect(
      restored.some(
        (item) => Array.isArray(item.submenu) && item.submenu.some((child) => child.accelerator === "CmdOrCtrl+T"),
      ),
    ).toBe(true);
  });

  it.each(["foreign WebContents", "subframe", "navigated frame", "detached frame", "destroyed window"])(
    "denies %s before any privileged effect",
    async (source) => {
      if (source === "foreign WebContents") native.event.sender = { mainFrame: native.event.senderFrame };
      if (source === "subframe") native.event.senderFrame = { url: entry };
      if (source === "navigated frame") native.win.webContents.mainFrame.url = "https://foreign.invalid/";
      if (source === "detached frame") native.event.senderFrame = null;
      if (source === "destroyed window") native.win.isDestroyed.mockReturnValue(true);
      await expect(bridge.host()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.setShortcutBindings?.({ "command-palette": [] })).rejects.toThrow("untrusted sender");
      await expect(native.invoke("ramulus:windows", { type: "new" })).rejects.toThrow("untrusted sender");
      await expect(native.invoke("ramulus:windows", { type: "permit-close" })).rejects.toThrow("untrusted sender");
      await expect(bridge.localHostStatus()).rejects.toThrow("untrusted sender");
      await expect(bridge.diagnoseLocalHost()).rejects.toThrow("untrusted sender");
      await expect(bridge.recoverLocalHost({ strategy: "reset_and_start" })).rejects.toThrow("untrusted sender");
      await expect(bridge.revealLocalHostLog()).rejects.toThrow("untrusted sender");
      await expect(bridge.reviewLocalHost("stop")).rejects.toThrow("untrusted sender");
      await expect(native.invoke("ramulus:local-host-apply", { id: "review-id" })).rejects.toThrow("untrusted sender");
      await expect(bridge.deferRestartLocalHost({ reason: "operator" })).rejects.toThrow("untrusted sender");
      await expect(bridge.cancelDeferredRestartLocalHost()).rejects.toThrow("untrusted sender");
      await expect(bridge.localHostOperation("review-id")).rejects.toThrow("untrusted sender");
      await expect(bridge.loadHostBindings()).rejects.toThrow("untrusted sender");
      await expect(bridge.saveHostBindings("{}")).rejects.toThrow("untrusted sender");
      await expect(bridge.pickFolder()).rejects.toThrow("untrusted sender");
      await expect(bridge.openExternal("https://example.com/help")).rejects.toThrow("untrusted sender");
      await expect(bridge.openSystemPrivacySettings("accessibility")).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.inspect()).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.request("microphone")).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.openSettings("full_disk_access")).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.testLocalNetwork("192.168.1.1:80")).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.resetPermission?.("screen_recording")).rejects.toThrow("untrusted sender");
      await expect(bridge.systemPermissions.relaunchApp?.()).rejects.toThrow("untrusted sender");
      if (process.platform === "darwin") {
        await expect(bridge.systemPermissions.openDragGuide?.({ pane: "accessibility" })).rejects.toThrow(
          "untrusted sender",
        );
        await expect(bridge.systemPermissions.closeDragGuide?.()).rejects.toThrow("untrusted sender");
        await expect(bridge.systemPermissions.getDragGuideState?.()).rejects.toThrow("untrusted sender");
        await expect(bridge.systemPermissions.revealAppBundle?.()).rejects.toThrow("untrusted sender");
      }
      await expect(bridge.refreshComputerRuntime()).rejects.toThrow("untrusted sender");
      await expect(bridge.computerLive.showCapsule({ status: "guide" })).rejects.toThrow("untrusted sender");
      await expect(bridge.computerLive.hideCapsule()).rejects.toThrow("untrusted sender");
      await expect(bridge.computerLive.updateCapsuleState({ voiceLevel: 0.5 })).rejects.toThrow("untrusted sender");
      await expect(bridge.computerLive.setEmergencyShortcut("CommandOrControl+Shift+E")).rejects.toThrow(
        "untrusted sender",
      );
      await expect(bridge.revealPath(workspace)).rejects.toThrow("untrusted sender");
      await expect(bridge.saveFile({ filename: "x.txt", text: "nope" })).rejects.toThrow("untrusted sender");
      await expect(bridge.copyFile({ filename: "x.txt", text: "nope" })).rejects.toThrow("untrusted sender");
      await expect(bridge.copyImage({ mode: "image", filename: "x.png" })).rejects.toThrow("untrusted sender");
      await expect(bridge.setWindowAppearance("dark")).rejects.toThrow("untrusted sender");
      await expect(bridge.getWindowFullscreen()).rejects.toThrow("untrusted sender");
      await expect(bridge.toggleWindowFullscreen()).rejects.toThrow("untrusted sender");
      expect(native.win.setFullScreen).not.toHaveBeenCalled();
      await expect(bridge.browser.discoverServers(workspace)).rejects.toThrow("untrusted sender");
      await expect(bridge.browser.capturePage(1)).rejects.toThrow("untrusted sender");
      await expect(bridge.browser.copyText("no clipboard effect")).rejects.toThrow("untrusted sender");
      await expect(bridge.browser.measureLocked(1, 0)).rejects.toThrow("untrusted sender");
      await expect(bridge.browser.importCookies("default", "[]")).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.getPreferences()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.setPreferences({ closeToTray: false })).rejects.toThrow("untrusted sender");
      expect(bridge.desktop).not.toHaveProperty("setBadgeCount");
      await expect(bridge.desktop.captureScreen("screen")).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.openQuickEntry()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.exportDiagnostics()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.updater.status()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.updater.check()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.updater.download?.("stable", "1.0.0")).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.updater.install()).rejects.toThrow("untrusted sender");
      await expect(bridge.desktop.updater.dismiss?.()).rejects.toThrow("untrusted sender");
      await expect(bridge.consumePendingDeepLinks()).rejects.toThrow("untrusted sender");
      native.win.setVibrancy.mockClear();
      native.win.setBackgroundColor.mockClear();
      await expect(bridge.setWindowTranslucency(false, "#f7f7f9")).rejects.toThrow("untrusted sender");
      expect(native.win.setVibrancy).not.toHaveBeenCalled();
      expect(native.win.setBackgroundColor).not.toHaveBeenCalled();
      for (const mock of Object.values(native.effects)) expect(mock).not.toHaveBeenCalled();
    },
  );

  it("ignores non-web links, unrelated directories, remote workspaces and redirected roots", async () => {
    await bridge.openExternal("file:///example");
    await bridge.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    await bridge.revealPath("relative/path");
    await bridge.revealPath(unregistered);
    await bridge.revealPath(remote);
    await bridge.revealPath(retargeted);
    expect(native.effects.openExternal).not.toHaveBeenCalled();
    expect(native.effects.reveal).not.toHaveBeenCalled();
  });

  it("drops a pending reveal if the window's document changes", async () => {
    native.effects.snapshot.mockImplementation(async () => {
      native.win.webContents.mainFrame.url = "https://foreign.invalid/";
      return {
        host: { id: "local", kind: "local", instanceId: "current-instance" },
        workspaces: [{ hostId: "local", path: workspace }],
      };
    });
    await bridge.revealPath(workspace);
    expect(native.effects.reveal).not.toHaveBeenCalled();
  });

  it("denies a reveal when the local listener could not prove its identity", async () => {
    native.effects.status.mockResolvedValue({ connection: "unreachable", instance: null });
    await bridge.revealPath(workspace);
    expect(native.effects.snapshot).not.toHaveBeenCalled();
    expect(native.effects.reveal).not.toHaveBeenCalled();
  });

  it("keeps new windows and foreign or subframe navigations away from native effects", () => {
    const [popup] = native.win.webContents.setWindowOpenHandler.mock.calls[0] ?? [];
    if (!popup) throw new Error("Popup policy is missing");
    expect(popup({ url: "https://example.com/help" })).toEqual({ action: "deny" });
    expect(native.effects.openExternal).not.toHaveBeenCalled();

    for (const kind of ["will-frame-navigate", "will-redirect"]) {
      const handler = native.events.get(kind);
      expect(handler).toBeDefined();
      const preventDefault = vi.fn();
      handler?.({ url: entry, isMainFrame: true, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      handler?.({ url: entry, isMainFrame: false, preventDefault });
      handler?.({ url: "https://foreign.invalid/", isMainFrame: true, preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(2);
      const srcdocPrevent = vi.fn();
      handler?.({ url: "about:srcdoc", isMainFrame: false, preventDefault: srcdocPrevent });
      if (kind === "will-frame-navigate") expect(srcdocPrevent).not.toHaveBeenCalled();
      else expect(srcdocPrevent).toHaveBeenCalledTimes(1);
    }
  });

  it("forwards wake events and coalesces macOS session checks without starting a stopped Host", async () => {
    native.win.webContents.send.mockClear();
    for (const ev of ["resume", "unlock-screen"]) {
      const cbs = native.powerListeners.get(ev) ?? [];
      expect(cbs.length).toBeGreaterThan(0);
      for (const cb of cbs) cb();
    }
    expect(native.win.webContents.send).toHaveBeenCalledWith("ramulus:power-resume");
    expect(native.win.webContents.send).toHaveBeenCalledTimes(2);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (process.platform === "darwin") {
      expect(native.effects.reconcileBuild).toHaveBeenCalledExactlyOnceWith({ sessionOnly: true });
    } else {
      expect(native.effects.reconcileBuild).not.toHaveBeenCalled();
    }
    expect(native.effects.bootstrap).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "darwin")("discards an OS media grant when the requesting page reloads", async () => {
    const { systemPreferences } = await import("electron");
    const prompt = vi.fn(async () => true);
    Object.assign(systemPreferences, { askForMediaAccess: prompt });
    try {
      const request = native.win.webContents.session.setPermissionRequestHandler.mock.calls[0]?.[0] as (
        contents: unknown,
        permission: string,
        callback: (allowed: boolean) => void,
        details: unknown,
      ) => void;
      const ask = () =>
        new Promise<boolean>((resolve) =>
          request(native.win.webContents, "media", resolve, {
            isMainFrame: true,
            requestingUrl: entry,
            mediaTypes: ["audio", "video"],
          }),
        );
      const pending = ask();
      const navigation = { isMainFrame: true, isSameDocument: false, url: entry, preventDefault: vi.fn() };
      native.events.get("did-start-navigation")?.(navigation);
      native.events.get("did-start-navigation")?.(navigation);
      expect(await pending).toBe(false);
      expect(prompt).toHaveBeenCalledExactlyOnceWith("microphone");
      expect(await ask()).toBe(true);
    } finally {
      Reflect.deleteProperty(systemPreferences, "askForMediaAccess");
    }
  });

  it("scopes media/microphone and sanitized clipboard-write permissions strictly to the trusted main renderer frame", () => {
    const reqHandler = native.win.webContents.session.setPermissionRequestHandler.mock.calls[0]?.[0] as
      | ((wc: unknown, permission: string, cb: (allowed: boolean) => void, details?: unknown) => void)
      | undefined;
    const checkHandler = native.win.webContents.session.setPermissionCheckHandler.mock.calls[0]?.[0] as
      | ((wc: unknown, permission: string, origin: string, details?: unknown) => boolean)
      | undefined;
    expect(reqHandler).toBeTypeOf("function");
    expect(checkHandler).toBeTypeOf("function");

    const ask = (wc: unknown, permission: string, details?: unknown) => {
      let granted: boolean | undefined;
      reqHandler?.(
        wc,
        permission,
        (allowed) => {
          granted = allowed;
        },
        details,
      );
      return granted;
    };

    // Allowed ONLY for main window's matching renderer main frame on media / microphone / camera / audioCapture / videoCapture / clipboard-sanitized-write
    expect(ask(native.win.webContents, "media", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(
      ask(native.win.webContents, "media", {
        isMainFrame: true,
        requestingUrl: entry,
        mediaTypes: ["video"],
      }),
    ).toBe(true);
    expect(ask(native.win.webContents, "microphone", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(ask(native.win.webContents, "audioCapture", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(ask(native.win.webContents, "camera", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(ask(native.win.webContents, "videoCapture", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(ask(native.win.webContents, "clipboard-sanitized-write", { isMainFrame: true, requestingUrl: entry })).toBe(
      true,
    );
    expect(ask(native.win.webContents, "local-fonts", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    // Chromium permission checks on file:// main frames sometimes pass `file:///` as origin-only requestingUrl
    expect(ask(native.win.webContents, "media", { isMainFrame: true, requestingUrl: "file:///" })).toBe(true);
    expect(
      ask(native.win.webContents, "clipboard-sanitized-write", { isMainFrame: true, requestingUrl: "file:///" }),
    ).toBe(true);
    expect(ask(native.win.webContents, "local-fonts", { isMainFrame: true, requestingUrl: "file:///" })).toBe(true);
    expect(checkHandler?.(native.win.webContents, "media", "", { isMainFrame: true, requestingUrl: entry })).toBe(true);
    expect(checkHandler?.(native.win.webContents, "media", "", { isMainFrame: true, requestingUrl: "file:///" })).toBe(
      true,
    );
    expect(checkHandler?.(native.win.webContents, "microphone", "", { isMainFrame: true, requestingUrl: entry })).toBe(
      true,
    );
    expect(
      checkHandler?.(native.win.webContents, "clipboard-sanitized-write", "", {
        isMainFrame: true,
        requestingUrl: entry,
      }),
    ).toBe(true);
    expect(
      checkHandler?.(native.win.webContents, "clipboard-sanitized-write", "", {
        isMainFrame: true,
        requestingUrl: "file:///",
      }),
    ).toBe(true);
    expect(checkHandler?.(native.win.webContents, "local-fonts", "", { isMainFrame: true, requestingUrl: entry })).toBe(
      true,
    );
    expect(
      checkHandler?.(native.win.webContents, "local-fonts", "", { isMainFrame: true, requestingUrl: "file:///" }),
    ).toBe(true);

    // Subframe / foreign webContents requests for local-fonts stay denied
    expect(ask(native.win.webContents, "local-fonts", { isMainFrame: false, requestingUrl: "about:srcdoc" })).toBe(
      false,
    );
    expect(
      checkHandler?.(native.win.webContents, "local-fonts", "", { isMainFrame: false, requestingUrl: "about:srcdoc" }),
    ).toBe(false);
    expect(ask({}, "local-fonts", { isMainFrame: true, requestingUrl: entry })).toBe(false);

    // Other permissions (including clipboard-read) stay denied
    expect(ask(native.win.webContents, "clipboard-read", { isMainFrame: true, requestingUrl: entry })).toBe(false);
    expect(
      checkHandler?.(native.win.webContents, "clipboard-read", "", { isMainFrame: true, requestingUrl: entry }),
    ).toBe(false);
    expect(ask(native.win.webContents, "geolocation", { isMainFrame: true, requestingUrl: entry })).toBe(false);
    expect(ask(native.win.webContents, "notifications", { isMainFrame: true, requestingUrl: entry })).toBe(false);
    expect(checkHandler?.(native.win.webContents, "geolocation", "", { isMainFrame: true })).toBe(false);

    // Subframes (`about:srcdoc`) and foreign WebContents are strictly denied
    expect(ask(native.win.webContents, "microphone", { isMainFrame: false, requestingUrl: "about:srcdoc" })).toBe(
      false,
    );
    expect(ask(native.win.webContents, "camera", { isMainFrame: false, requestingUrl: "about:srcdoc" })).toBe(false);
    expect(
      ask(native.win.webContents, "clipboard-sanitized-write", { isMainFrame: false, requestingUrl: "about:srcdoc" }),
    ).toBe(false);
    expect(ask(native.quickEntryWin.webContents, "microphone", { isMainFrame: true })).toBe(false);
    expect(ask(native.quickEntryWin.webContents, "camera", { isMainFrame: true })).toBe(false);
    expect(ask(native.quickEntryWin.webContents, "clipboard-sanitized-write", { isMainFrame: true })).toBe(false);
    expect(checkHandler?.(native.win.webContents, "microphone", "", { isMainFrame: false })).toBe(false);
    expect(checkHandler?.(native.win.webContents, "clipboard-sanitized-write", "", { isMainFrame: false })).toBe(false);

    // Foreign requestingUrl on main frame is denied
    expect(
      ask(native.win.webContents, "microphone", { isMainFrame: true, requestingUrl: "https://evil.example/" }),
    ).toBe(false);
    expect(
      ask(native.win.webContents, "clipboard-sanitized-write", {
        isMainFrame: true,
        requestingUrl: "https://evil.example/",
      }),
    ).toBe(false);

    // Navigated main frame is denied
    native.win.webContents.mainFrame.url = "https://foreign.invalid/";
    expect(ask(native.win.webContents, "microphone", { isMainFrame: true })).toBe(false);
    expect(ask(native.win.webContents, "clipboard-sanitized-write", { isMainFrame: true })).toBe(false);
    expect(checkHandler?.(native.win.webContents, "microphone", "", { isMainFrame: true })).toBe(false);
    expect(checkHandler?.(native.win.webContents, "clipboard-sanitized-write", "", { isMainFrame: true })).toBe(false);
  });

  it("arbitrates duplicate and late system alerts without suppressing another Host", async () => {
    const alert = { title: "Agent", notificationId: "same", hostId: "first", updatedAt: 10 };
    await expect(native.invoke("ramulus:notify", alert)).resolves.toBe(true);
    await expect(native.invoke("ramulus:notify", alert)).resolves.toBe(false);
    await expect(native.invoke("ramulus:notify", { ...alert, updatedAt: 11 })).resolves.toBe(true);
    await expect(native.invoke("ramulus:notify", alert)).resolves.toBe(false);
    await expect(native.invoke("ramulus:notify", { ...alert, hostId: "other" })).resolves.toBe(true);
  });

  it("supports desktop preferences, tray activity, screen capture, updater status, and diagnostics export", async () => {
    const initialPrefs = await bridge.desktop.getPreferences();
    expect(initialPrefs.closeToTray).toBe(true);
    expect(initialPrefs.updateChannel).toBe("stable");
    expect(initialPrefs.silentHostPatches).toBe(true);

    const updated = await bridge.desktop.setPreferences({
      closeToTray: false,
      silentHostPatches: false,
      launchAtLogin: true,
      quickEntryShortcut: "CmdOrCtrl+Shift+Space",
      updateChannel: "beta",
    });
    expect(updated.prefs).toEqual({
      closeToTray: false,
      launchAtLogin: true,
      quickEntryShortcut: "CmdOrCtrl+Shift+Space",
      updateChannel: "beta",
      updateMode: "auto",
      updatePausedUntil: 0,
      keepAwakeMode: "off",
      autoUpgradeLocalHost: true,
      silentHostPatches: false,
    });
    expect(updated.shortcutRegistered).toBe(true);
    expect(updated.shortcutError).toBeNull();
    expect(native.effects.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true });

    const invalidShortcut = await bridge.desktop.setPreferences({ quickEntryShortcut: "Space" });
    expect(invalidShortcut.shortcutRegistered).toBe(false);
    expect((await bridge.desktop.getPreferences()).silentHostPatches).toBe(false);
    expect(invalidShortcut.shortcutError).toBeTruthy();
    expect(invalidShortcut.prefs.quickEntryShortcut).toBe("CmdOrCtrl+Shift+Space");

    await bridge.desktop.setLocale?.("zh-CN");
    // Change the connection first so the tooltip refresh is observable even with deduplication.
    await bridge.desktop.updateTrayState?.({
      locale: "zh-CN",
      connection: "offline",
      running: false,
      hasUnreadNotifications: false,
      dndUntil: null,
      dndActive: false,
      items: [],
    });
    await bridge.desktop.updateTrayState?.({
      locale: "zh-CN",
      connection: "live",
      running: true,
      hasUnreadNotifications: true,
      ...{ badgeCount: 5, attentionCount: 5, unreadCount: 5, runningCount: 1 },
      dndUntil: null,
      dndActive: false,
      items: [
        {
          id: "n-1",
          kind: "approval",
          title: "Allow tool call",
          subtitle: "git status",
          updatedAt: Date.now(),
          unread: true,
          agentId: "a-1",
        },
      ],
    });
    expect(native.effects.traySetToolTip).toHaveBeenLastCalledWith("Ramulus");
    expect(native.effects.setDockBadge).not.toHaveBeenCalled();
    expect(native.effects.traySetTitle).not.toHaveBeenCalled();
    expect(native.effects.setBadgeCount).not.toHaveBeenCalled();
    expect(native.win.setOverlayIcon).not.toHaveBeenCalled();
    await bridge.dismissNotification("tag-1");

    // Screen capture skips Ramulus's own window when mode is "window"
    native.effects.getDesktopSources.mockResolvedValueOnce([
      {
        id: "window:1:0",
        name: "Ramulus",
        thumbnail: {
          isEmpty: () => false,
          getSize: () => ({ width: 800, height: 600 }),
          toPNG: () => Buffer.from("a"),
        },
      },
      {
        id: "window:2:0",
        name: "Terminal",
        thumbnail: {
          isEmpty: () => false,
          getSize: () => ({ width: 1200, height: 800 }),
          toPNG: () => Buffer.from("b"),
        },
      },
    ]);
    const snap = await bridge.desktop.captureScreen("window");
    expect(snap).toEqual({
      dataUrl: `data:image/png;base64,${Buffer.from("b").toString("base64")}`,
      width: 1200,
      height: 800,
      name: "Terminal",
    });
    expect(native.effects.writeImage).toHaveBeenCalled();

    const updaterCheck = await bridge.desktop.updater.check();
    expect(updaterCheck.channel).toBe("beta");
    expect(updaterCheck.state).toBe("unsupported");
    await expect(bridge.desktop.updater.install()).resolves.toBe(false);

    const exportOut = join(files, "exported-diag.zip");
    native.effects.saveDialog.mockResolvedValueOnce({ canceled: false, filePath: exportOut });
    const exported = await bridge.desktop.exportDiagnostics();
    expect(exported?.savedPath).toBe(exportOut);
    expect(exported?.filesIncluded).toBeGreaterThanOrEqual(2);

    // Quick Entry window opens safely and rejects main-window IPC channels
    await bridge.desktop.openQuickEntry();
    expect(native.quickEntryWin.show).toHaveBeenCalled();
    if (process.platform === "darwin") {
      expect(native.quickEntryWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }

    await expect(bridge.consumePendingDeepLinks()).resolves.toEqual([]);
  });

  it("registers isolated ramulus-sandbox frames strictly for the trusted main renderer and denies subframe/unregistered access", async () => {
    expect(native.registerSchemesAsPrivileged).toHaveBeenCalledWith([
      {
        scheme: "ramulus-sandbox",
        privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
      },
      {
        scheme: "ramulus-quick-entry",
        privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
      },
    ]);
    const protocolHandler = native.protocolHandlers.get("ramulus-sandbox");
    expect(protocolHandler).toBeTypeOf("function");

    const reg = await bridge.sandboxFrame.register("<!doctype html><html><body><p>ok</p></body></html>");
    expect(reg.url).toBe(`ramulus-sandbox://frame/${reg.id}`);

    // Protocol handler serves the registered HTML with strict ceiling CSP headers
    const resp = await protocolHandler?.(new Request(reg.url, { method: "GET" }));
    expect(resp?.status).toBe(200);
    expect(resp?.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(await resp?.text()).toContain("<p>ok</p>");

    // Subframe navigation allows ONLY the active registered token, never forged tokens or redirects
    const navHandler = native.events.get("will-frame-navigate");
    const redirHandler = native.events.get("will-redirect");
    const activePrevent = vi.fn();
    navHandler?.({ url: reg.url, isMainFrame: false, preventDefault: activePrevent });
    expect(activePrevent).not.toHaveBeenCalled();

    const forgedPrevent = vi.fn();
    navHandler?.({
      url: "ramulus-sandbox://frame/forged-token-0123456789abcdef",
      isMainFrame: false,
      preventDefault: forgedPrevent,
    });
    expect(forgedPrevent).toHaveBeenCalledTimes(1);

    const redirPrevent = vi.fn();
    redirHandler?.({ url: reg.url, isMainFrame: false, preventDefault: redirPrevent });
    expect(redirPrevent).toHaveBeenCalledTimes(1);

    // Permissions remain denied for ramulus-sandbox subframes (including fullscreen),
    // while trusted main renderer fullscreen requests (e.g. MediaPreview) are granted.
    const reqHandler = native.win.webContents.session.setPermissionRequestHandler.mock.calls[0]?.[0] as
      | ((wc: unknown, permission: string, cb: (allowed: boolean) => void, details?: unknown) => void)
      | undefined;
    const checkHandler = native.win.webContents.session.setPermissionCheckHandler.mock.calls[0]?.[0] as
      | ((wc: unknown, permission: string, origin: string, details?: unknown) => boolean)
      | undefined;
    let granted: boolean | undefined;
    reqHandler?.(
      native.win.webContents,
      "clipboard-sanitized-write",
      (allowed) => {
        granted = allowed;
      },
      { isMainFrame: false, requestingUrl: reg.url },
    );
    expect(granted).toBe(false);

    let subframeFullscreen: boolean | undefined;
    reqHandler?.(
      native.win.webContents,
      "fullscreen",
      (allowed) => {
        subframeFullscreen = allowed;
      },
      { isMainFrame: false, requestingUrl: reg.url },
    );
    expect(subframeFullscreen).toBe(false);
    expect(
      checkHandler?.(native.win.webContents, "fullscreen", reg.url, { isMainFrame: false, requestingUrl: reg.url }),
    ).toBe(false);

    let mainFullscreen: boolean | undefined;
    reqHandler?.(
      native.win.webContents,
      "fullscreen",
      (allowed) => {
        mainFullscreen = allowed;
      },
      { isMainFrame: true, requestingUrl: native.win.webContents.mainFrame.url },
    );
    expect(mainFullscreen).toBe(true);
    expect(
      checkHandler?.(native.win.webContents, "fullscreen", native.win.webContents.mainFrame.url, {
        isMainFrame: true,
        requestingUrl: native.win.webContents.mainFrame.url,
      }),
    ).toBe(true);

    // Subframe / foreign senders cannot call sandboxFrame IPC handlers
    native.event.senderFrame = { url: reg.url };
    await expect(bridge.sandboxFrame.register("<p>spoof</p>")).rejects.toThrow("untrusted sender");
    native.event.senderFrame = native.win.webContents.mainFrame;

    // Releasing revokes both protocol serving and navigation allowlisting
    await bridge.sandboxFrame.release(reg.id);
    const afterReleasePrevent = vi.fn();
    navHandler?.({ url: reg.url, isMainFrame: false, preventDefault: afterReleasePrevent });
    expect(afterReleasePrevent).toHaveBeenCalledTimes(1);
    const afterResp = await protocolHandler?.(new Request(reg.url, { method: "GET" }));
    expect(afterResp?.status).toBe(404);
  });

  it("forwards window activity transitions via onWindowActivity and cleans up on unsubscribe", async () => {
    const { ipcRenderer } = await import("electron");
    const onMock = vi.mocked(ipcRenderer.on);
    const removeMock = vi.mocked(ipcRenderer.removeListener);
    onMock.mockClear();
    removeMock.mockClear();

    const received: boolean[] = [];
    const unsub = bridge.onWindowActivity?.((inactive) => {
      received.push(inactive);
    });
    expect(typeof unsub).toBe("function");
    const regCall = onMock.mock.calls.find(([ch]) => ch === "ramulus:window-activity");
    expect(regCall).toBeDefined();
    const ipcHandler = regCall![1] as (e: unknown, payload: unknown) => void;
    ipcHandler({}, true);
    ipcHandler({}, false);
    ipcHandler({}, "ignored");
    expect(received).toEqual([true, false]);

    unsub?.();
    expect(removeMock).toHaveBeenCalledWith("ramulus:window-activity", ipcHandler);
  });

  it("keeps visible windows animating after blur and only suspends on hide or minimize", () => {
    const handler = (event: string) => native.win.on.mock.calls.find(([name]) => name === event)?.[1];
    const send = native.win.webContents.send;
    vi.useFakeTimers();
    try {
      send.mockClear();
      native.win.isFocused.mockReturnValue(false);
      handler("blur")?.();
      vi.advanceTimersByTime(30_000);
      expect(send).not.toHaveBeenCalledWith("ramulus:window-activity", true);

      handler("hide")?.();
      handler("show")?.();
      handler("minimize")?.();
      handler("restore")?.();
      expect(send.mock.calls.filter(([channel]) => channel === "ramulus:window-activity")).toEqual([
        ["ramulus:window-activity", true],
        ["ramulus:window-activity", false],
        ["ramulus:window-activity", true],
        ["ramulus:window-activity", false],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reopens a closed Workbench for a valid macOS open-url event", async () => {
    await bridge.desktop.setPreferences({ closeToTray: true });
    const close = native.win.on.mock.calls.findLast(([event]) => event === "closed")?.[1];
    expect(close).toBeTypeOf("function");
    native.win.isDestroyed.mockReturnValue(true);
    close?.();
    expect(native.effects.trayDestroy).not.toHaveBeenCalled();

    const onOpenUrl = native.appListeners.get("open-url")?.[0];
    expect(onOpenUrl).toBeTypeOf("function");
    const event = { preventDefault: vi.fn() };
    const opensBefore = native.win.loadFile.mock.calls.length;
    onOpenUrl?.(event, "https://foreign.invalid/");
    expect(native.win.loadFile).toHaveBeenCalledTimes(opensBefore);

    onOpenUrl?.(event, "ramulus://companion/primary");
    expect(native.win.loadFile).toHaveBeenCalledTimes(opensBefore + 1);
    await expect(bridge.consumePendingDeepLinks()).resolves.toEqual([
      { url: "ramulus://companion/primary", companionId: "primary" },
    ]);
  });

  it("keeps an unconfirmed Live stop reachable across renderer loss until the scoped retry succeeds", async () => {
    const capsule = native.liveCapsuleWin;
    const stop = native.effects.computerEmergencyStop;
    const sessionId = "live-lost";
    stop.mockClear().mockRejectedValueOnce(new Error("offline"));
    capsule.isVisible.mockReturnValue(true);
    capsule.hide.mockClear();
    await bridge.computerLive.showCapsule({ sessionId, status: "guide", liveRunId: "run-lost" });
    const gone = native.events.get("render-process-gone");
    expect(gone).toBeTypeOf("function");
    gone?.({ url: "", isMainFrame: true, preventDefault: vi.fn() });
    await vi.waitFor(() =>
      expect(capsule.webContents.send).toHaveBeenCalledWith(
        "ramulus:live-capsule-state",
        expect.objectContaining({ state: expect.objectContaining({ sessionId, status: "unconfirmed" }) }),
      ),
    );
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith(
      sessionId,
      "live_capsule_emergency_stop",
      expect.any(AbortSignal),
      expect.any(String),
    );
    await bridge.computerLive.hideCapsule(sessionId);
    expect(capsule.hide).not.toHaveBeenCalled();
    await expect(bridge.computerLive.showCapsule({ sessionId: "different", status: "guide" })).rejects.toThrow(
      "live_capsule_busy",
    );
    const event = { sender: capsule.webContents, senderFrame: capsule.webContents.mainFrame };
    const retry = native.handlers.get("ramulus:live-capsule-action");
    expect(retry?.(event, { kind: "emergency-stop", sessionId, liveRunId: "run-lost" })).toBe(true);
    await vi.waitFor(() =>
      expect(capsule.webContents.send).toHaveBeenCalledWith(
        "ramulus:live-capsule-state",
        expect.objectContaining({ state: expect.objectContaining({ sessionId, status: "stopped" }) }),
      ),
    );
    expect(stop).toHaveBeenCalledTimes(2);
    await bridge.computerLive.hideCapsule(sessionId);
    capsule.isVisible.mockReturnValue(false);
  });

  it("stops only the visible capsule session if its owner is gone, and ignores a stale hide from another pane", async () => {
    const win = native.liveCapsuleWin;
    const send = native.win.webContents.send;
    const stop = native.effects.computerEmergencyStop;
    stop.mockClear();
    win.isVisible.mockReturnValue(true);
    send.mockClear();
    try {
      await bridge.computerLive.showCapsule({ sessionId: "first", liveRunId: "run-a", status: "guide" });
      await bridge.computerLive.showCapsule({ sessionId: "second", liveRunId: "run-b", status: "guide" });
      await bridge.computerLive.hideCapsule("first");
      await expect(
        bridge.computerLive.updateCapsuleState({ sessionId: "second", label: "Preview" }),
      ).resolves.toMatchObject({ sessionId: "second" });
      const handler = native.handlers.get("ramulus:live-capsule-action");
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      const press = { kind: "emergency-stop", sessionId: "second", liveRunId: "run-b" };
      expect(handler?.(event, { ...press, sessionId: "first" })).toBe(false);
      expect(handler?.(event, { ...press, liveRunId: "run-a" })).toBe(false);
      expect(handler?.(event, { ...press, sessionId: "all" })).toBe(false);
      expect(handler?.(event, { kind: "emergency-stop" })).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      native.win.isDestroyed.mockReturnValue(true);
      expect(handler?.(event, press)).toBe(true);
      expect(handler?.(event, press)).toBe(false);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(stop).toHaveBeenCalledWith(
        "second",
        "live_capsule_emergency_stop",
        expect.any(AbortSignal),
        expect.any(String),
      );
      expect(send).not.toHaveBeenCalledWith("computer:live-capsule-action", expect.anything());
      await vi.waitFor(() =>
        expect(win.webContents.send).toHaveBeenCalledWith(
          "ramulus:live-capsule-state",
          expect.objectContaining({ state: expect.objectContaining({ sessionId: "second", status: "stopped" }) }),
        ),
      );
    } finally {
      native.win.isDestroyed.mockReturnValue(false);
      win.isVisible.mockReturnValue(false);
      await bridge.computerLive.hideCapsule("second");
    }
  });

  it("bridges Computer Live capsule lifecycle and global emergency stop shortcut safely", async () => {
    native.liveCapsuleWin.showInactive.mockClear();
    native.liveCapsuleWin.focus.mockClear();
    native.liveCapsuleWin.hide.mockClear();
    native.liveCapsuleWin.webContents.send.mockClear();
    native.win.webContents.send.mockClear();

    const shown = await bridge.computerLive.showCapsule({
      sessionId: "live-1",
      status: "guide",
      voiceLevel: 0.4,
      voiceActive: true,
    });
    expect(shown).toMatchObject({
      sessionId: "live-1",
      status: "guide",
      subMode: "guide",
      voiceLevel: 0.4,
      voiceActive: true,
    });
    expect(native.liveCapsuleWin.showInactive).toHaveBeenCalledTimes(1);
    expect(native.liveCapsuleWin.focus).not.toHaveBeenCalled();

    const updated = await bridge.computerLive.updateCapsuleState({
      status: "act",
      voiceLevel: 0.85,
    });
    expect(updated).toMatchObject({ status: "act", subMode: "act", voiceLevel: 0.85 });
    await expect(bridge.computerLive.updateCapsuleState({ sessionId: "another-session" })).rejects.toThrow(
      "live_capsule_inactive",
    );

    // Rebind the global emergency stop shortcut and trigger its OS callback
    const rebound = await bridge.computerLive.setEmergencyShortcut("CommandOrControl+Shift+E");
    expect(rebound).toEqual({
      registered: true,
      accelerator: "CommandOrControl+Shift+E",
      error: null,
    });
    const shortcutCall = native.effects.registerGlobalShortcut.mock.calls.find(
      ([acc]) => acc === "CommandOrControl+Shift+E",
    );
    expect(shortcutCall).toBeDefined();
    const triggerCb = shortcutCall?.[1] as (() => void) | undefined;
    expect(triggerCb).toBeTypeOf("function");

    triggerCb?.();
    await vi.waitFor(() => {
      expect(native.effects.computerEmergencyStop).toHaveBeenCalledWith(
        "all",
        "desktop_global_shortcut",
        expect.any(AbortSignal),
        expect.any(String),
      );
    });
    expect(native.win.webContents.send).toHaveBeenCalledWith(
      "computer:emergency-stop-triggered",
      expect.objectContaining({
        sessionId: "all",
        reason: "desktop_global_shortcut",
        source: "global_shortcut",
        delivery: "pending",
      }),
    );
    await vi.waitFor(() =>
      expect(native.win.webContents.send).toHaveBeenCalledWith(
        "computer:emergency-stop-triggered",
        expect.objectContaining({ delivery: "confirmed", sessionId: "all" }),
      ),
    );
    expect(native.liveCapsuleWin.webContents.send).toHaveBeenLastCalledWith(
      "ramulus:live-capsule-state",
      expect.objectContaining({
        state: expect.objectContaining({ status: "stopped", voiceLevel: 0, voiceActive: false }),
      }),
    );

    await bridge.computerLive.hideCapsule();
    expect(native.liveCapsuleWin.hide).toHaveBeenCalledTimes(1);
  });
});
