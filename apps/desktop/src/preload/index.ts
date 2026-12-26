// Preload: the only bridge between the renderer and the main process. Exposes narrow, typed calls.

import type {
  LocalHostAction,
  LocalHostConnection,
  LocalHostDeferRestartRequest,
  LocalHostDeferRestartResult,
  LocalHostOperation,
  LocalHostRecoveryRequest,
  LocalHostRecoveryResult,
  LocalHostReview,
  LocalHostStatus,
} from "@ramulus/host-service";
import { isLocale, type Locale } from "@ramulus/i18n/locales";
import type {
  BrowserActivity,
  BrowserActivityAction,
  BrowserAppearanceOverride,
  BrowserCaptureResult,
  BrowserCookieImportResult,
  BrowserDevToolsOptions,
  BrowserDiscoveredServer,
  BrowserElementRect,
  BrowserExtensionInfo,
  BrowserFoundInPage,
  BrowserHoverHit,
  BrowserInspectedElement,
  BrowserInspectionTarget,
  BrowserLocalImportRequest,
  BrowserLocalImportResult,
  CopyClientFileInput,
  CopyClientImageInput,
  DesktopDeepLinkPayload,
  DesktopMenuAction,
  DesktopNotificationClickPayload,
  DesktopOpenFilePayload,
  DesktopQuickEntryPayload,
  DesktopScreenCaptureResult,
  DesktopTrayAction,
  DesktopTrayState,
  DesktopUpdateStatus,
  DetectedLocalBrowser,
  ForwardedShortcutEvent,
  LocalNetworkTestResult,
  ResolvedWindowAppearance,
  SaveClientFileMode,
  SaveClientFileResult,
  SystemPermissionActionResult,
  SystemPermissionGuideOpenOptions,
  SystemPermissionGuideState,
  SystemPermissionId,
  SystemPermissionResetResult,
  SystemPermissionsSnapshot,
  SystemPrivacyPane,
  WindowAppearance,
  WindowEvent,
  WindowIdentity,
  WorkbenchDesktopShellAdapter,
  WorkbenchNotificationPayload,
  WorkbenchSystemPermissionsAdapter,
} from "@ramulus/workbench-ui";
import { contextBridge, ipcRenderer, webFrame } from "electron";
import type { ComputerEmergencyStopPayload, EmergencyShortcutResult } from "../main/computer-live-safety.ts";
import type {
  LiveCapsuleAction,
  LiveCapsuleRenderPayload,
  LiveCapsuleState,
  LiveCapsuleStatePatch,
  LiveCapsuleSubmission,
} from "../main/live-capsule.ts";
import { attachStudioPopup, attachStudioWorkbench } from "./studio.ts";

export interface RamulusDesktopBrowserBridge {
  browserActivity(profileId: string, action?: BrowserActivityAction): Promise<BrowserActivity>;
  onBrowserActivity(listener: (profileId: string, activeDownloads: number) => void): () => void;
  onSearchSelection(listener: (guestId: number, query: string) => void): () => void;

  discoverServers(workspacePath?: string | null): Promise<BrowserDiscoveredServer[]>;
  capturePage(guestId: number, rect?: BrowserElementRect): Promise<BrowserCaptureResult>;
  copyImage(dataUrl: string): Promise<void>;
  copyText(text: string): Promise<void>;
  saveImage(dataUrl: string, defaultName: string): Promise<string | null>;
  inspectAt(guestId: number, target: BrowserInspectionTarget): Promise<BrowserInspectedElement | null>;
  inspectHover(guestId: number, x: number, y: number): Promise<BrowserHoverHit | null>;
  warmInspector(guestId: number): Promise<void>;
  measureLocked(guestId: number, depth: number): Promise<BrowserElementRect | null>;
  sendWheel(guestId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  setAppearance(guestId: number, appearance: BrowserAppearanceOverride): Promise<void>;
  devTools(guestId: number, action: "toggle" | "open" | "close", options?: BrowserDevToolsOptions): Promise<boolean>;
  findInPage(
    guestId: number,
    text: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ): Promise<void>;
  stopFindInPage(guestId: number): Promise<void>;
  importCookies(profileId: string, rawText: string, defaultUrl?: string): Promise<BrowserCookieImportResult>;
  detectLocalBrowsers(): Promise<DetectedLocalBrowser[]>;
  importFromLocalBrowser(request: BrowserLocalImportRequest): Promise<BrowserLocalImportResult>;
  pickImportFile(kind: "cookies" | "bookmarks"): Promise<{ name: string; content: string } | null>;
  clearProfileData(profileId: string, kinds: ("cookies" | "cache" | "storage")[]): Promise<void>;
  deleteProfile(profileId: string): Promise<void>;
  bindSession(guestId: number, sessionId: string | null): Promise<void>;
  setGuestVisibility(guestId: number, visible: boolean): Promise<void>;
  listExtensions(profileId: string): Promise<BrowserExtensionInfo[]>;
  loadExtension(profileId: string): Promise<BrowserExtensionInfo | null>;
  removeExtension(profileId: string, extensionId: string): Promise<void>;
  onOpenTab(listener: (payload: { guestId: number; url: string }) => void): () => void;
  onFoundInPage(listener: (payload: BrowserFoundInPage) => void): () => void;
  onDevToolsChanged(listener: (payload: { guestId: number; open: boolean }) => void): () => void;
  onErrorCountChanged(listener: (payload: { guestId: number; errors: number; warnings: number }) => void): () => void;
  onPasskeyHint(listener: (guestId: number) => void): () => void;
  onGuestCrashed(listener: (payload: { guestId: number; reason: string }) => void): () => void;
  onMediaChanged(listener: (payload: { guestId: number; audible: boolean }) => void): () => void;
}

export interface QuickEntryVoiceTranscribeResult {
  ok: boolean;
  text?: string;
  modelLabel?: string | null;
  code?: "host_offline" | "no_model" | "no_engine" | "empty_audio" | "empty_transcript" | "transcribe_failed";
  message?: string;
}

export interface RamulusQuickEntryBridge {
  submit(payload: DesktopQuickEntryPayload): Promise<boolean>;
  close(): Promise<void>;
  snapScreen(): Promise<DesktopScreenCaptureResult | null>;
  transcribeAudio(input: {
    audio: Uint8Array;
    mime: string;
    fileName: string;
  }): Promise<QuickEntryVoiceTranscribeResult>;
  openSettings(target: "voice" | "systemPermissions"): Promise<void>;
  getState(): Promise<unknown>;
  onState(listener: (payload: unknown) => void): () => void;
  onThemeChange(listener: (dark: boolean) => void): () => void;
  onLocaleChange(listener: (locale: Locale) => void): () => void;
  onShow(listener: () => void): () => void;
}

export interface RamulusTrayPanelBridge {
  getState(): Promise<unknown>;
  dispatch(cmd: unknown): Promise<boolean>;
  resize(height: number): Promise<void>;
  close(): Promise<void>;
  onState(listener: (payload: unknown) => void): () => void;
  onThemeChange(listener: (dark: boolean) => void): () => void;
}

export interface RamulusLiveCapsuleBridge {
  getState(): Promise<LiveCapsuleRenderPayload>;
  dispatchAction(
    action:
      | LiveCapsuleAction
      | { kind: "edit" | "dismiss"; sessionId: string; liveRunId: string }
      | { kind: "dock"; edge: "top" | "bottom"; sessionId: string; liveRunId?: string | null }
      | { kind: "controls"; open: boolean; sessionId: string; liveRunId?: string | null },
  ): Promise<boolean | LiveCapsuleSubmission["status"]>;
  onState(listener: (payload: LiveCapsuleRenderPayload) => void): () => void;
  onThemeChange(listener: (dark: boolean) => void): () => void;
}

export interface RamulusDesktopComputerLiveBridge {
  showCapsule(state?: LiveCapsuleStatePatch): Promise<LiveCapsuleState>;
  hideCapsule(sessionId?: string): Promise<void>;
  updateCapsuleState(patch: LiveCapsuleStatePatch): Promise<LiveCapsuleState>;
  setEmergencyShortcut(accelerator: string): Promise<EmergencyShortcutResult>;
  getLaunchShortcut(): Promise<string | null>;
  resolveCapsuleSubmission(result: LiveCapsuleSubmission): Promise<void>;
  onCapsuleAction(listener: (action: LiveCapsuleAction) => void): () => void;
  onEmergencyStop(listener: (event: ComputerEmergencyStopPayload) => void): () => void;
}

export interface RamulusDesktopBridge {
  host(authenticate?: boolean): Promise<LocalHostConnection>;
  localHostStatus(): Promise<LocalHostStatus>;
  diagnoseLocalHost(): Promise<LocalHostStatus>;
  recoverLocalHost(request: LocalHostRecoveryRequest): Promise<LocalHostRecoveryResult>;
  revealLocalHostLog(): Promise<boolean>;
  reviewLocalHost(action: LocalHostAction): Promise<LocalHostReview>;
  applyLocalHost(review: LocalHostReview): Promise<LocalHostOperation>;
  deferRestartLocalHost(request?: LocalHostDeferRestartRequest): Promise<LocalHostDeferRestartResult>;
  cancelDeferredRestartLocalHost(): Promise<LocalHostStatus>;
  localHostOperation(id: string): Promise<LocalHostOperation | null>;
  loadHostBindings(): Promise<string | null>;
  saveHostBindings(json: string): Promise<void>;
  pickFolder(): Promise<string | null>;
  pickFolders(opts?: { defaultPath?: string }): Promise<string[]>;
  openExternal(url: string): Promise<void>;
  openSystemPrivacySettings(pane: SystemPrivacyPane): Promise<boolean>;
  systemPermissions: WorkbenchSystemPermissionsAdapter;
  refreshComputerRuntime(): Promise<boolean>;
  revealPath(path: string): Promise<void>;
  saveFile(payload: {
    filename: string;
    mimeType?: string;
    mode?: SaveClientFileMode;
    bytes?: Uint8Array;
    text?: string;
    url?: string;
    localPath?: string;
  }): Promise<SaveClientFileResult>;
  copyFile(payload: CopyClientFileInput): Promise<boolean>;
  copyImage(payload: CopyClientImageInput): Promise<boolean>;
  setWindowAppearance(appearance: WindowAppearance, bgColor?: string): Promise<ResolvedWindowAppearance>;
  setWindowTranslucency(enabled: boolean, bgColor?: string): Promise<boolean>;
  micaSupported?: boolean;
  setWindowZoomFactor(factor: number, headerHeight?: number): void;
  appMenu?: import("@ramulus/workbench-ui").WindowHints["appMenu"];
  getWindowFullscreen(): Promise<boolean>;
  toggleWindowFullscreen(): Promise<void>;
  onWindowFullscreenChanged(listener: (active: boolean) => void): () => void;
  onWindowResizePhase?(listener: (active: boolean) => void): () => void;
  onWindowActivity?(listener: (inactive: boolean) => void): () => void;
  notify(payload: WorkbenchNotificationPayload): Promise<boolean>;
  dismissNotification(tag: string): Promise<void>;
  consumePendingDeepLinks(): Promise<DesktopDeepLinkPayload[]>;
  onPowerResume(listener: () => void): () => void;
  onPowerSuspend(listener: () => void): () => void;
  onMenuAction(listener: (action: DesktopMenuAction) => void): () => void;
  onWebviewShortcut(listener: (event: ForwardedShortcutEvent) => void): () => void;
  onNotificationClick(listener: (payload: DesktopNotificationClickPayload) => void): () => void;
  onTrayAction(listener: (action: DesktopTrayAction) => void): () => void;
  onDeepLink(listener: (payload: DesktopDeepLinkPayload) => void): () => void;
  onOpenFile(listener: (payload: DesktopOpenFilePayload) => void): () => void;
  onQuickEntrySubmit(listener: (payload: DesktopQuickEntryPayload) => void): () => void;
  desktop: WorkbenchDesktopShellAdapter;
  browser: RamulusDesktopBrowserBridge;
  computerLive: RamulusDesktopComputerLiveBridge;
  sandboxFrame: {
    register(html: string): Promise<{ id: string; url: string }>;
    release(id: string): Promise<void>;
  };
  platform: string;
}

const isMainFrame = Boolean(process.isMainFrame);
const isQuickEntryWindow = Array.isArray(process.argv) && process.argv.includes("--ramulus-quick-entry");
const isTrayPanelWindow = Array.isArray(process.argv) && process.argv.includes("--ramulus-tray-panel");
const isLiveCapsuleWindow = Array.isArray(process.argv) && process.argv.includes("--ramulus-live-capsule");

const quickEntryBridge: RamulusQuickEntryBridge = {
  submit: (payload) => ipcRenderer.invoke("ramulus:quick-entry-submit", payload),
  close: () => ipcRenderer.invoke("ramulus:quick-entry-close"),
  snapScreen: () => ipcRenderer.invoke("ramulus:quick-entry-snap"),
  transcribeAudio: (input) => ipcRenderer.invoke("ramulus:quick-entry-voice-transcribe", input),
  openSettings: (target) => ipcRenderer.invoke("ramulus:quick-entry-open-settings", target),
  getState: () => ipcRenderer.invoke("ramulus:quick-entry-get-state"),
  onState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (payload && typeof payload === "object") listener(payload);
    };
    ipcRenderer.on("ramulus:quick-entry-state", handler);
    return () => ipcRenderer.removeListener("ramulus:quick-entry-state", handler);
  },
  onThemeChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: unknown) => {
      if (typeof dark === "boolean") listener(dark);
    };
    ipcRenderer.on("ramulus:quick-entry-theme", handler);
    return () => ipcRenderer.removeListener("ramulus:quick-entry-theme", handler);
  },
  onLocaleChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, locale: unknown) => {
      if (isLocale(locale)) listener(locale);
    };
    ipcRenderer.on("ramulus:quick-entry-locale", handler);
    return () => ipcRenderer.removeListener("ramulus:quick-entry-locale", handler);
  },
  onShow: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("ramulus:quick-entry-show", handler);
    return () => ipcRenderer.removeListener("ramulus:quick-entry-show", handler);
  },
};

const trayPanelBridge: RamulusTrayPanelBridge = {
  getState: () => ipcRenderer.invoke("ramulus:tray-panel-get-state"),
  dispatch: (cmd) => ipcRenderer.invoke("ramulus:tray-panel-action", cmd),
  resize: (height) => ipcRenderer.invoke("ramulus:tray-panel-resize", height),
  close: () => ipcRenderer.invoke("ramulus:tray-panel-close"),
  onState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (payload && typeof payload === "object") listener(payload);
    };
    ipcRenderer.on("ramulus:tray-panel-state", handler);
    return () => ipcRenderer.removeListener("ramulus:tray-panel-state", handler);
  },
  onThemeChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: unknown) => {
      if (typeof dark === "boolean") listener(dark);
    };
    ipcRenderer.on("ramulus:tray-panel-theme", handler);
    return () => ipcRenderer.removeListener("ramulus:tray-panel-theme", handler);
  },
};

const liveCapsuleBridge: RamulusLiveCapsuleBridge = {
  getState: () => ipcRenderer.invoke("ramulus:live-capsule-get-state"),
  dispatchAction: (action) => ipcRenderer.invoke("ramulus:live-capsule-action", action),
  onState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (payload && typeof payload === "object" && "state" in payload) {
        listener(payload as LiveCapsuleRenderPayload);
      }
    };
    ipcRenderer.on("ramulus:live-capsule-state", handler);
    return () => ipcRenderer.removeListener("ramulus:live-capsule-state", handler);
  },
  onThemeChange: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: unknown) => {
      if (typeof dark === "boolean") listener(dark);
    };
    ipcRenderer.on("ramulus:live-capsule-theme", handler);
    return () => ipcRenderer.removeListener("ramulus:live-capsule-theme", handler);
  },
};

function windowIdentity(): WindowIdentity | undefined {
  const prefix = "--ramulus-window=";
  const raw = process.argv?.find((value) => value.startsWith(prefix))?.slice(prefix.length);
  if (!raw) return;
  try {
    const identity = JSON.parse(raw);
    if (
      /^(initial|[a-f0-9-]{36})$/.test(identity.id) &&
      ["workbench", "float"].includes(identity.kind) &&
      typeof identity.compact === "boolean" &&
      typeof identity.pinned === "boolean"
    )
      return identity;
  } catch {}
}
const identity = windowIdentity();
const bridge: RamulusDesktopBridge = {
  host: (authenticate = true) => ipcRenderer.invoke("ramulus:host", authenticate),
  localHostStatus: () => ipcRenderer.invoke("ramulus:local-host-status"),
  diagnoseLocalHost: () => ipcRenderer.invoke("ramulus:local-host-diagnose"),
  recoverLocalHost: (request) => ipcRenderer.invoke("ramulus:local-host-recover", request),
  revealLocalHostLog: () => ipcRenderer.invoke("ramulus:local-host-reveal-log"),
  reviewLocalHost: (action) => ipcRenderer.invoke("ramulus:local-host-review", action),
  applyLocalHost: (review) => ipcRenderer.invoke("ramulus:local-host-apply", review.id),
  deferRestartLocalHost: (request) => ipcRenderer.invoke("ramulus:local-host-defer-restart", request),
  cancelDeferredRestartLocalHost: () => ipcRenderer.invoke("ramulus:local-host-cancel-deferred-restart"),
  localHostOperation: (id) => ipcRenderer.invoke("ramulus:local-host-operation", id),
  loadHostBindings: () => ipcRenderer.invoke("ramulus:load-host-bindings"),
  saveHostBindings: (json) => ipcRenderer.invoke("ramulus:save-host-bindings", json),
  pickFolder: () => ipcRenderer.invoke("ramulus:pick-folder"),
  pickFolders: (opts) => ipcRenderer.invoke("ramulus:pick-folders", opts),
  openExternal: (url) => ipcRenderer.invoke("ramulus:open-external", url),
  openSystemPrivacySettings: (pane) => ipcRenderer.invoke("ramulus:open-system-privacy", pane),
  systemPermissions: {
    inspect: (): Promise<SystemPermissionsSnapshot> => ipcRenderer.invoke("ramulus:system-permissions-inspect"),
    request: (id: SystemPermissionId): Promise<SystemPermissionActionResult> =>
      ipcRenderer.invoke("ramulus:system-permissions-request", id),
    openSettings: (id: SystemPermissionId): Promise<boolean> =>
      ipcRenderer.invoke("ramulus:system-permissions-open-settings", id),
    testLocalNetwork: (target?: string | null): Promise<LocalNetworkTestResult> =>
      ipcRenderer.invoke("ramulus:system-permissions-test-local-network", target ?? null),
    resetPermission: (id: SystemPermissionId): Promise<SystemPermissionResetResult> =>
      ipcRenderer.invoke("ramulus:system-permissions-reset", id),
    relaunchApp: (): Promise<boolean> => ipcRenderer.invoke("ramulus:desktop-relaunch"),
    ...(process.platform === "darwin"
      ? {
          openDragGuide: (opts: SystemPermissionGuideOpenOptions): Promise<boolean> =>
            ipcRenderer.invoke("ramulus:system-permissions-guide-open", opts),
          closeDragGuide: (): Promise<boolean> => ipcRenderer.invoke("ramulus:system-permissions-guide-close"),
          getDragGuideState: (): Promise<SystemPermissionGuideState> =>
            ipcRenderer.invoke("ramulus:system-permissions-guide-state"),
          onDragGuideChange: (listener: (state: SystemPermissionGuideState) => void) => {
            const handler = (_event: Electron.IpcRendererEvent, state: unknown) => {
              if (state && typeof state === "object") listener(state as SystemPermissionGuideState);
            };
            ipcRenderer.on("ramulus:system-permissions-guide-state", handler);
            return () => ipcRenderer.removeListener("ramulus:system-permissions-guide-state", handler);
          },
          onPermissionsChanged: (listener: (snapshot: SystemPermissionsSnapshot) => void) => {
            const handler = (_event: Electron.IpcRendererEvent, snap: unknown) => {
              if (snap && typeof snap === "object") listener(snap as SystemPermissionsSnapshot);
            };
            ipcRenderer.on("ramulus:system-permissions-updated", handler);
            return () => ipcRenderer.removeListener("ramulus:system-permissions-updated", handler);
          },
          revealAppBundle: (): Promise<boolean> => ipcRenderer.invoke("ramulus:system-permissions-reveal-app"),
        }
      : {}),
  },
  refreshComputerRuntime: () => ipcRenderer.invoke("ramulus:refresh-computer-runtime"),
  revealPath: (path) => ipcRenderer.invoke("ramulus:reveal-path", path),
  saveFile: (payload) => ipcRenderer.invoke("ramulus:save-file", payload),
  copyFile: (payload) => ipcRenderer.invoke("ramulus:copy-file", payload),
  copyImage: (payload) => ipcRenderer.invoke("ramulus:copy-image", payload),
  setWindowAppearance: (appearance, bgColor) => ipcRenderer.invoke("ramulus:set-appearance", appearance, bgColor),
  ...(process.platform === "win32"
    ? {
        appMenu: {
          showNative: () => ipcRenderer.invoke("ramulus:show-app-menu"),
          getItems: () => ipcRenderer.invoke("ramulus:get-app-menu"),
          runItem: (path: number[]) => ipcRenderer.invoke("ramulus:run-app-menu-item", path),
        },
      }
    : {}),
  getWindowFullscreen: () => ipcRenderer.invoke("ramulus:window-fullscreen"),
  toggleWindowFullscreen: () => ipcRenderer.invoke("ramulus:toggle-window-fullscreen"),
  onWindowFullscreenChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, active: boolean) => listener(active);
    ipcRenderer.on("ramulus:window-fullscreen-changed", handler);
    return () => ipcRenderer.removeListener("ramulus:window-fullscreen-changed", handler);
  },
  onWindowResizePhase: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, active: unknown) => {
      if (typeof active === "boolean") listener(active);
    };
    ipcRenderer.on("ramulus:window-resize-phase", handler);
    return () => ipcRenderer.removeListener("ramulus:window-resize-phase", handler);
  },
  onWindowActivity: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, inactive: unknown) => {
      if (typeof inactive === "boolean") listener(inactive);
    };
    ipcRenderer.on("ramulus:window-activity", handler);
    return () => ipcRenderer.removeListener("ramulus:window-activity", handler);
  },
  setWindowTranslucency: (enabled, bgColor) => ipcRenderer.invoke("ramulus:set-translucency", enabled, bgColor),
  setWindowZoomFactor: (factor, headerHeight) => {
    const clamped = typeof factor === "number" && Number.isFinite(factor) ? Math.max(0.5, Math.min(2.5, factor)) : 1;
    if (isMainFrame) {
      webFrame.setZoomFactor(clamped);
    }
    const hdr =
      typeof headerHeight === "number" && Number.isFinite(headerHeight)
        ? Math.max(32, Math.min(72, Math.round(headerHeight)))
        : undefined;
    void ipcRenderer.invoke("ramulus:set-window-zoom", clamped, hdr).catch(() => {});
  },
  notify: (payload) => ipcRenderer.invoke("ramulus:notify", payload),
  dismissNotification: (tag) => ipcRenderer.invoke("ramulus:notify-dismiss", tag),
  consumePendingDeepLinks: () => ipcRenderer.invoke("ramulus:consume-pending-deep-links"),
  onPowerResume: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("ramulus:power-resume", handler);
    return () => ipcRenderer.removeListener("ramulus:power-resume", handler);
  },
  onPowerSuspend: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("ramulus:power-suspend", handler);
    return () => ipcRenderer.removeListener("ramulus:power-suspend", handler);
  },
  onMenuAction: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, action: DesktopMenuAction) => {
      if (typeof action === "string") listener(action);
    };
    ipcRenderer.on("ramulus:menu-action", handler);
    return () => ipcRenderer.removeListener("ramulus:menu-action", handler);
  },
  onWebviewShortcut: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: ForwardedShortcutEvent) => {
      if (payload && typeof payload.key === "string") listener(payload);
    };
    ipcRenderer.on("ramulus:webview-shortcut", handler);
    return () => ipcRenderer.removeListener("ramulus:webview-shortcut", handler);
  },
  onNotificationClick: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopNotificationClickPayload) => {
      if (payload && typeof payload === "object") listener(payload);
    };
    ipcRenderer.on("ramulus:notification-click", handler);
    return () => ipcRenderer.removeListener("ramulus:notification-click", handler);
  },
  onTrayAction: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, action: DesktopTrayAction) => {
      if (action && typeof action === "object" && typeof action.kind === "string") listener(action);
    };
    ipcRenderer.on("ramulus:tray-action", handler);
    return () => ipcRenderer.removeListener("ramulus:tray-action", handler);
  },
  onDeepLink: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopDeepLinkPayload) => {
      if (payload && typeof payload === "object" && typeof payload.url === "string") listener(payload);
    };
    ipcRenderer.on("ramulus:deep-link", handler);
    return () => ipcRenderer.removeListener("ramulus:deep-link", handler);
  },
  onOpenFile: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopOpenFilePayload) => {
      if (payload && typeof payload === "object" && typeof payload.path === "string") listener(payload);
    };
    ipcRenderer.on("ramulus:open-file", handler);
    return () => ipcRenderer.removeListener("ramulus:open-file", handler);
  },
  onQuickEntrySubmit: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopQuickEntryPayload) => {
      if (payload && typeof payload === "object" && typeof payload.text === "string") listener(payload);
    };
    ipcRenderer.on("ramulus:quick-entry-submit", handler);
    return () => ipcRenderer.removeListener("ramulus:quick-entry-submit", handler);
  },
  desktop: {
    ...(identity
      ? {
          windows: {
            identity,
            send: (action) => ipcRenderer.invoke("ramulus:windows", action),
            listen: (listener) => {
              const handler = (_event: Electron.IpcRendererEvent, event: WindowEvent) => listener(event);
              ipcRenderer.on("ramulus:windows", handler);
              return () => ipcRenderer.removeListener("ramulus:windows", handler);
            },
          },
        }
      : {}),
    getPreferences: () => ipcRenderer.invoke("ramulus:desktop-get-prefs"),
    inspectPreferences: (shortcut) => ipcRenderer.invoke("ramulus:desktop-pref-status", shortcut),
    setPreferences: (patch) => ipcRenderer.invoke("ramulus:desktop-set-prefs", patch),
    updateTrayState: (state: DesktopTrayState) => ipcRenderer.invoke("ramulus:desktop-tray-state", state),
    setLocale: (locale: Locale) => ipcRenderer.invoke("ramulus:desktop-set-locale", locale),
    setShortcutBindings: (bindings) => ipcRenderer.invoke("ramulus:desktop-shortcut-bindings", bindings),
    captureScreen: (mode) => ipcRenderer.invoke("ramulus:desktop-capture-screen", mode),
    openQuickEntry: () => ipcRenderer.invoke("ramulus:desktop-open-quick-entry"),
    exportDiagnostics: () => ipcRenderer.invoke("ramulus:desktop-export-diagnostics"),
    updater: {
      status: () => ipcRenderer.invoke("ramulus:desktop-updater-status"),
      check: () => ipcRenderer.invoke("ramulus:desktop-updater-check"),
      download: (channel, version) => ipcRenderer.invoke("ramulus:desktop-updater-download", channel, version),
      install: () => ipcRenderer.invoke("ramulus:desktop-updater-install"),
      dismiss: () => ipcRenderer.invoke("ramulus:desktop-updater-dismiss"),
      onStatus: (listener) => {
        const handler = (_event: Electron.IpcRendererEvent, status: DesktopUpdateStatus) => {
          if (status && typeof status === "object" && typeof status.state === "string") listener(status);
        };
        ipcRenderer.on("ramulus:update-status", handler);
        return () => ipcRenderer.removeListener("ramulus:update-status", handler);
      },
    },
  },
  browser: {
    discoverServers: (workspacePath) => ipcRenderer.invoke("ramulus:browser-discover-servers", workspacePath),
    capturePage: (guestId, rect) => ipcRenderer.invoke("ramulus:browser-capture", guestId, rect),
    copyImage: (dataUrl) => ipcRenderer.invoke("ramulus:browser-copy-image", dataUrl),
    copyText: (text) => ipcRenderer.invoke("ramulus:browser-copy-text", text),
    saveImage: (dataUrl, defaultName) => ipcRenderer.invoke("ramulus:browser-save-image", dataUrl, defaultName),
    inspectAt: (guestId, target) => ipcRenderer.invoke("ramulus:browser-inspect-at", guestId, target),
    inspectHover: (guestId, x, y) => ipcRenderer.invoke("ramulus:browser-inspect-hover", guestId, x, y),
    warmInspector: (guestId) => ipcRenderer.invoke("ramulus:browser-warm-inspector", guestId),
    measureLocked: (guestId, depth) => ipcRenderer.invoke("ramulus:browser-measure-locked", guestId, depth),
    sendWheel: (guestId, x, y, deltaX, deltaY) =>
      ipcRenderer.invoke("ramulus:browser-wheel", guestId, x, y, deltaX, deltaY),
    setAppearance: (guestId, appearance) => ipcRenderer.invoke("ramulus:browser-set-appearance", guestId, appearance),
    devTools: (guestId, action, options) => ipcRenderer.invoke("ramulus:browser-devtools", guestId, action, options),
    findInPage: (guestId, text, options) => ipcRenderer.invoke("ramulus:browser-find", guestId, text, options),
    stopFindInPage: (guestId) => ipcRenderer.invoke("ramulus:browser-stop-find", guestId),
    importCookies: (profileId, rawText, defaultUrl) =>
      ipcRenderer.invoke("ramulus:browser-import-cookies", profileId, rawText, defaultUrl),
    detectLocalBrowsers: () => ipcRenderer.invoke("ramulus:browser-detect-local"),
    importFromLocalBrowser: (request) => ipcRenderer.invoke("ramulus:browser-import-local", request),
    pickImportFile: (kind) => ipcRenderer.invoke("ramulus:browser-pick-import-file", kind),
    clearProfileData: (profileId, kinds) => ipcRenderer.invoke("ramulus:browser-clear-profile", profileId, kinds),
    deleteProfile: (profileId) => ipcRenderer.invoke("ramulus:browser-delete-profile", profileId),
    bindSession: (guestId, sessionId) => ipcRenderer.invoke("ramulus:browser-bind-session", guestId, sessionId),
    setGuestVisibility: (guestId, visible) => ipcRenderer.invoke("ramulus:browser-set-visibility", guestId, visible),
    listExtensions: (profileId) => ipcRenderer.invoke("ramulus:browser-extensions-list", profileId),
    loadExtension: (profileId) => ipcRenderer.invoke("ramulus:browser-extensions-load", profileId),
    removeExtension: (profileId, extensionId) =>
      ipcRenderer.invoke("ramulus:browser-extensions-remove", profileId, extensionId),
    browserActivity: (id, action) => ipcRenderer.invoke("ramulus:browser-activity", id, action),
    onBrowserActivity: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, id: string, count: number) => listener(id, count);
      ipcRenderer.on("ramulus:browser-activity-changed", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-activity-changed", handler);
    },
    onSearchSelection: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, id: number, query: string) => listener(id, query);
      ipcRenderer.on("ramulus:browser-search-selection", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-search-selection", handler);
    },
    onOpenTab: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { guestId: number; url: string }) => {
        if (payload && typeof payload.guestId === "number" && typeof payload.url === "string") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-open-tab", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-open-tab", handler);
    },
    onFoundInPage: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: BrowserFoundInPage) => {
        if (payload && typeof payload.guestId === "number") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-found-in-page", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-found-in-page", handler);
    },
    onDevToolsChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { guestId: number; open: boolean }) => {
        if (payload && typeof payload.guestId === "number" && typeof payload.open === "boolean") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-devtools-changed", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-devtools-changed", handler);
    },
    onErrorCountChanged: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: { guestId: number; errors: number; warnings: number },
      ) => {
        if (payload && typeof payload.guestId === "number" && typeof payload.errors === "number") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-error-count", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-error-count", handler);
    },
    onPasskeyHint: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, guestId: number) => {
        if (Number.isSafeInteger(guestId)) listener(guestId);
      };
      ipcRenderer.on("ramulus:browser-passkey-hint", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-passkey-hint", handler);
    },
    onGuestCrashed: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { guestId: number; reason: string }) => {
        if (payload && typeof payload.guestId === "number" && typeof payload.reason === "string") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-guest-crashed", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-guest-crashed", handler);
    },
    onMediaChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { guestId: number; audible: boolean }) => {
        if (payload && typeof payload.guestId === "number" && typeof payload.audible === "boolean") listener(payload);
      };
      ipcRenderer.on("ramulus:browser-media-changed", handler);
      return () => ipcRenderer.removeListener("ramulus:browser-media-changed", handler);
    },
  },
  computerLive: {
    showCapsule: (state) => ipcRenderer.invoke("computer:live-capsule-show", state),
    hideCapsule: (sessionId) =>
      sessionId === undefined
        ? ipcRenderer.invoke("computer:live-capsule-hide")
        : ipcRenderer.invoke("computer:live-capsule-hide", sessionId),
    updateCapsuleState: (patch) => ipcRenderer.invoke("computer:live-capsule-update", patch),
    setEmergencyShortcut: (accelerator) => ipcRenderer.invoke("computer:set-emergency-shortcut", accelerator),
    getLaunchShortcut: () => ipcRenderer.invoke("computer:live-launch-shortcut"),
    resolveCapsuleSubmission: (result) => ipcRenderer.invoke("computer:live-capsule-submitted", result),
    onCapsuleAction: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (
          payload &&
          typeof payload === "object" &&
          "kind" in payload &&
          (payload.kind === "toggle-submode" ||
            payload.kind === "handoff-bg" ||
            payload.kind === "emergency-stop" ||
            payload.kind === "open-task" ||
            payload.kind === "submit" ||
            payload.kind === "microphone")
        ) {
          listener(payload as LiveCapsuleAction);
        }
      };
      ipcRenderer.on("computer:live-capsule-action", handler);
      return () => ipcRenderer.removeListener("computer:live-capsule-action", handler);
    },
    onEmergencyStop: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (payload && typeof payload === "object" && "reason" in payload && typeof payload.reason === "string") {
          listener(payload as ComputerEmergencyStopPayload);
        }
      };
      ipcRenderer.on("computer:emergency-stop-triggered", handler);
      return () => ipcRenderer.removeListener("computer:emergency-stop-triggered", handler);
    },
  },
  sandboxFrame: {
    register: (html: string) => ipcRenderer.invoke("ramulus:sandbox-frame-register", html),
    release: (id: string) => ipcRenderer.invoke("ramulus:sandbox-frame-release", id),
  },
  platform: process.platform,
  micaSupported: process.platform === "win32" && process.argv.includes("--ramulus-mica"),
};

if (isMainFrame) {
  if (process.argv?.includes("--ramulus-studio-popup")) attachStudioPopup();
  else if (isQuickEntryWindow) {
    contextBridge.exposeInMainWorld("ramulusQuickEntry", quickEntryBridge);
  } else if (isTrayPanelWindow) {
    contextBridge.exposeInMainWorld("ramulusTrayPanel", trayPanelBridge);
  } else if (isLiveCapsuleWindow) {
    contextBridge.exposeInMainWorld("ramulusLiveCapsule", liveCapsuleBridge);
  } else {
    if (typeof window !== "undefined") {
      attachStudioWorkbench();
      // A successful document fetch alone says nothing about the lazy Workbench bootstrap.
      window.addEventListener(
        "DOMContentLoaded",
        () => {
          const mounted = () => {
            if (!document.querySelector("#root .app[data-tier]")) return;
            observer.disconnect();
            ipcRenderer.send("ramulus:frontend-mounted");
          };
          const observer = new MutationObserver(mounted);
          observer.observe(document, { childList: true, subtree: true });
          mounted();
        },
        { once: true },
      );
      window.addEventListener("online", () => {
        void ipcRenderer.invoke("ramulus:desktop-updater-online").catch(() => {});
      });
    }
    contextBridge.exposeInMainWorld("ramulusDesktop", bridge);
  }
}
