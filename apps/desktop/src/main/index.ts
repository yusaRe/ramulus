// Electron main process: window, navigation lockdown, narrow IPC capabilities, local Host,
// system tray residency, Quick Entry companion, deep links, screen snap, updater, and diagnostics.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, stat, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDesktopHostClient } from "@ramulus/client/desktop-main";
import { parseRamulusUri, RAMULUS_URLS, RELEASE_POLICY_PUBLIC_KEY } from "@ramulus/core";
import type { LocalHostOperation, LocalHostStatus } from "@ramulus/host-service";
import { createLocalHostControl } from "@ramulus/host-service/client";
import { installHangWatchdog } from "@ramulus/host-service/hang-watchdog";
import { claimRamulusProfile, resolveRamulusPaths } from "@ramulus/host-service/paths";
import { nodeRollout } from "@ramulus/host-service/rollout";
import { isLocale, type Locale, negotiateLocale } from "@ramulus/i18n/locales";
import type {
  DesktopDeepLinkPayload,
  DesktopMenuAction,
  DesktopNotificationClickPayload,
  DesktopOpenFilePayload,
  DesktopQuickEntryPayload,
  DesktopTrayAction,
  DesktopTrayState,
  DesktopUpgradeHostHealth,
  SystemPermissionGuideOpenOptions,
  SystemPermissionGuideState,
  SystemPermissionsSnapshot,
  WindowAction,
} from "@ramulus/workbench-ui";
import { defaultShortcutPrefs, sanitizeShortcutPrefs } from "@ramulus/workbench-ui/shortcuts";
import {
  app,
  BrowserWindow,
  crashReporter,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  shell,
  systemPreferences,
  type WebContents,
} from "electron";
import { createDesktopBrowserController } from "./browser.ts";
import { type DesktopBrowserBridgeHandle, startDesktopBrowserBridge } from "./browser-bridge.ts";
import { configureBrowserWebAuthn } from "./browser-webauthn.ts";
import { createEmbeddedComputerController } from "./computer.ts";
import {
  COMPUTER_LIVE_SAFETY_CHANNELS,
  type ComputerEmergencyStopPayload,
  createComputerLiveSafetyController,
} from "./computer-live-safety.ts";
import { contentWindows, matchesTab } from "./content-windows.ts";
import { createDesktopDeepLinkManager, extractDeepLinksAndFilesFromArgv } from "./deep-links.ts";
import {
  desktopRuntimeIdentity,
  resolveDesktopDistribution,
  resolveDesktopRuntimeEnvironment,
} from "./distribution.ts";
import { createDesktopFileIoController, type LocalHostFileContext } from "./file-io.ts";
import { frontendPatches } from "./frontend-patch.ts";
import { loadHostBindings, saveHostBindings } from "./host-bindings.ts";
import { resolveBundledBuiltinsDir, resolveBundledRuntimesDir, resolveLocalHostEntry } from "./host-entry.ts";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { attachRendererLifecycle } from "./lifecycle.ts";
import {
  createLiveCapsuleController,
  LIVE_CAPSULE_RENDERER_CHANNELS,
  type LiveCapsuleStatePatch,
  type LiveCapsuleSubmission,
} from "./live-capsule.ts";
import { invokeDesktopStop, liveTarget } from "./live-stop.ts";
import { buildDesktopMenuTemplate, resolveAppMenuItem, serializeMenuItems } from "./menu.ts";
import { createMacPermissionGuideController, resolvePermissionGuideBinaryPath } from "./permission-guide.ts";
import {
  defaultDesktopShellPreferences,
  loadDesktopShellPreferences,
  loadDesktopUpdateHistory,
  mergeDesktopShellPreferences,
  saveDesktopShellPreferences,
  saveDesktopUpdateHistory,
  validateQuickEntryShortcut,
} from "./preferences.ts";
import type { QuickEntryController, QuickEntryThemeState, QuickEntryVoiceResult } from "./quick-entry.ts";
import { developmentRendererUrl, matchesRenderer, webLink } from "./renderer-url.ts";
import { createDesktopRuntimePowerController } from "./runtime-power.ts";
import { createSandboxFrameStore, SANDBOX_FRAME_SCHEME } from "./sandbox-frame.ts";
import { captureDesktopScreen } from "./screen-snap.ts";
import { createStudioWindows } from "./studio.ts";
import { studioWallpapers } from "./studio-wallpapers.ts";
import {
  createComputerBinaryTccProbe,
  createSubprocessFullDiskAccessProbe,
  createSystemPermissionsController,
  isSystemPermissionId,
  MACOS_SYSTEM_PRIVACY_URLS,
} from "./system-permissions.ts";
import { installOverlayMenu, titleBarOverlay } from "./title-bar-overlay.ts";
import { createDesktopTrayController, type DesktopTrayController, type DesktopTrayLocalHostNotice } from "./tray.ts";
import type { TrayPanelController, TrayPanelHostCommand } from "./tray-panel.ts";
import { createDesktopUpdaterController } from "./updater.ts";
import { createMicaMaterial, createWindowMaterial, MAC_WINDOW_VIBRANCY, supportsMica } from "./window-material.ts";
import { newRecord, visibleBounds, windowSession } from "./window-session.ts";

// A locally packaged preview shares the app identity, but must leave the
// installed app's URL handler, login item and updater alone.
const localPreview = process.env.RAMULUS_LOCAL_PREVIEW === "1";
const useTitleBarOverlay = process.platform === "win32" || process.platform === "linux";
const micaSupported = supportsMica(process.platform, release());
// Resolve the installation identity before resolving paths or acquiring Electron's instance lock.
const APP_VERSION = typeof app.getVersion === "function" ? app.getVersion() : "0.0.0";
const DESKTOP_DISTRIBUTION = resolveDesktopDistribution({
  isPackaged: Boolean(app.isPackaged),
  version: APP_VERSION,
  environmentDistribution: process.env.RAMULUS_DISTRIBUTION,
});
const DESKTOP_IDENTITY = desktopRuntimeIdentity(DESKTOP_DISTRIBUTION);
const sourceEnvironment: NodeJS.ProcessEnv = { ...process.env };
const userHome = typeof app.getPath === "function" ? app.getPath("home") : homedir();
const desktopRuntimeEnv = resolveDesktopRuntimeEnvironment(sourceEnvironment, DESKTOP_IDENTITY, userHome);
Object.assign(process.env, desktopRuntimeEnv);

let ramulusPaths: ReturnType<typeof resolveRamulusPaths>;
try {
  ramulusPaths = resolveRamulusPaths(desktopRuntimeEnv);
  claimRamulusProfile(ramulusPaths.home, DESKTOP_DISTRIBUTION);
} catch (error) {
  if (DESKTOP_DISTRIBUTION === "nightly") {
    const message = error instanceof Error ? error.message : "Nightly could not safely resolve its data paths.";
    try {
      dialog.showErrorBox(DESKTOP_IDENTITY.appName, message);
    } catch {
      // Electron may not expose native dialogs in headless startup checks.
    }
    app.quit?.();
  }
  throw error;
}
const { home: ramulusHome, desktopDir: desktopData } = ramulusPaths;
const DESKTOP_APP_ID = DESKTOP_IDENTITY.appId;
const APP_NAME = DESKTOP_IDENTITY.appName;
const createdDesktopData = mkdirSync(desktopData, { recursive: true, mode: 0o700 }) !== undefined;
app.setName(APP_NAME);
if (typeof app.setAboutPanelOptions === "function") {
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: APP_VERSION,
    copyright: "Copyright © 2026 Ramulus",
    website: RAMULUS_URLS.website,
  });
}
if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
  app.setAppUserModelId(DESKTOP_APP_ID);
}
app.setPath("userData", desktopData);
app.setPath("sessionData", desktopData);
if (DESKTOP_DISTRIBUTION === "nightly") app.setPath("cache", join(desktopData, "cache"));
// Cap Chromium's HTTP and media disk caches: local Host blobs are already cached in IndexedDB,
// so letting Chromium grow its disk cache to hundreds of megabytes double-caches assets on disk.
if (typeof app.commandLine?.appendSwitch === "function") {
  app.commandLine.appendSwitch("disk-cache-size", String(64 * 1024 * 1024));
  app.commandLine.appendSwitch("media-cache-size", String(32 * 1024 * 1024));
}
if (typeof crashReporter?.start === "function") {
  try {
    crashReporter.start({
      companyName: "Ramulus",
      productName: APP_NAME,
      submitURL: "https://127.0.0.1.invalid/crash",
      uploadToServer: false,
      compress: true,
    });
  } catch {
    // Ignore crash reporter initialization errors in headless or test environments.
  }
}

const gotSingleInstanceLock =
  typeof app.requestSingleInstanceLock === "function" ? app.requestSingleInstanceLock() : true;
if (!gotSingleInstanceLock) {
  app.quit?.();
}
const desktopHangWatchdog = gotSingleInstanceLock
  ? installHangWatchdog({
      role: "desktop-main",
      reportDir: join(desktopData, "diagnostics", "hang-reports"),
      onStallRecovered(ev) {
        console.warn(
          `[desktop] Main thread stalled for ${ev.stallMs}ms${ev.lastBlockingCall ? ` during ${ev.lastBlockingCall}` : ""}`,
        );
      },
      onHangRecorded(ev) {
        console.error(`[desktop] Hang watchdog wrote report (${ev.elapsedMs}ms): ${ev.reportPath}`);
      },
    })
  : null;

if (typeof protocol?.registerSchemesAsPrivileged === "function") {
  try {
    protocol.registerSchemesAsPrivileged([
      {
        scheme: SANDBOX_FRAME_SCHEME,
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: false,
          corsEnabled: false,
        },
      },
      {
        scheme: "ramulus-quick-entry",
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: false,
          corsEnabled: false,
        },
      },
    ]);
  } catch {
    // Ignore scheme registration errors in test harnesses or after app ready.
  }
}
const sandboxFrames = createSandboxFrameStore();

if (!localPreview && gotSingleInstanceLock && typeof app.setAsDefaultProtocolClient === "function") {
  try {
    if (process.defaultApp && process.argv.length >= 2 && process.argv[1]) {
      const entry = resolve(process.argv[1]);
      const alreadyDefault =
        typeof app.isDefaultProtocolClient === "function" &&
        app.isDefaultProtocolClient(DESKTOP_IDENTITY.protocolScheme, process.execPath, [entry]);
      if (!alreadyDefault) {
        app.setAsDefaultProtocolClient(DESKTOP_IDENTITY.protocolScheme, process.execPath, [entry]);
      }
    } else {
      const alreadyDefault =
        typeof app.isDefaultProtocolClient === "function" &&
        app.isDefaultProtocolClient(DESKTOP_IDENTITY.protocolScheme);
      if (!alreadyDefault) {
        app.setAsDefaultProtocolClient(DESKTOP_IDENTITY.protocolScheme);
      }
    }
  } catch {
    // Ignore protocol registration errors in restricted or headless environments.
  }
}

const DEV_URL = app.isPackaged ? null : developmentRendererUrl(process.env.ELECTRON_RENDERER_URL);
const RENDERER_FILE = join(import.meta.dirname, "../renderer/index.html");
const RENDERER_URL = DEV_URL ?? pathToFileURL(RENDERER_FILE);
const PRELOAD_PATH = join(import.meta.dirname, "../preload/index.cjs");

function resolveBrandAppIconPath(
  filename: "ramulus-app-alabaster.png" | "ramulus-app-obsidian.png" | "ramulus-app-nightly.png",
): string | undefined {
  const candidates = [
    ...(process.resourcesPath ? [join(process.resourcesPath, filename)] : []),
    resolve(app.getAppPath(), `../../design/assets/brand/${filename}`),
    resolve(import.meta.dirname, `../../../../design/assets/brand/${filename}`),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

const APP_ICON_PATH =
  (DESKTOP_DISTRIBUTION === "nightly" ? resolveBrandAppIconPath("ramulus-app-nightly.png") : undefined) ??
  resolveBrandAppIconPath("ramulus-app-alabaster.png");
const APP_DARK_ICON_PATH =
  (DESKTOP_DISTRIBUTION === "nightly" ? APP_ICON_PATH : resolveBrandAppIconPath("ramulus-app-obsidian.png")) ??
  APP_ICON_PATH;
const renderers = new WeakMap<WebContents, number>();
const shutdown = new AbortController();
const embeddedComputer = createEmbeddedComputerController({
  desktopData,
  // The development runner launches stock Electron.app, even with Nightly data paths.
  hostBundleId: process.platform === "darwin" && !app.isPackaged ? "com.github.Electron" : DESKTOP_APP_ID,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
  isPackaged: app.isPackaged,
});
const bundledRuntimesDir = resolveBundledRuntimesDir({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
});
const bundledBuiltinsDir = resolveBundledBuiltinsDir({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
});
const localHostEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...(bundledRuntimesDir ? { RAMULUS_BUNDLED_RUNTIMES_DIR: bundledRuntimesDir } : {}),
  ...(bundledBuiltinsDir ? { RAMULUS_BUILTINS_DIR: bundledBuiltinsDir } : {}),
  ...(DEV_URL ? { RAMULUS_HOST_HOT_SWAP: process.env.RAMULUS_HOST_HOT_SWAP ?? "1" } : {}),
};
let embeddedComputerEnvSynced = false;
function syncEmbeddedComputerHostEnv(): void {
  if (embeddedComputerEnvSynced) return;
  embeddedComputerEnvSynced = true;
  Object.assign(localHostEnv, embeddedComputer.hostEnv());
}
let shellPrefs = loadDesktopShellPreferences(
  desktopData,
  process.platform,
  createdDesktopData && app.isPackaged && !localPreview ? DESKTOP_DISTRIBUTION : undefined,
);
if (DESKTOP_DISTRIBUTION === "nightly") shellPrefs = { ...shellPrefs, updateChannel: "stable" };
// The store builds and dev servers never run downloaded renderer code.
declare const __RAMULUS_FRONTEND_KEYS__: Record<string, string>;
const rendererKey =
  typeof __RAMULUS_FRONTEND_KEYS__ === "undefined" ? "" : __RAMULUS_FRONTEND_KEYS__[DESKTOP_DISTRIBUTION];
let rendererPatches: ReturnType<typeof frontendPatches> | undefined;
let rendererDeadline: ReturnType<typeof setTimeout> | undefined;
function startRendererPatches() {
  if (!app.isPackaged || process.mas || process.windowsStore || localPreview || !rendererKey) return;
  try {
    const patches = frontendPatches({
      target: "desktop",
      channel: DESKTOP_DISTRIBUTION,
      shell: APP_VERSION,
      home: desktopData,
      entry: RENDERER_FILE,
      key: rendererKey,
      enabled: () => !quitting && shellPrefs.updateMode === "auto" && (shellPrefs.updatePausedUntil ?? 0) <= Date.now(),
    });
    rendererPatches = patches;
    const serve = patches.boot();
    if (!serve) return;
    protocol.handle("file", (req) => serve(req) ?? net.fetch(req, { bypassCustomProtocolHandlers: true }));
    if (patches.testing()) {
      rendererDeadline = setTimeout(() => {
        if (!patches.testing() || quitting) return;
        protocol.unhandle("file");
        try {
          patches.finish(false);
        } catch {
          /* The trial marker still prevents a second attempt. */
        }
        for (const { win } of content.ordered()) if (!win.isDestroyed()) win.webContents.reloadIgnoringCache();
      }, 30000);
      rendererDeadline.unref();
    }
  } catch (error) {
    console.warn("[desktop:frontend] Using bundled renderer", error);
  }
}
function pollRendererPatches() {
  if (!rendererPatches || quitting) return;
  void rendererPatches.check().catch(() => {
    /* An unavailable feed leaves the running renderer intact. */
  });
  setTimeout(pollRendererPatches, 15 * 60_000).unref();
}

const autoUpgradeEligible = () =>
  (app.isPackaged || process.env.RAMULUS_HOST_AUTO_UPGRADE === "1") && shellPrefs.autoUpgradeLocalHost !== false;
const localHostEntry = resolveLocalHostEntry({
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
});
const localHost = createLocalHostControl(localHostEntry, localHostEnv, {
  autoUpgradeWatch: autoUpgradeEligible(),
  preferBundledNode: app.isPackaged,
});

let quitting = false;
let computerStopped = false;
let savedSession: ReturnType<typeof windowSession> | undefined;
function sessionStore() {
  savedSession ??= windowSession(
    desktopData,
    (screen?.getAllDisplays?.() ?? []).map((display) => display.workArea),
  );
  return savedSession;
}
const content = contentWindows({
  session: sessionStore,
  create: (record, preferencesFrom) => createWindow(record, false, preferencesFrom),
  changed: () => {
    rebuildAppMenu();
    refreshSystemTray();
  },
  capturing: (win) =>
    (win === liveCapsuleOwner && liveCapsuleController.getState().status !== "stopped") ||
    !!studioWindows.recordingIn?.(win),
  stopCapture: (win) => {
    studioWindows.stopIn(win);
    if (win !== liveCapsuleOwner) return;
    stopOwnedLive(win);
  },
  reserveBrowsers: (source, target, ids) => browserController.reserveSessions(source, target, ids),
  quit: () => {
    quitting = true;
    app.quit();
  },
});
const rendererReady = new WeakSet<WebContents>();
const frameTokens = new WeakMap<WebContents, Set<string>>();
let desktopBrowserBridge: DesktopBrowserBridgeHandle | null = null;
let trayController: DesktopTrayController | null = null;
let lastLocalHostTrayNotice: DesktopTrayLocalHostNotice | null = null;
let deferredUpgradeWatchTimer: ReturnType<typeof setInterval> | null = null;
let trayPanelController: TrayPanelController | null = null;
let trayPanelLoading: Promise<TrayPanelController | null> | null = null;
let quickEntryImpl: QuickEntryController | null = null;
let quickEntryLoading: Promise<QuickEntryController | null> | null = null;
let registeredQuickEntryAccelerator: string | null = null;
let lastHostLiveAt = 0;
let lastPowerResumeAt = 0;
const POWER_RESUME_COALESCE_MS = 1_500;
const HOST_ACTIVATE_FRESH_MS = 60_000;
const MAX_ACTIVE_NOTIFICATIONS = 64;
const runtimePower = createDesktopRuntimePowerController(powerSaveBlocker);
runtimePower.setMode(shellPrefs.keepAwakeMode);
function detectDesktopSystemLocale(): Locale {
  try {
    const langs =
      typeof app.getPreferredSystemLanguages === "function"
        ? app.getPreferredSystemLanguages()
        : typeof app.getLocale === "function"
          ? [app.getLocale()]
          : [];
    if (langs.length > 0) return negotiateLocale(langs, "en");
  } catch {
    // Ignore early pre-ready Electron calls.
  }
  return "en";
}

let currentLocale: Locale = detectDesktopSystemLocale();
function emptyTrayState(): DesktopTrayState {
  return {
    locale: currentLocale,
    connection: "connecting",
    running: false,
    hasUnreadNotifications: false,
    dndUntil: null,
    dndActive: false,
    quickEntryShortcut: shellPrefs.quickEntryShortcut,
    items: [],
  };
}
let lastTrayState = emptyTrayState();
const trayStates = new WeakMap<WebContents, DesktopTrayState>();
const activeNotificationsByTag = new Map<string, Notification>();

async function ensureTrayPanel(): Promise<TrayPanelController | null> {
  if (quitting || (process.platform !== "darwin" && process.platform !== "win32")) return null;
  if (trayPanelController) return trayPanelController;
  trayPanelLoading ??= import("./tray-panel.ts")
    .then(({ createTrayPanelController }) => {
      if (quitting || !getMainWindow()) return null;
      const ctrl = createTrayPanelController({
        preloadPath: PRELOAD_PATH,
        initialLocale: currentLocale,
        isQuitting: () => quitting,
        onCommand: handleTrayPanelCommand,
        productName: APP_NAME,
      });
      ctrl.updateState(lastTrayState, updaterController.status());
      trayPanelController = ctrl;
      return ctrl;
    })
    .finally(() => {
      trayPanelLoading = null;
    });
  return trayPanelLoading;
}

function quickEntryThemePatchFromTray(state: DesktopTrayState): Partial<QuickEntryThemeState> {
  return {
    locale: state.locale,
    ...(state.theme !== undefined ? { theme: state.theme } : {}),
    ...(state.darkTheme !== undefined ? { darkTheme: state.darkTheme } : {}),
    ...(state.customPalette !== undefined ? { customPalette: state.customPalette } : {}),
    ...(state.glass !== undefined ? { glass: state.glass } : {}),
    ...(state.darkGlass !== undefined ? { darkGlass: state.darkGlass } : {}),
    ...(state.voiceDictateShortcut !== undefined ? { voiceDictateShortcut: state.voiceDictateShortcut } : {}),
  };
}

async function transcribeQuickEntryAudio(input: {
  audio: Uint8Array;
  mime: string;
  fileName: string;
}): Promise<QuickEntryVoiceResult> {
  try {
    const [connection, status] = await Promise.all([localHost.connection(true), localHost.status()]);
    if (!connection.token || status.connection !== "connected") {
      return { ok: false, code: "host_offline" };
    }
    const client = createDesktopHostClient(connection);
    if (!client.getVoiceStatus || !client.transcribeVoiceAudio) {
      return { ok: false, code: "host_offline" };
    }
    const voiceStatus = await client.getVoiceStatus(AbortSignal.any([shutdown.signal, AbortSignal.timeout(5_000)]));
    if (!voiceStatus.sherpaRuntime?.installed) {
      return { ok: false, code: "no_engine" };
    }
    const activeModel =
      voiceStatus.models.find((m) => m.installed && (m.active || m.id === voiceStatus.config.activeModelId)) ??
      voiceStatus.models.find((m) => m.installed);
    if (!activeModel) {
      return { ok: false, code: "no_model" };
    }
    const result = await client.transcribeVoiceAudio(
      {
        audio: input.audio,
        mime: input.mime,
        fileName: input.fileName,
        language: voiceStatus.config.language || "auto",
      },
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]),
    );
    const text = typeof result.text === "string" ? result.text.trim() : "";
    if (!text) return { ok: false, code: "empty_transcript" };
    return { ok: true, text, modelLabel: activeModel.id };
  } catch (err) {
    return {
      ok: false,
      code: "transcribe_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function ensureQuickEntry(): Promise<QuickEntryController | null> {
  if (quitting) return null;
  if (quickEntryImpl) return quickEntryImpl;
  quickEntryLoading ??= import("./quick-entry.ts")
    .then(({ createQuickEntryController }) => {
      if (quitting) return null;
      const ctrl = createQuickEntryController({
        preloadPath: PRELOAD_PATH,
        initialLocale: currentLocale,
        isQuitting: () => quitting,
        captureScreen: () => captureDesktopScreen("screen", { probeScreenRecordingGranted }),
        transcribeAudio: transcribeQuickEntryAudio,
        onOpenSettings: (target) => {
          if (target === "systemPermissions") {
            void systemPermissionsController.openSettings("microphone");
            return;
          }
          sendWorkbenchEvent(focusMainWindow(), "ramulus:menu-action", "open-voice");
        },
        onSubmit: (payload: DesktopQuickEntryPayload) => {
          sendWorkbenchEvent(focusMainWindow(), "ramulus:quick-entry-submit", payload);
        },
      });
      ctrl.updateState(quickEntryThemePatchFromTray(lastTrayState));
      ctrl.setLocale(currentLocale);
      quickEntryImpl = ctrl;
      return ctrl;
    })
    .finally(() => {
      quickEntryLoading = null;
    });
  return quickEntryLoading;
}

function unregisterQuickEntryShortcut(): void {
  if (!registeredQuickEntryAccelerator) return;
  const prev = registeredQuickEntryAccelerator;
  registeredQuickEntryAccelerator = null;
  try {
    globalShortcut?.unregister?.(prev);
  } catch {
    // Ignore unregister errors during shutdown or test mocks.
  }
}

function registerQuickEntryShortcut(accelerator: string): { registered: boolean; error: string | null } {
  const validated = validateQuickEntryShortcut(accelerator, currentLocale);
  if (!validated.ok) return { registered: false, error: validated.error };
  if (registeredQuickEntryAccelerator === validated.accelerator) return { registered: true, error: null };
  unregisterQuickEntryShortcut();
  const copy = DESKTOP_MISC_COPY[currentLocale];
  if (typeof globalShortcut?.register !== "function") {
    return {
      registered: false,
      error: copy.shortcutGlobalUnavailable,
    };
  }
  try {
    const ok = globalShortcut.register(validated.accelerator, () => {
      if (!quitting) void ensureQuickEntry().then((ctrl) => ctrl?.toggle());
    });
    if (!ok) {
      return {
        registered: false,
        error: copy.shortcutInUse(validated.accelerator),
      };
    }
    registeredQuickEntryAccelerator = validated.accelerator;
    return { registered: true, error: null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      registered: false,
      error: msg || copy.shortcutRegisterFailed(validated.accelerator),
    };
  }
}

const quickEntryController = {
  registerShortcut: registerQuickEntryShortcut,
  unregisterShortcut: unregisterQuickEntryShortcut,
  setLocale(locale: Locale) {
    quickEntryImpl?.setLocale(locale);
  },
  updateState(state: Partial<QuickEntryThemeState>) {
    quickEntryImpl?.updateState(state);
  },
  open() {
    return ensureQuickEntry().then((ctrl) => {
      ctrl?.open();
    });
  },
  hide() {
    quickEntryImpl?.hide();
  },
  toggle() {
    return ensureQuickEntry().then((ctrl) => {
      ctrl?.toggle();
    });
  },
  dispose() {
    unregisterQuickEntryShortcut();
    quickEntryImpl?.dispose();
    quickEntryImpl = null;
  },
};

let liveCapsuleOwner: BrowserWindow | null = null;
const liveLaunchShortcut = "CommandOrControl+Shift+Space";
let liveLaunchRegistered = false;
function registerLiveLaunch() {
  if (liveLaunchRegistered || quitting) return;
  try {
    liveLaunchRegistered = globalShortcut.register(liveLaunchShortcut, () => {
      if (quitting) return;
      if (liveCapsuleOwner && !liveCapsuleOwner.isDestroyed() && liveCapsuleController.focusInput()) return;
      sendWorkbenchEvent(focusMainWindow(), "ramulus:menu-action", "computer-live");
    });
  } catch {
    liveLaunchRegistered = false;
  }
}
function unregisterLiveLaunch() {
  if (!liveLaunchRegistered) return;
  liveLaunchRegistered = false;
  globalShortcut.unregister(liveLaunchShortcut);
}

const liveCapsuleController = createLiveCapsuleController({
  preloadPath: PRELOAD_PATH,
  initialLocale: currentLocale,
  isQuitting: () => quitting,
  onAction: (action) => {
    if (action.kind === "emergency-stop") {
      // One gesture, one request. The bound Host remains reachable even
      // when the owning Workbench renderer has exited or is unresponsive.
      void computerLiveSafety.trigger("live_capsule", "live_capsule_emergency_stop", action.sessionId);
      return;
    }
    const owner = liveCapsuleOwner;
    if (!owner || owner.isDestroyed() || !renderers.has(owner.webContents)) return false;
    if (action.kind === "open-task") {
      if (owner.isMinimized()) owner.restore();
      owner.show();
      owner.focus();
    }
    owner.webContents.send(LIVE_CAPSULE_RENDERER_CHANNELS.action, action);
    return true;
  },
});

const computerLiveSafety = createComputerLiveSafetyController({
  globalShortcut,
  getLocale: () => currentLocale,
  isQuitting: () => quitting,
  invokeEmergencyStop: async (sessionId, reason, deadline, requestId) => {
    const signal = AbortSignal.any([shutdown.signal, deadline]);
    const conn = await localHost.connection(true);
    signal.throwIfAborted();
    if (!conn?.baseUrl || !conn.token) throw new Error("local_host_unavailable");
    return invokeDesktopStop(createDesktopHostClient(conn), sessionId, reason, signal, requestId);
  },
  onEmergencyStopTriggered: broadcastComputerStop,
  onEmergencyStopSettled: broadcastComputerStop,
});

function broadcastComputerStop(payload: ComputerEmergencyStopPayload) {
  try {
    liveCapsuleController.applyEmergencyStop(payload);
  } finally {
    broadcastToMainRenderers(COMPUTER_LIVE_SAFETY_CHANNELS.emergencyStopTriggered, payload);
  }
}

function stopOwnedLive(win: BrowserWindow) {
  if (liveCapsuleOwner !== win) return;
  const { sessionId, status } = liveCapsuleController.getState();
  if (!sessionId || status === "stopping" || status === "stopped") return;
  void computerLiveSafety.trigger("live_capsule", "live_capsule_emergency_stop", sessionId);
}

function liveStopPending() {
  const { status } = liveCapsuleController.getState();
  return status === "stopping" || status === "unconfirmed";
}

function getMainWindow(): BrowserWindow | null {
  return content.ordered()[0]?.win ?? null;
}

function focusMainWindow(target?: {
  agentId?: string | undefined;
  companionId?: string | undefined;
  hostId?: string | undefined;
  url?: string;
  path?: string;
}): BrowserWindow | null {
  if (quitting) return null;
  const key = target?.agentId
    ? `agent:${target.agentId}`
    : target?.companionId
      ? `companion-talk:${target.companionId}`
      : undefined;
  const uri = target?.url ? parseRamulusUri(target.url) : null;
  const workspace = uri && "workspaceId" in uri ? uri.workspaceId : undefined;
  const resource =
    uri?.kind === "agent"
      ? `agent:${uri.agentId}`
      : uri?.kind === "companion"
        ? `companion-talk:${uri.companionId}`
        : uri?.kind === "project"
          ? `project:${uri.projectId}`
          : uri?.kind === "file" && workspace
            ? `file:${workspace}:${uri.path}`
            : uri?.kind === "browser"
              ? `browser:${uri.sessionId}`
              : uri?.kind === "terminal"
                ? `term:${uri.terminalId}`
                : key;
  const win = target?.path
    ? content.routeFile(target.path)
    : content.route(resource, target?.hostId ?? (uri && "hostId" in uri ? uri.hostId : undefined), workspace);
  if (!win) return createWindow(sessionStore().session.recent.find((row) => row.kind === "workbench"));
  if (win.isMinimized?.()) win.restore?.();
  win.show?.();
  win.focus?.();
  return win;
}

function broadcastToMainRenderers(channel: string, ...args: unknown[]): void {
  if (quitting) return;
  for (const win of BrowserWindow.getAllWindows?.() ?? []) {
    if (!win.isDestroyed?.() && renderers.has(win.webContents)) {
      win.webContents.send(channel, ...args);
    }
  }
}

const deepLinks = createDesktopDeepLinkManager({
  protocolScheme: DESKTOP_IDENTITY.protocolScheme,
  onDeepLink: (payload: DesktopDeepLinkPayload) => {
    if (!deepLinks.isReady()) return false;
    const win = focusMainWindow(payload);
    if (!win) return false;
    sendWorkbenchEvent(win, "ramulus:deep-link", payload);
    return true;
  },
  onOpenFile: (payload: DesktopOpenFilePayload) => {
    if (!deepLinks.isReady()) return false;
    const win = focusMainWindow(payload);
    if (!win) return false;
    sendWorkbenchEvent(win, "ramulus:open-file", payload);
    return true;
  },
});

type WorkbenchEvent =
  | ["ramulus:deep-link", DesktopDeepLinkPayload]
  | ["ramulus:open-file", DesktopOpenFilePayload]
  | ["studio:open", null]
  | ["ramulus:menu-action", DesktopMenuAction]
  | ["ramulus:tray-action", DesktopTrayAction]
  | ["ramulus:notification-click", DesktopNotificationClickPayload]
  | ["ramulus:quick-entry-submit", DesktopQuickEntryPayload]
  | ["ramulus:system-permissions-guide-state", SystemPermissionGuideState]
  | ["ramulus:system-permissions-updated", SystemPermissionsSnapshot];

// Tray and notification actions can open a new renderer. Drain them with the deep-link bootstrap handshake.
const pendingWorkbenchEvents = new WeakMap<WebContents, WorkbenchEvent[]>();
function sendWorkbenchEvent(win: BrowserWindow | null, ...event: WorkbenchEvent): void {
  if (quitting || !win || win.isDestroyed() || !renderers.has(win.webContents)) return;
  if (rendererReady.has(win.webContents)) {
    const [channel, payload] = event;
    win.webContents.send(channel, payload);
  } else {
    const queue = pendingWorkbenchEvents.get(win.webContents) ?? [];
    if (queue.length < 64) queue.push(event);
    pendingWorkbenchEvents.set(win.webContents, queue);
  }
}

let updateQuitValidationPending = false;
let updateQuitResolved = false;
const updaterController = createDesktopUpdaterController({
  checkRollout: nodeRollout(desktopData),
  isPackaged: Boolean(app.isPackaged),
  distribution: DESKTOP_DISTRIBUTION,
  platform: process.platform,
  arch: process.arch,
  isArm64Mac: process.platform === "darwin" && (process.arch === "arm64" || app.runningUnderARM64Translation),
  buildSha: import.meta.env.VITE_RAMULUS_BUILD_SHA || "",
  appId: DESKTOP_APP_ID,
  currentExecutable: process.execPath,
  partialDirectory: join(
    desktopData,
    "cache",
    DESKTOP_DISTRIBUTION === "nightly" ? "nightly-partial" : "desktop-partial",
  ),
  hasUpdateFeed: Boolean(
    process.resourcesPath &&
      existsSync(join(process.resourcesPath, "app-update.yml")) &&
      (process.platform !== "linux" || isAbsolute(process.env.APPIMAGE ?? "")),
  ),
  currentVersion: typeof app.getVersion === "function" ? app.getVersion() : "0.0.0",
  initialPolicy: shellPrefs,
  history: loadDesktopUpdateHistory(desktopData),
  saveHistory: (history) => saveDesktopUpdateHistory(desktopData, history),
  getLocale: () => currentLocale,
  onStatusChange: (status) => {
    broadcastToMainRenderers("ramulus:update-status", status);
    trayController?.updateUpdateStatus(status);
    trayPanelController?.updateState(lastTrayState, status);
  },
  onBeforeInstall: () => {
    quitting = true;
  },
  onInstallFailed: () => {
    computerStopped = false;
    if (!shutdown.signal.aborted) quitting = false;
    if (updateQuitResolved && !updateQuitValidationPending) {
      setImmediate(() => app.quit());
    }
  },
});

function openStudio() {
  if (quitting) return;
  if (studioWindows.highlight()) return;
  // Keep the current application in place while choosing a recording target.
  sendWorkbenchEvent(getMainWindow() ?? focusMainWindow(), "studio:open", null);
}

let shortcutPrefs = defaultShortcutPrefs();

function rebuildAppMenu(): void {
  if (typeof Menu?.buildFromTemplate !== "function" || typeof Menu?.setApplicationMenu !== "function") return;
  const template = buildDesktopMenuTemplate({
    bindings: shortcutPrefs.bindings,
    onStudio: openStudio,
    windows: {
      newWindowChord: content.ordered()[0]?.summary.newWindowChord,
      create: () => content.newWorkbench(),
      close: () => getMainWindow()?.close(),
      reopen: () => {
        const recent = sessionStore().session.recent[0];
        if (recent) createWindow(recent);
      },
      items: content.ordered().map(({ win, record, summary }) => ({
        title: summary.title || APP_NAME,
        tabs: summary.tabs.map((tab) => ({
          title: [tab.title, tab.context].filter(Boolean).join(" · "),
          focus: () => {
            if (!win.isDestroyed()) content.handle(win, { type: "focus", id: record.id, tab });
          },
        })),
        focus: () => {
          if (!win.isDestroyed()) content.handle(win, { type: "focus", id: record.id });
        },
      })),
    },
    distribution: DESKTOP_DISTRIBUTION,
    isDev: Boolean(DEV_URL),
    locale: currentLocale,
    productName: APP_NAME,
    ...(shellPrefs.closeToTray && trayController?.active
      ? { windowActions: { closeWorkbench: () => getMainWindow()?.close(), quitDesktop: () => app.quit() } }
      : {}),
    onAction: (action, targetWin) => {
      const candidate =
        targetWin && "webContents" in targetWin && renderers.has((targetWin as BrowserWindow).webContents)
          ? (targetWin as BrowserWindow)
          : focusMainWindow();
      sendWorkbenchEvent(candidate, "ramulus:menu-action", action);
    },
    onOpenExternal: (url) => {
      void shell.openExternal(url).catch(console.error);
    },
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function dispatchTrayActionToRenderer(action: DesktopTrayAction): void {
  const focusNeeded = action.kind !== "set-dnd" && action.kind !== "mark-all-read";
  const target =
    action.kind === "open-agent" || action.kind === "open-companion" || action.kind === "open-uri" ? action : undefined;
  const win = focusNeeded ? focusMainWindow(target) : getMainWindow();
  sendWorkbenchEvent(win, "ramulus:tray-action", action);
}

function showUpdates(): void {
  sendWorkbenchEvent(focusMainWindow(), "ramulus:menu-action", "open-updates");
}

function handleTrayPanelCommand(cmd: TrayPanelHostCommand): void {
  switch (cmd.kind) {
    case "video-studio":
      openStudio();
      return;
    case "quick-entry":
      void quickEntryController.open();
      return;
    case "open-main":
      focusMainWindow();
      return;
    case "open-settings":
      sendWorkbenchEvent(focusMainWindow(), "ramulus:menu-action", "open-settings");
      return;
    case "open-updates":
      showUpdates();
      return;
    case "quit":
      app.quit?.();
      return;
    default:
      dispatchTrayActionToRenderer(cmd);
  }
}

function initializeTray(): DesktopTrayController {
  if (trayController) return trayController;
  trayController = createDesktopTrayController({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    productName: APP_NAME,
    ...(APP_ICON_PATH ? { fallbackIconPath: APP_ICON_PATH } : {}),
    getMainWindow,
    ...(process.platform === "darwin" || process.platform === "win32"
      ? {
          onTogglePanel: (anchor) => {
            void ensureTrayPanel().then((ctrl) => {
              if (getMainWindow()) ctrl?.toggle(anchor);
            });
          },
        }
      : {}),
    onTrayAction: dispatchTrayActionToRenderer,
    onStudio: openStudio,
    onQuickEntry: () => void quickEntryController.open(),
    onOpenMainWindow: focusMainWindow,
    onOpenSettings: () => sendWorkbenchEvent(focusMainWindow(), "ramulus:menu-action", "open-settings"),
    onCheckForUpdates: () => {
      showUpdates();
      void updaterController.check();
    },
    onViewUpdate: showUpdates,
    onQuit: () => app.quit(),
  });
  trayController.updateState(lastTrayState);
  trayController.updateUpdateStatus(updaterController.status());
  if (lastLocalHostTrayNotice) trayController.updateLocalHostNotice(lastLocalHostTrayNotice);
  return trayController;
}

function enqueueFilePath(filePath: string): void {
  void stat(filePath)
    .then((info) => {
      if (!quitting && (info.isDirectory() || info.isFile())) {
        deepLinks.enqueueOpenFile(filePath, info.isDirectory());
        if (app.isReady() && !getMainWindow()) focusMainWindow();
      }
    })
    .catch(() => {});
}

function enqueueArgvItems(argv: readonly string[], skipScriptArg: boolean, includeFiles: boolean): void {
  const extracted = extractDeepLinksAndFilesFromArgv(argv, {
    skipScriptArg,
    protocolScheme: DESKTOP_IDENTITY.protocolScheme,
  });
  for (const item of extracted.deepLinks) {
    deepLinks.enqueueParsedDeepLink(item);
  }
  if (includeFiles) {
    for (const filePath of extracted.filePaths) {
      enqueueFilePath(filePath);
    }
  }
}

if (gotSingleInstanceLock) {
  enqueueArgvItems(process.argv, !app.isPackaged || Boolean(process.defaultApp), Boolean(process.versions.electron));

  app.on?.("second-instance", (_event, argv) => {
    if (quitting) return;
    focusMainWindow();
    enqueueArgvItems(argv, !app.isPackaged || Boolean(process.defaultApp), true);
  });

  app.on?.("open-url", (event, url) => {
    event?.preventDefault?.();
    if (quitting) return;
    if (deepLinks.enqueueDeepLink(url) && app.isReady() && !getMainWindow()) focusMainWindow();
  });

  app.on?.("open-file", (event, filePath) => {
    event?.preventDefault?.();
    if (quitting) return;
    enqueueFilePath(filePath);
  });
}

const browserController = createDesktopBrowserController({
  getShortcuts: () => shortcutPrefs,
  desktopData,
  handle,
  isQuitting: () => quitting,
  getLocale: () => currentLocale,
});

const probeLiveTcc = createComputerBinaryTccProbe(() => embeddedComputer.binaryPath);
const probeScreenRecordingGranted = async (): Promise<boolean | null> => {
  const live = await probeLiveTcc();
  return live ? live.screenRecording : null;
};

const systemPermissionsController = createSystemPermissionsController({
  desktopData,
  getLocale: () => currentLocale,
  canRelaunch: typeof app.relaunch === "function",
  isPackaged: Boolean(app.isPackaged),
  appVersion: typeof app.getVersion === "function" ? app.getVersion() : undefined,
  identity: DESKTOP_IDENTITY,
  execPath: process.execPath,
  probeLiveTcc,
  ...(process.platform === "darwin" && app.isPackaged
    ? { probeLiveFullDiskAccess: createSubprocessFullDiskAccessProbe({ execPath: process.execPath }) }
    : {}),
  hasNativeGuide: () =>
    Boolean(
      resolvePermissionGuideBinaryPath({
        resourcesPath: process.resourcesPath,
        mainDir: import.meta.dirname,
      }),
    ),
  systemPreferences,
  desktopCapturer,
  shell,
  notification: {
    isSupported: () => typeof Notification?.isSupported === "function" && Notification.isSupported(),
    showTest: (title, body) => {
      try {
        const n = new Notification({
          title,
          body,
          silent: false,
          ...(process.platform !== "darwin" && APP_ICON_PATH ? { icon: APP_ICON_PATH } : {}),
        });
        n.show();
        return true;
      } catch {
        return false;
      }
    },
  },
});

const permissionGuideController = createMacPermissionGuideController({
  resourcesPath: process.resourcesPath,
  mainDir: import.meta.dirname,
  isPackaged: app.isPackaged,
  systemPermissions: systemPermissionsController,
  resolveIconPath: (appearance) => (appearance === "dark" ? (APP_DARK_ICON_PATH ?? APP_ICON_PATH) : APP_ICON_PATH),
  shouldUseDarkColors: () => nativeTheme.shouldUseDarkColors,
  focusMainWindow: () => {
    focusMainWindow();
  },
  relaunchApp: () => {
    if (typeof app.relaunch !== "function") return;
    app.relaunch();
    app.quit?.();
  },
  onStateChange: (state: SystemPermissionGuideState) => {
    const win = getMainWindow();
    if (win) sendWorkbenchEvent(win, "ramulus:system-permissions-guide-state", state);
  },
  onPermissionsChanged: (snapshot: SystemPermissionsSnapshot) => {
    const win = getMainWindow();
    if (win) sendWorkbenchEvent(win, "ramulus:system-permissions-updated", snapshot);
  },
});

function trustedRendererWindow(e: {
  sender: WebContents;
  senderFrame: WebContents["mainFrame"] | null;
}): BrowserWindow | null {
  const win = BrowserWindow.fromWebContents(e.sender);
  const frame = e.senderFrame;
  if (
    quitting ||
    !win ||
    win.isDestroyed() ||
    !renderers.has(e.sender) ||
    !frame ||
    frame !== e.sender.mainFrame ||
    !matchesRenderer(frame.url, RENDERER_URL)
  ) {
    return null;
  }
  return win;
}

function handle<A extends unknown[], R>(channel: string, fn: (win: BrowserWindow, ...args: A) => R) {
  ipcMain.handle(channel, (e, ...args) => {
    const win = trustedRendererWindow(e);
    if (!win) {
      throw new Error("untrusted sender");
    }
    return fn(win, ...(args as A));
  });
}

const studioWindows = createStudioWindows({
  preload: PRELOAD_PATH,
  locale: () => currentLocale,
  open: openStudio,
  stopLost: async (sessionId) => {
    const conn = await localHost.connection(true);
    if (!conn?.token) throw Error("local_host_unavailable");
    await createDesktopHostClient(conn).computer.closeSession(sessionId, AbortSignal.timeout(8000));
  },
});
if (process.platform === "darwin") {
  let albums: ReturnType<typeof studioWallpapers> | undefined;
  const library = () => (albums ??= studioWallpapers(app.getPath("pictures")));
  handle("studio:wallpapers", () =>
    library()
      .list()
      .catch(() => []),
  );
  handle("studio:wallpaper-previews", (_, ids: unknown) => library().previews(ids));
  handle("studio:wallpaper", (_, id: unknown) =>
    library()
      .image(id)
      .catch(() => null),
  );
}
handle("studio:prepare", (win, state) => studioWindows.prepare(win, state));
handle("studio:claim-capture", (win) => studioWindows.claimCapture(win));
handle("studio:notes-id", (win, canExclude) => studioWindows.notesId(win, canExclude === true));
handle("studio:cancel-controls", (win) => studioWindows.cancelControls(win));
handle("studio:controls-id", (win) => studioWindows.controlsId(win));
handle("studio:preview-id", (win) => studioWindows.previewId(win));
handle("studio:conceal", (win, reveal) => studioWindows.conceal(win, reveal === true));
handle("studio:leave", (win, reveal) => studioWindows.leave(win, reveal === true));
handle("studio:highlight", () => {
  if (!studioWindows.highlight()) focusMainWindow();
});
ipcMain.on("ramulus:frontend-mounted", (e) => {
  if (!rendererPatches?.testing() || !trustedRendererWindow(e)) return;
  clearTimeout(rendererDeadline);
  try {
    rendererPatches.finish(true);
  } catch {
    /* Recover to the embedded renderer next launch. */
  }
});

ipcMain.on("studio:meter", (e, value: unknown) => {
  const win = trustedRendererWindow(e);
  if (win) studioWindows.meter(win, value);
});
handle("studio:notes", (win, value) => studioWindows.notes(win, value));
handle("studio:camera", (win, value, session) => studioWindows.camera(win, value === true, session));
handle("studio:state", (win, value) => studioWindows.update(win, value));
ipcMain.on("studio:portrait", (e, enabled: unknown, editable: unknown) => {
  const win = trustedRendererWindow(e);
  if (win) studioWindows.portrait(win, enabled === true, editable === true);
});
ipcMain.on("studio:preview", (e, frame: unknown, maskOnly: unknown) => {
  const win = trustedRendererWindow(e);
  if (win) studioWindows.frame(win, frame, maskOnly === true);
});
handle("ramulus:host", async (_win, authenticate: unknown) => {
  const conn = await localHost.connection(authenticate === true);
  if (conn?.token) lastHostLiveAt = Date.now();
  return conn;
});
handle("ramulus:local-host-status", async () => {
  const status = await localHost.status();
  syncLocalHostTrayNotice(status);
  return status;
});
handle("ramulus:local-host-diagnose", async () => {
  const status = await localHost.diagnose();
  syncLocalHostTrayNotice(status);
  return status;
});
handle("ramulus:local-host-recover", async (_win, rawRequest: unknown) => {
  if (!rawRequest || typeof rawRequest !== "object" || Array.isArray(rawRequest)) {
    throw new Error("Invalid local Host recovery request");
  }
  const rec = rawRequest as Record<string, unknown>;
  const strategy = rec.strategy;
  if (strategy !== "switch_port" && strategy !== "takeover_port" && strategy !== "reset_and_start") {
    throw new Error("Invalid local Host recovery strategy");
  }
  let port: number | undefined;
  if (rec.port !== undefined) {
    if (typeof rec.port !== "number" || !Number.isSafeInteger(rec.port) || rec.port < 1024 || rec.port > 65535) {
      throw new Error("Invalid local Host recovery port");
    }
    port = rec.port;
  }
  let expectedPid: number | undefined;
  if (rec.expectedPid !== undefined) {
    if (typeof rec.expectedPid !== "number" || !Number.isSafeInteger(rec.expectedPid) || rec.expectedPid < 1) {
      throw new Error("Invalid local Host recovery PID");
    }
    expectedPid = rec.expectedPid;
  }
  const result = await localHost.recover({
    strategy,
    ...(port !== undefined ? { port } : {}),
    ...(expectedPid !== undefined ? { expectedPid } : {}),
  });
  if (result.ok || result.baseUrl !== result.previousBaseUrl) {
    notifyPowerResume();
  }
  return result;
});
handle("ramulus:local-host-reveal-log", (win) => {
  const serviceRoot = join(ramulusHome, "host-service");
  const candidates = [join(serviceRoot, "host.log"), join(serviceRoot, "supervisor.log"), serviceRoot];
  const target = candidates.find((p) => existsSync(p));
  if (!target || quitting || win.isDestroyed() || !matchesRenderer(win.webContents.mainFrame.url, RENDERER_URL)) {
    return false;
  }
  shell.showItemInFolder(target);
  return true;
});
handle("ramulus:local-host-review", (_win, action: unknown) => {
  if (action !== "start" && action !== "stop" && action !== "restart") throw new Error("Invalid local Host action");
  return localHost.review(action);
});
handle("ramulus:local-host-apply", (_win, id: string) => localHost.apply({ id }));
handle("ramulus:local-host-defer-restart", async (_win, rawRequest: unknown) => {
  let reason: "build_outdated" | "operator" | undefined;
  if (rawRequest !== undefined && rawRequest !== null) {
    if (typeof rawRequest !== "object" || Array.isArray(rawRequest)) {
      throw new Error("Invalid local Host defer-restart request");
    }
    const rec = rawRequest as Record<string, unknown>;
    if (rec.reason !== undefined) {
      if (rec.reason !== "build_outdated" && rec.reason !== "operator") {
        throw new Error("Invalid local Host defer-restart reason");
      }
      reason = rec.reason;
    }
  }
  const result = await localHost.deferRestart(reason ? { reason } : undefined);
  syncLocalHostTrayNotice(result.status);
  if (result.mode === "deferred" && result.status.instance?.id) {
    watchDeferredLocalHostUpgrade(result.status.instance.id, {
      clientHandoff: isClientHandoffDeferred(result.deferred?.id),
    });
  }
  return result;
});
handle("ramulus:local-host-cancel-deferred-restart", async () => {
  const status = await localHost.cancelDeferredRestart();
  stopDeferredUpgradeWatch();
  syncLocalHostTrayNotice(status);
  return status;
});
handle("ramulus:local-host-operation", (_win, id: string) => localHost.operation(id));
handle("ramulus:load-host-bindings", () => loadHostBindings(desktopData));
handle("ramulus:save-host-bindings", (_win, value: unknown) => saveHostBindings(desktopData, value));

handle("ramulus:pick-folder", async (win) => {
  const opts = { properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
  const r = await dialog.showOpenDialog(win, opts);
  return r.canceled ? null : (r.filePaths[0] ?? null);
});

handle("ramulus:pick-folders", async (win, rawOpts?: unknown) => {
  const defaultPath =
    rawOpts && typeof rawOpts === "object" && "defaultPath" in rawOpts && typeof rawOpts.defaultPath === "string"
      ? rawOpts.defaultPath
      : undefined;
  const opts = {
    properties: ["openDirectory", "createDirectory", "multiSelections"] as (
      | "openDirectory"
      | "createDirectory"
      | "multiSelections"
    )[],
    ...(defaultPath ? { defaultPath } : {}),
  };
  const r = await dialog.showOpenDialog(win, opts);
  return r.canceled ? [] : r.filePaths;
});

handle("ramulus:open-external", (_win, url: unknown) => {
  const link = webLink(url);
  if (link) return shell.openExternal(link);
});

handle("ramulus:windows", (win, action: WindowAction) => {
  if (action?.type === "suspend") {
    trayStates.delete(win.webContents);
  }
  const result = content.handle(win, action);
  if (action?.type === "ready") refreshSystemTray();
  return result;
});
handle("ramulus:sandbox-frame-register", (win, html: unknown) => {
  if (typeof html !== "string") throw new Error("Invalid sandbox frame HTML");
  const frame = sandboxFrames.register(html);
  frameTokens.get(win.webContents)?.add(frame.id);
  return frame;
});
handle("ramulus:sandbox-frame-release", (win, id: unknown) => {
  if (typeof id === "string" && frameTokens.get(win.webContents)?.delete(id)) sandboxFrames.release(id);
});

handle("ramulus:open-system-privacy", async (_win, pane: unknown) => {
  if (!isSystemPermissionId(pane)) {
    throw new Error("Invalid system privacy pane");
  }
  if (process.platform !== "darwin") {
    return systemPermissionsController.openSettings(pane);
  }
  if (pane === "accessibility") {
    try {
      const live = await probeLiveTcc();
      const trusted =
        live !== null ? live.accessibility : Boolean(systemPreferences?.isTrustedAccessibilityClient?.(false));
      if (!trusted) {
        systemPreferences?.isTrustedAccessibilityClient?.(true);
      }
    } catch {
      // Ignore TCC prompt failures and still open System Settings below.
    }
  } else if (pane === "screen_recording") {
    try {
      const live = await probeLiveTcc();
      const granted =
        live !== null ? live.screenRecording : systemPreferences?.getMediaAccessStatus?.("screen") === "granted";
      if (!granted) {
        void Promise.resolve(
          desktopCapturer?.getSources?.({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }),
        ).catch(() => {});
      }
    } catch {
      // Ignore TCC registration probe failures and still open System Settings below.
    }
  }
  await shell.openExternal(MACOS_SYSTEM_PRIVACY_URLS[pane]);
  return true;
});

handle("ramulus:system-permissions-inspect", () => systemPermissionsController.inspect());
handle("ramulus:system-permissions-request", (_win, id: unknown) => {
  if (!isSystemPermissionId(id)) {
    throw new Error("Invalid system permission id");
  }
  return systemPermissionsController.request(id);
});
handle("ramulus:system-permissions-open-settings", (_win, id: unknown) => {
  if (!isSystemPermissionId(id)) {
    throw new Error("Invalid system privacy pane");
  }
  return systemPermissionsController.openSettings(id);
});
handle("ramulus:system-permissions-test-local-network", (_win, target?: unknown) => {
  if (target !== undefined && target !== null && typeof target !== "string") {
    throw new Error("Invalid local network test target");
  }
  return systemPermissionsController.testLocalNetwork(target ?? null);
});
handle("ramulus:system-permissions-reset", (_win, id: unknown) => {
  if (!isSystemPermissionId(id)) {
    throw new Error("Invalid system permission id");
  }
  return systemPermissionsController.resetPermission(id);
});
handle("ramulus:system-permissions-reveal-app", () => systemPermissionsController.revealAppBundle());
handle("ramulus:system-permissions-guide-open", (_win, rawOpts: unknown) => {
  if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
    throw new Error("Invalid permission guide options");
  }
  return permissionGuideController.open(rawOpts as SystemPermissionGuideOpenOptions);
});
handle("ramulus:system-permissions-guide-close", () => permissionGuideController.close());
handle("ramulus:system-permissions-guide-state", () => permissionGuideController.getState());
handle("ramulus:desktop-relaunch", () => {
  if (typeof app.relaunch !== "function") return false;
  app.relaunch();
  app.quit?.();
  return true;
});

handle("ramulus:refresh-computer-runtime", async () => {
  if (!embeddedComputer.binaryPath) return false;
  return embeddedComputer.restart();
});

handle(COMPUTER_LIVE_SAFETY_CHANNELS.setEmergencyShortcut, (_win, accelerator: unknown) =>
  computerLiveSafety.setShortcut(accelerator),
);
handle("computer:live-launch-shortcut", () => (liveLaunchRegistered ? liveLaunchShortcut : null));
handle(LIVE_CAPSULE_RENDERER_CHANNELS.show, (win, rawState?: unknown) => {
  const patch = rawState as LiveCapsuleStatePatch | undefined;
  const target = liveTarget(patch?.sessionId);
  if (!target || target.sessionId !== patch?.sessionId) throw new Error("live_capsule_inactive");
  if (
    liveCapsuleOwner &&
    (liveStopPending() ||
      (liveCapsuleOwner !== win &&
        !liveCapsuleOwner.isDestroyed() &&
        liveCapsuleController.getState().status !== "stopped"))
  )
    throw Error("live_capsule_busy");
  liveCapsuleOwner = win;
  return liveCapsuleController.show(patch);
});
handle(LIVE_CAPSULE_RENDERER_CHANNELS.hide, (win, sessionId?: unknown) => {
  if (liveStopPending()) return;
  if (win !== liveCapsuleOwner || (sessionId !== undefined && sessionId !== liveCapsuleController.getState().sessionId))
    return;
  liveCapsuleOwner = null;
  liveCapsuleController.hide();
});
handle(LIVE_CAPSULE_RENDERER_CHANNELS.submitted, (win, raw: unknown) => {
  if (win !== liveCapsuleOwner) return;
  liveCapsuleController.resolveSubmission(raw as LiveCapsuleSubmission);
});
handle(LIVE_CAPSULE_RENDERER_CHANNELS.update, (win, rawPatch: unknown) => {
  const patch = rawPatch as LiveCapsuleStatePatch;
  if (
    win !== liveCapsuleOwner ||
    (patch?.sessionId !== undefined && patch.sessionId !== liveCapsuleController.getState().sessionId)
  ) {
    throw new Error("live_capsule_inactive");
  }
  return liveCapsuleController.updateState(patch);
});

const fileIo = createDesktopFileIoController({
  desktopData,
  getDownloadsDir: () => app.getPath("downloads"),
  getLocalHostContext: async (): Promise<LocalHostFileContext | null> => {
    const [connection, status] = await Promise.all([localHost.connection(), localHost.status()]);
    if (!connection.token) return null;
    if (status.connection !== "connected" || !status.instance) return null;
    const client = createDesktopHostClient(connection);
    const snapshot = await client.snapshot(AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)]));
    if (snapshot.host.id !== status.instance.hostId || snapshot.host.instanceId !== status.instance.id) return null;
    const workspacePaths = (snapshot.workspaces ?? [])
      .filter((workspace) => workspace.hostId === snapshot.host.id && typeof workspace.path === "string")
      .map((workspace) => workspace.path);
    const companionWorkspacePaths = (snapshot.companions ?? [])
      .filter(
        (companion) =>
          (!companion.hostId || companion.hostId === snapshot.host.id) &&
          typeof companion.workspacePath === "string" &&
          companion.workspacePath.length > 0,
      )
      .map((companion) => companion.workspacePath as string);
    const profileDirs = (snapshot.agentProfiles ?? [])
      .map((profile) => profile.directory)
      .filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
    const agentConfigPaths = (snapshot.executors ?? []).flatMap((exec) =>
      (exec.environment?.configFiles ?? [])
        .map((cfg) => cfg.path)
        .filter((p): p is string => typeof p === "string" && p.length > 0),
    );
    return {
      hostId: snapshot.host.id,
      baseUrl: connection.baseUrl,
      workspacePaths,
      companionWorkspacePaths,
      profileDirs,
      agentConfigPaths,
    };
  },
  getAllowedStreamOrigins: async (): Promise<Set<string>> => {
    const origins = new Set<string>();
    const addOrigin = (raw: unknown) => {
      if (typeof raw !== "string" || !raw.trim()) return;
      const parsed = URL.parse(raw.trim());
      if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        origins.add(parsed.origin);
      }
    };
    const [connection, status] = await Promise.all([
      localHost.connection().catch(() => null),
      localHost.status().catch(() => null),
    ]);
    if (connection?.baseUrl) addOrigin(connection.baseUrl);
    if (connection?.token && status?.connection === "connected" && status.instance) {
      const client = createDesktopHostClient(connection);
      const sig = AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)]);
      const connectionsDoc = await (client.readHostConnections?.(sig).catch(() => null) ?? Promise.resolve(null));
      for (const row of connectionsDoc?.hosts ?? []) {
        for (const r of row.binding.routes ?? []) {
          if ("origin" in r) addOrigin(r.origin);
        }
      }
    }
    const legacyJson = await loadHostBindings(desktopData).catch(() => null);
    if (legacyJson) {
      try {
        const parsed = JSON.parse(legacyJson) as {
          hosts?: Array<{ binding?: { routes?: Array<{ origin?: unknown }> } }>;
        };
        for (const row of parsed.hosts ?? []) {
          for (const r of row.binding?.routes ?? []) addOrigin(r.origin);
        }
      } catch {
        // Ignore malformed legacy bindings
      }
    }
    return origins;
  },
  isWindowValid: (win) =>
    !quitting && !win.isDestroyed() && matchesRenderer(win.webContents.mainFrame.url, RENDERER_URL),
});

handle("ramulus:reveal-path", async (win, path: unknown) => {
  await fileIo.revealPath(win, path);
});

handle("ramulus:save-file", async (win, payload: unknown) => fileIo.saveFile(win, payload));

handle("ramulus:copy-file", async (_win, payload: unknown) => fileIo.copyFileToClipboard(payload));

handle("ramulus:copy-image", async (_win, payload: unknown) => fileIo.copyImageToClipboard(payload));

const WINDOW_CHROME_FILE = join(desktopData, "window-chrome.json");
interface WindowChromePrefs {
  appearance: "system" | "light" | "dark";
  bgColor: string;
  translucency: boolean;
  locale?: Locale;
}
let windowChromeLoaded = false;
let savedWindowChrome: WindowChromePrefs | null = null;
const windowMaterials = new WeakMap<BrowserWindow, ReturnType<typeof createWindowMaterial>>();
const micaMaterials = new WeakMap<BrowserWindow, ReturnType<typeof createMicaMaterial>>();
const lastWindowButtonY = new WeakMap<BrowserWindow, number>();
const lastWindowBgColor = new WeakMap<BrowserWindow, string>();

function defaultWindowBgColor(dark = nativeTheme.shouldUseDarkColors): string {
  return dark ? "#131418" : "#f4f5f7";
}

function validHexColor(value: unknown): string | null {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : null;
}

function readWindowChrome(): WindowChromePrefs | null {
  try {
    const raw = readFileSync(WINDOW_CHROME_FILE, "utf8");
    const parsed = JSON.parse(raw) as {
      appearance?: unknown;
      bgColor?: unknown;
      translucency?: unknown;
      locale?: unknown;
    } | null;
    const bgColor = validHexColor(parsed?.bgColor);
    if (
      parsed &&
      (parsed.appearance === "system" || parsed.appearance === "light" || parsed.appearance === "dark") &&
      bgColor
    ) {
      const locale = isLocale(parsed.locale) ? parsed.locale : undefined;
      return {
        appearance: parsed.appearance,
        bgColor,
        translucency: parsed.translucency === true,
        ...(locale ? { locale } : {}),
      };
    }
  } catch {
    // No saved chrome prefs yet or unreadable.
  }
  return null;
}

let windowChromeWriteInFlight = false;
let windowChromeWriteDirty = false;

function persistWindowChrome(next: WindowChromePrefs): void {
  savedWindowChrome = next;
  if (windowChromeWriteInFlight) {
    windowChromeWriteDirty = true;
    return;
  }
  windowChromeWriteInFlight = true;
  const flush = () => {
    const payload = JSON.stringify(savedWindowChrome);
    const tmp = `${WINDOW_CHROME_FILE}.${process.pid}.tmp`;
    void writeFile(tmp, payload, { mode: 0o600 })
      .then(() => rename(tmp, WINDOW_CHROME_FILE))
      .catch(() => writeFile(WINDOW_CHROME_FILE, payload, { mode: 0o600 }).catch(() => {}))
      .finally(() => {
        if (windowChromeWriteDirty) {
          windowChromeWriteDirty = false;
          flush();
        } else {
          windowChromeWriteInFlight = false;
        }
      });
  };
  flush();
}

function showApplicationMenu(win: BrowserWindow) {
  Menu.getApplicationMenu()?.popup({ window: win, x: 0, y: 0 });
}

if (process.platform === "win32") {
  handle("ramulus:show-app-menu", showApplicationMenu);
  handle("ramulus:get-app-menu", () => {
    const menu = Menu.getApplicationMenu();
    return menu ? serializeMenuItems(menu.items) : [];
  });

  handle("ramulus:run-app-menu-item", (win, path: unknown) => {
    const menu = Menu.getApplicationMenu();
    const item = menu && resolveAppMenuItem(menu, path);
    if (!item) throw new Error("Application menu changed");
    // Use Electron's MenuItem wrapper so built-in roles target this window's web contents.
    item.click({}, win, win.webContents);
  });
}

handle("ramulus:set-appearance", (win, mode: unknown, bgColor?: unknown) => {
  if (mode !== "system" && mode !== "light" && mode !== "dark") throw new Error("Invalid window appearance");
  if (nativeTheme.themeSource !== mode) {
    nativeTheme.themeSource = mode;
  }
  const resolved = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  const material = windowMaterials.get(win);
  const mica = micaMaterials.get(win);
  const nextBg =
    validHexColor(bgColor) ??
    mica?.background ??
    material?.background ??
    savedWindowChrome?.bgColor ??
    defaultWindowBgColor();
  const translucency = savedWindowChrome?.translucency ?? false;
  if (mica) {
    mica.update(nextBg);
  } else if (process.platform !== "darwin") {
    if (lastWindowBgColor.get(win) !== nextBg) {
      lastWindowBgColor.set(win, nextBg);
      win.setBackgroundColor?.(nextBg);
    }
  } else {
    material?.update(nativeTheme.prefersReducedTransparency, { bgColor: nextBg });
  }
  if (
    !savedWindowChrome ||
    savedWindowChrome.appearance !== mode ||
    savedWindowChrome.bgColor !== nextBg ||
    savedWindowChrome.translucency !== translucency
  ) {
    persistWindowChrome({
      appearance: mode,
      bgColor: nextBg,
      translucency,
      ...(savedWindowChrome?.locale ? { locale: savedWindowChrome.locale } : {}),
    });
  }
  return resolved;
});

handle("ramulus:window-fullscreen", (win) => win.isFullScreen());
handle("ramulus:toggle-window-fullscreen", (win) => {
  win.setFullScreen(!win.isFullScreen());
});

handle("ramulus:set-translucency", (win, enabled: unknown, bgColor?: unknown) => {
  if (typeof enabled !== "boolean") throw new Error("Invalid window translucency");
  if (bgColor !== undefined && !validHexColor(bgColor)) throw new Error("Invalid window background color");
  const mica = micaMaterials.get(win);
  if (mica) {
    return mica.update(
      validHexColor(bgColor) ?? mica.background,
      enabled && !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors,
    );
  }
  const material = windowMaterials.get(win);
  const nextBg = validHexColor(bgColor) ?? material?.background ?? savedWindowChrome?.bgColor ?? defaultWindowBgColor();
  const appearance = savedWindowChrome?.appearance ?? nativeTheme.themeSource ?? "system";
  material?.update(nativeTheme.prefersReducedTransparency, { enabled, bgColor: nextBg });
  if (
    !savedWindowChrome ||
    savedWindowChrome.appearance !== appearance ||
    savedWindowChrome.bgColor !== nextBg ||
    savedWindowChrome.translucency !== enabled
  ) {
    persistWindowChrome({
      appearance,
      bgColor: nextBg,
      translucency: enabled,
      ...(savedWindowChrome?.locale ? { locale: savedWindowChrome.locale } : {}),
    });
  }
  return enabled;
});

handle("ramulus:set-window-zoom", (win, factor: unknown, headerHeight?: unknown) => {
  if (typeof factor !== "number" || !Number.isFinite(factor)) throw new Error("Invalid window zoom factor");
  const clamped = Math.max(0.5, Math.min(2.5, factor));
  const hdr =
    typeof headerHeight === "number" && Number.isFinite(headerHeight)
      ? Math.max(32, Math.min(72, Math.round(headerHeight)))
      : 44;
  if (useTitleBarOverlay && !win.isDestroyed()) {
    win.setTitleBarOverlay({ height: Math.round(hdr * clamped) });
  }
  if (process.platform === "darwin" && !win.isDestroyed()) {
    const y = Math.max(8, Math.min(28, Math.round((hdr * clamped - 12) / 2)));
    if (lastWindowButtonY.get(win) !== y) {
      lastWindowButtonY.set(win, y);
      win.setWindowButtonPosition?.({ x: 14, y });
    }
  }
  return clamped;
});

const alertVersions = new Map<string, number>();
handle("ramulus:notify", (_win, payload: unknown) => {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 140) : "";
  const body = typeof rec.body === "string" ? rec.body.trim().slice(0, 400) : "";
  const tag = typeof rec.tag === "string" && rec.tag.length <= 160 ? rec.tag : undefined;
  const priority = rec.priority === "urgent" || rec.priority === "low" ? rec.priority : "normal";
  const agentId = typeof rec.agentId === "string" && rec.agentId.length <= 128 ? rec.agentId : undefined;
  const hostId = typeof rec.hostId === "string" && rec.hostId.length <= 128 ? rec.hostId : undefined;
  const companionId =
    typeof rec.companionId === "string" && rec.companionId.length <= 128 ? rec.companionId : undefined;
  const scheduleId = typeof rec.scheduleId === "string" && rec.scheduleId.length <= 128 ? rec.scheduleId : undefined;
  const notificationId =
    typeof rec.notificationId === "string" && rec.notificationId.length <= 128 ? rec.notificationId : undefined;
  const deepLink =
    typeof rec.deepLink === "string" && rec.deepLink.length <= 256 && /^ramulus:\/\//i.test(rec.deepLink)
      ? rec.deepLink
      : undefined;
  if (!title || typeof Notification?.isSupported !== "function" || !Notification.isSupported()) return false;
  const key = agentId ? `agent:${agentId}` : companionId ? `companion-talk:${companionId}` : undefined;
  if (
    key &&
    content
      .ordered()
      .some(
        (entry) =>
          entry.win.isFocused?.() && entry.summary.tabs.some((tab) => tab.visible && matchesTab(tab, key, hostId)),
      )
  )
    return false;
  const alertId = notificationId || tag;
  if (alertId) {
    const version = typeof rec.updatedAt === "number" ? rec.updatedAt : Math.floor(Date.now() / 3000);
    const id = JSON.stringify([hostId, alertId]);
    if ((alertVersions.get(id) ?? -Infinity) >= version) return false;
    alertVersions.set(id, version);
    if (alertVersions.size > 1024) alertVersions.delete(alertVersions.keys().next().value ?? "");
  }
  try {
    if (tag) {
      const prev = activeNotificationsByTag.get(tag);
      if (prev) {
        try {
          prev.close();
        } catch {
          // Ignore close errors on already-dismissed OS notifications.
        }
        activeNotificationsByTag.delete(tag);
      }
    }
    const n = new Notification({
      title,
      body,
      silent: rec.silent === true,
      ...(process.platform !== "darwin" && APP_ICON_PATH ? { icon: APP_ICON_PATH } : {}),
      ...(process.platform === "linux" ? { urgency: priority === "urgent" ? "critical" : "normal" } : {}),
    });
    if (tag) {
      if (activeNotificationsByTag.size >= MAX_ACTIVE_NOTIFICATIONS && !activeNotificationsByTag.has(tag)) {
        const oldestKey = activeNotificationsByTag.keys().next().value;
        if (oldestKey !== undefined) activeNotificationsByTag.delete(oldestKey);
      }
      activeNotificationsByTag.set(tag, n);
    }
    n.on("close", () => {
      if (tag && activeNotificationsByTag.get(tag) === n) {
        activeNotificationsByTag.delete(tag);
      }
    });
    n.on("click", () => {
      if (tag && activeNotificationsByTag.get(tag) === n) {
        activeNotificationsByTag.delete(tag);
      }
      sendWorkbenchEvent(
        focusMainWindow({ agentId, companionId, hostId, ...(deepLink ? { url: deepLink } : {}) }),
        "ramulus:notification-click",
        {
          ...(agentId ? { agentId } : {}),
          ...(hostId ? { hostId } : {}),
          ...(companionId ? { companionId } : {}),
          ...(scheduleId ? { scheduleId } : {}),
          ...(notificationId ? { notificationId } : {}),
          ...(deepLink ? { url: deepLink } : {}),
        },
      );
    });
    n.show();
    if (priority === "urgent") {
      trayController?.requestUrgentAttention();
    }
    return true;
  } catch {
    return false;
  }
});

handle("ramulus:notify-dismiss", (_win, tag: unknown) => {
  if (typeof tag !== "string" || !tag) return;
  const existing = activeNotificationsByTag.get(tag);
  if (!existing) return;
  activeNotificationsByTag.delete(tag);
  try {
    existing.close();
  } catch {
    // Ignore close errors.
  }
});

// Desktop OS built-ins IPC handlers
const supportsSilentPatches = Boolean(
  RELEASE_POLICY_PUBLIC_KEY && !localPreview && !process.env.RAMULUS_HOST_ENTRY && (app.isPackaged || DEV_URL),
);
function visibleShellPreferences() {
  const { silentHostPatches, ...prefs } = shellPrefs;
  return supportsSilentPatches ? { ...prefs, silentHostPatches: silentHostPatches === true } : prefs;
}
handle("ramulus:desktop-get-prefs", visibleShellPreferences);
handle("ramulus:desktop-pref-status", (_win, shortcut: unknown) => {
  let launchAtLogin: boolean | null = null;
  if (!localPreview && (process.platform === "darwin" || process.platform === "win32")) {
    try {
      launchAtLogin = app.getLoginItemSettings().openAtLogin;
    } catch {
      /* Keep unknown OS state distinct from disabled. */
    }
  }
  const shortcutValue = typeof shortcut === "string" ? validateQuickEntryShortcut(shortcut, currentLocale) : null;
  return {
    launchAtLogin,
    quickEntryShortcut: registeredQuickEntryAccelerator,
    validatedShortcut: shortcutValue?.ok ? shortcutValue.accelerator : null,
    defaults: defaultDesktopShellPreferences(
      process.platform,
      app.isPackaged && !localPreview ? DESKTOP_DISTRIBUTION : undefined,
    ),
    channelLocked: DESKTOP_DISTRIBUTION === "nightly",
  };
});

handle("ramulus:desktop-set-prefs", async (_win, patch: unknown) => {
  const prev = shellPrefs;
  const merged = mergeDesktopShellPreferences(prev, patch);
  const next = merged.prefs;
  if (!supportsSilentPatches && prev.silentHostPatches !== true) delete next.silentHostPatches;
  let shortcutRegistered: boolean | undefined;
  let shortcutError: string | null | undefined = merged.shortcutError;

  const shortcutTouched = Boolean(
    patch && typeof patch === "object" && "quickEntryShortcut" in (patch as Record<string, unknown>),
  );

  if (shortcutError) {
    shortcutRegistered = false;
  } else if (shortcutTouched) {
    const reg = quickEntryController.registerShortcut(next.quickEntryShortcut);
    shortcutRegistered = reg.registered;
    shortcutError = reg.error;
    if (!reg.registered && next.quickEntryShortcut !== prev.quickEntryShortcut) {
      // Restore previous shortcut cleanly if registration conflicted.
      next.quickEntryShortcut = prev.quickEntryShortcut;
      quickEntryController.registerShortcut(prev.quickEntryShortcut);
    }
  }

  if (!localPreview && next.launchAtLogin !== prev.launchAtLogin && typeof app.setLoginItemSettings === "function") {
    try {
      app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
    } catch {
      // Ignore login-item failures on unsupported or headless environments.
    }
  }

  if (
    next.updateChannel !== prev.updateChannel ||
    next.updateMode !== prev.updateMode ||
    next.updatePausedUntil !== prev.updatePausedUntil
  ) {
    updaterController.setPolicy(next);
  }
  if (next.keepAwakeMode !== prev.keepAwakeMode) {
    runtimePower.setMode(next.keepAwakeMode);
  }
  if (next.autoUpgradeLocalHost !== prev.autoUpgradeLocalHost) {
    shellPrefs = next;
    void localHost.setAutoUpgradeWatch?.(autoUpgradeEligible()).catch(() => {});
    if (autoUpgradeEligible()) kickLocalHostBootstrap();
  }
  if (next.quickEntryShortcut !== prev.quickEntryShortcut) {
    lastTrayState = { ...lastTrayState, quickEntryShortcut: next.quickEntryShortcut };
    trayController?.updateState(lastTrayState);
    trayPanelController?.updateState(lastTrayState, updaterController.status());
  }

  shellPrefs = next;
  if (next.closeToTray !== prev.closeToTray) rebuildAppMenu();
  await saveDesktopShellPreferences(desktopData, shellPrefs);
  return {
    prefs: visibleShellPreferences(),
    ...(shortcutRegistered !== undefined ? { shortcutRegistered } : {}),
    ...(shortcutError !== undefined ? { shortcutError } : {}),
  };
});

const VALID_TRAY_PALETTES = new Set<NonNullable<DesktopTrayState["theme"]>>([
  "ramulus",
  "paper",
  "rose",
  "iris",
  "slate",
  "neutral",
]);

function parseTrayPalette(value: unknown): DesktopTrayState["theme"] | undefined {
  return typeof value === "string" && VALID_TRAY_PALETTES.has(value as NonNullable<DesktopTrayState["theme"]>)
    ? (value as NonNullable<DesktopTrayState["theme"]>)
    : undefined;
}

function persistWindowLocale(locale: Locale): void {
  if (savedWindowChrome?.locale === locale) return;
  const appearance = savedWindowChrome?.appearance ?? nativeTheme.themeSource ?? "system";
  const resolvedDark = appearance === "dark" || (appearance === "system" && nativeTheme.shouldUseDarkColors);
  persistWindowChrome({
    appearance,
    bgColor: savedWindowChrome?.bgColor ?? defaultWindowBgColor(resolvedDark),
    translucency: savedWindowChrome?.translucency ?? false,
    locale,
  });
}

handle("ramulus:desktop-tray-state", (win, raw: unknown) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Partial<DesktopTrayState>;
  const locale: Locale = isLocale(rec.locale) ? rec.locale : currentLocale;
  const conn =
    rec.connection === "live" ||
    rec.connection === "connecting" ||
    rec.connection === "reconnecting" ||
    rec.connection === "offline" ||
    rec.connection === "unauthorized"
      ? rec.connection
      : lastTrayState.connection;
  const items = Array.isArray(rec.items)
    ? rec.items
        .filter((it): it is DesktopTrayState["items"][number] =>
          Boolean(it && typeof it === "object" && typeof it.title === "string"),
        )
        .slice(0, 8)
    : [];
  const parseCustomTrayVariant = (
    raw: unknown,
  ): NonNullable<DesktopTrayState["customPalette"]>["light"] | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const v = raw as Record<string, unknown>;
    const hex = (k: string) =>
      typeof v[k] === "string" && /^#[0-9a-fA-F]{6}$/.test(v[k] as string) ? (v[k] as string) : null;
    const surface = hex("surface");
    const raised = hex("raised");
    const inset = hex("inset");
    const text = hex("text");
    const secondary = hex("secondary");
    const muted = hex("muted");
    const border = hex("border");
    const selection = hex("selection");
    const accent = hex("accent");
    const button = hex("button");
    const buttonText = hex("buttonText");
    if (
      !surface ||
      !raised ||
      !inset ||
      !text ||
      !secondary ||
      !muted ||
      !border ||
      !selection ||
      !accent ||
      !button ||
      !buttonText
    ) {
      return undefined;
    }
    return { surface, raised, inset, text, secondary, muted, border, selection, accent, button, buttonText };
  };
  const customPalette = (() => {
    if (rec.customPalette === undefined) return undefined;
    if (!rec.customPalette || typeof rec.customPalette !== "object" || Array.isArray(rec.customPalette)) {
      return undefined;
    }
    const cp = rec.customPalette as Record<string, unknown>;
    const light = parseCustomTrayVariant(cp.light);
    const dark = parseCustomTrayVariant(cp.dark);
    if (!light && !dark) return undefined;
    return { ...(light ? { light } : {}), ...(dark ? { dark } : {}) };
  })();
  const theme = parseTrayPalette(rec.theme) ?? lastTrayState.theme;
  const darkTheme =
    parseTrayPalette(rec.darkTheme) ?? (rec.darkTheme === undefined ? lastTrayState.darkTheme : undefined);
  const glass =
    typeof rec.glass === "number" && Number.isFinite(rec.glass)
      ? Math.max(0, Math.min(100, Math.round(rec.glass)))
      : lastTrayState.glass;
  const darkGlass =
    typeof rec.darkGlass === "number" && Number.isFinite(rec.darkGlass)
      ? Math.max(0, Math.min(100, Math.round(rec.darkGlass)))
      : lastTrayState.darkGlass;
  trayStates.set(win.webContents, {
    locale,
    connection: conn,
    ...(typeof rec.hostName === "string" && rec.hostName.trim() ? { hostName: rec.hostName.trim().slice(0, 80) } : {}),
    ...(typeof rec.onlineHosts === "number" ? { onlineHosts: Math.max(0, Math.trunc(rec.onlineHosts)) } : {}),
    ...(typeof rec.totalHosts === "number" ? { totalHosts: Math.max(0, Math.trunc(rec.totalHosts)) } : {}),
    running: rec.running === true,
    hasUnreadNotifications: rec.hasUnreadNotifications === true,
    dndUntil: typeof rec.dndUntil === "number" && Number.isFinite(rec.dndUntil) ? Math.trunc(rec.dndUntil) : null,
    dndActive: Boolean(rec.dndActive),
    quickEntryShortcut: shellPrefs.quickEntryShortcut,
    ...(typeof rec.voiceDictateShortcut === "string"
      ? { voiceDictateShortcut: rec.voiceDictateShortcut.trim().slice(0, 24) }
      : lastTrayState.voiceDictateShortcut !== undefined
        ? { voiceDictateShortcut: lastTrayState.voiceDictateShortcut }
        : {}),
    ...(theme ? { theme } : {}),
    ...(darkTheme ? { darkTheme } : {}),
    ...(customPalette ? { customPalette } : {}),
    ...(glass !== undefined ? { glass } : {}),
    ...(darkGlass !== undefined ? { darkGlass } : {}),
    items,
  });
  refreshSystemTray();
});

function refreshSystemTray() {
  const entries = content.ordered();
  const owner =
    entries.find((entry) => entry.ready && trayStates.has(entry.win.webContents)) ??
    entries.find((entry) => trayStates.has(entry.win.webContents));
  const state = owner && trayStates.get(owner.win.webContents);
  if (!state || state === lastTrayState || JSON.stringify(state) === JSON.stringify(lastTrayState)) return;
  lastTrayState = state;
  const locale = state.locale;
  if (locale && locale !== currentLocale) {
    currentLocale = locale;
    quickEntryController.setLocale(locale);
    liveCapsuleController.setLocale(locale);
    rebuildAppMenu();
    persistWindowLocale(locale);
  }
  trayController?.updateState(lastTrayState);
  trayPanelController?.updateState(lastTrayState, updaterController.status());
  quickEntryController.updateState(quickEntryThemePatchFromTray(lastTrayState));
  liveCapsuleController.setTheme(lastTrayState);
  studioWindows.setTheme(lastTrayState);
}

handle("ramulus:desktop-shortcut-bindings", (_win, bindings: unknown) => {
  const next = sanitizeShortcutPrefs({ bindings }, process.platform === "darwin");
  if (JSON.stringify(next.bindings) === JSON.stringify(shortcutPrefs.bindings)) return;
  shortcutPrefs = next;
  rebuildAppMenu();
});

handle("ramulus:desktop-set-locale", (_win, locale: unknown) => {
  const next: Locale = normalizeDesktopLocale(locale, currentLocale);
  if (next === currentLocale) return;
  currentLocale = next;
  quickEntryController.setLocale(next);
  liveCapsuleController.setLocale(next);
  rebuildAppMenu();
  persistWindowLocale(next);
  lastTrayState = { ...lastTrayState, locale: next };
  trayController?.updateState(lastTrayState);
  trayPanelController?.updateState(lastTrayState, updaterController.status());
});

handle("ramulus:desktop-capture-screen", (_win, mode: unknown) => {
  if (mode !== "screen" && mode !== "window") throw new Error("Invalid screen capture mode");
  return captureDesktopScreen(mode, { probeScreenRecordingGranted });
});

handle("ramulus:desktop-open-quick-entry", () => quickEntryController.open());

handle("ramulus:desktop-export-diagnostics", async (win) => {
  const { exportDiagnosticsBundle } = await import("./diagnostics.ts");
  return exportDiagnosticsBundle(win, {
    desktopData,
    ramulusHome,
    locale: currentLocale,
    getLocalHostDoctor: async () => {
      const [connection, status] = await Promise.all([localHost.connection(), localHost.status()]);
      if (!connection.token || status.connection !== "connected") return null;
      const client = createDesktopHostClient(connection);
      return client.getSystemDoctor(AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]));
    },
  });
});

handle("ramulus:desktop-updater-status", () => updaterController.status());
handle("ramulus:desktop-updater-online", () => updaterController.resume());
handle("ramulus:desktop-updater-check", () => updaterController.check());
handle("ramulus:desktop-updater-download", (_win, channel: string, version: string) =>
  updaterController.download(channel, version),
);
handle("ramulus:desktop-updater-install", async () => {
  if (
    !(await new Promise<boolean>((resolve) => {
      if (!content.requestQuit(resolve)) resolve(true);
    }))
  )
    return false;
  // Stop embedded Computer daemon cleanly before Squirrel.Mac `quitAndInstall()` so
  // `before-quit` never calls `event.preventDefault()` mid-install and breaks bundle swap.
  let stoppedForInstall = false;
  if (updaterController.status().state === "downloaded" && !computerStopped && embeddedComputer.isRunning()) {
    // Only preflight when shutdown would interrupt active sessions. Always verify again after shutdown.
    if (!(await updaterController.revalidateForInstall())) return false;
    await Promise.allSettled([
      localHost
        .connection()
        .then(async (conn) => {
          if (!conn.token) return;
          const client = createDesktopHostClient(conn);
          await client.computer.closeSession("all", AbortSignal.timeout(1_200));
        })
        .catch(() => {}),
    ])
      .then(() => embeddedComputer.stop(2_200))
      .catch(() => {});
    computerStopped = true;
    stoppedForInstall = true;
  }
  if (!(await updaterController.revalidateForInstall())) {
    if (stoppedForInstall) {
      computerStopped = false;
      embeddedComputer.start();
    }
    return false;
  }
  const started = updaterController.install();
  if (!started && stoppedForInstall) {
    computerStopped = false;
    embeddedComputer.start();
  }
  return started;
});
handle("ramulus:desktop-updater-dismiss", () => updaterController.dismiss());

handle("ramulus:consume-pending-deep-links", (win) => {
  rendererReady.add(win.webContents);
  const pendingLinks = deepLinks.consumePendingDeepLinks();
  const pendingFiles = deepLinks.consumePendingOpenFiles();
  for (const item of pendingFiles) {
    sendWorkbenchEvent(focusMainWindow(item), "ramulus:open-file", item);
  }
  for (const event of pendingWorkbenchEvents.get(win.webContents) ?? []) sendWorkbenchEvent(win, ...event);
  pendingWorkbenchEvents.delete(win.webContents);
  return pendingLinks.filter((item) => {
    const target = focusMainWindow(item);
    if (target?.webContents === win.webContents) return true;
    sendWorkbenchEvent(target, "ramulus:deep-link", item);
    return false;
  });
});

browserController.registerHandlers();

function createWindow(record = newRecord("workbench"), background = false, preferencesFrom?: string): BrowserWindow {
  if (!windowChromeLoaded) {
    windowChromeLoaded = true;
    savedWindowChrome = readWindowChrome();
    if (savedWindowChrome?.locale) {
      currentLocale = savedWindowChrome.locale;
      lastTrayState = { ...lastTrayState, locale: savedWindowChrome.locale };
    }
  }
  if (savedWindowChrome) {
    nativeTheme.themeSource = savedWindowChrome.appearance;
  }
  const displays = (screen?.getAllDisplays?.() ?? []).map((d) => d.workArea);
  const savedBounds = visibleBounds(record.bounds, displays);
  const { id, kind, parent, compact, pinned } = record;
  const initialBg = savedWindowChrome?.bgColor ?? defaultWindowBgColor(nativeTheme.shouldUseDarkColors);
  const requested = savedWindowChrome?.translucency ?? process.platform === "darwin";
  const reduced = nativeTheme.prefersReducedTransparency;
  const initialTranslucency = requested && !reduced;
  const isMac = process.platform === "darwin";
  const baseWindowOptions: Electron.BrowserWindowConstructorOptions = {
    width: savedBounds.width,
    height: savedBounds.height,
    ...(savedBounds.x !== undefined && savedBounds.y !== undefined ? { x: savedBounds.x, y: savedBounds.y } : {}),
    minWidth: 390,
    minHeight: 560,
    show: false,
    titleBarStyle: isMac ? "hiddenInset" : useTitleBarOverlay ? "hidden" : "default",
    ...(useTitleBarOverlay ? { titleBarOverlay: titleBarOverlay(nativeTheme.shouldUseDarkColors) } : {}),
    trafficLightPosition: { x: 14, y: 16 },
    ...(isMac
      ? {
          // Chromium chooses an alpha-capable compositor at creation. A window
          // restored at 0% must still support enabling vibrancy without a restart.
          transparent: true,
          backgroundColor: initialTranslucency ? "#00000000" : initialBg,
          ...(initialTranslucency ? { vibrancy: MAC_WINDOW_VIBRANCY } : {}),
          visualEffectState: "active",
        }
      : { backgroundColor: initialBg, ...(APP_ICON_PATH ? { icon: APP_ICON_PATH } : {}) }),
    webPreferences: {
      preload: PRELOAD_PATH,
      zoomMode: "isolated",
      additionalArguments: [
        `--ramulus-window=${JSON.stringify({ id, kind, parent, compact, pinned, preferencesFrom })}`,
        ...(micaSupported ? ["--ramulus-mica"] : []),
      ],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: true,
      spellcheck: false,
    },
  };
  const win = new BrowserWindow(baseWindowOptions);
  if (micaSupported) micaMaterials.set(win, createMicaMaterial(win, initialBg));
  const contents = win.webContents;
  if (useTitleBarOverlay) {
    installOverlayMenu(win, () => showApplicationMenu(win));
  }
  const registration = content.attach(win, record);
  const tokens = new Set<string>();
  frameTokens.set(contents, tokens);
  const clearFrames = () => {
    for (const token of tokens) sandboxFrames.release(token);
    tokens.clear();
  };
  // A signed preview and the installed app can otherwise look identical in
  // the window picker, even down to their saved size and position.
  const previewName = localPreview && process.env.RAMULUS_HOST_NAME?.trim();
  if (previewName) {
    win.on("page-title-updated", (event) => event.preventDefault());
    win.setTitle(previewName);
  }
  if (isMac) {
    windowMaterials.set(win, createWindowMaterial(win, requested, initialBg, reduced));
  }
  if (savedBounds.maximized) {
    win.maximize?.();
  }
  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  let resizePhaseTimer: ReturnType<typeof setTimeout> | null = null;
  let resizePhaseActive = false;
  let lastWindowResizeAt = 0;
  let windowInactive = false;
  const sendWindowActivity = (inactive: boolean) => {
    if (windowInactive === inactive) return;
    windowInactive = inactive;
    if (!win.isDestroyed?.() && !win.webContents.isDestroyed?.()) {
      win.webContents.send("ramulus:window-activity", inactive);
    }
  };
  const sendResizePhase = (active: boolean) => {
    if (resizePhaseActive === active) return;
    resizePhaseActive = active;
    if (!win.isDestroyed?.() && !win.webContents.isDestroyed?.()) {
      win.webContents.send("ramulus:window-resize-phase", active);
    }
  };
  const clearResizePhaseImmediately = () => {
    lastWindowResizeAt = 0;
    if (resizePhaseTimer) {
      clearTimeout(resizePhaseTimer);
      resizePhaseTimer = null;
    }
    sendResizePhase(false);
  };
  const onWindowResize = () => {
    scheduleBoundsSave();
    const now = Date.now();
    // Only engage layout-box freeze during continuous interactive OS border drags (2+ resize ticks
    // within 90ms). Single discrete resizes (window snap, maximize, fullscreen) reflow immediately
    // in one frame without a 100-140ms delayed jump.
    const isContinuousDrag = resizePhaseActive || now - lastWindowResizeAt < 90;
    lastWindowResizeAt = now;
    if (!isContinuousDrag) return;
    sendResizePhase(true);
    if (resizePhaseTimer) clearTimeout(resizePhaseTimer);
    resizePhaseTimer = setTimeout(() => {
      resizePhaseTimer = null;
      lastWindowResizeAt = 0;
      sendResizePhase(false);
    }, 100);
  };
  const persistBounds = () => {
    if (win.isDestroyed?.() || typeof win.getBounds !== "function") return;
    const maximized = Boolean(win.isMaximized?.());
    const b = maximized && typeof win.getNormalBounds === "function" ? win.getNormalBounds() : win.getBounds();
    record.bounds = {
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      ...(maximized ? { maximized: true } : {}),
    };
    sessionStore().save();
  };
  // A new display or a zoom transition can change the backing surface without
  // changing the renderer's glass preference. Reassert the existing material
  // once after geometry settles, without ever detaching it or clearing the canvas.
  let materialDisplay = isMac ? screen.getDisplayMatching(win.getBounds()).id : null;
  let materialMaximized = isMac && win.isMaximized();
  let materialFullscreen = isMac && win.isFullScreen();
  const refreshMacMaterial = () => {
    if (!isMac || win.isDestroyed()) return;
    const display = screen.getDisplayMatching(win.getBounds()).id;
    const maximized = win.isMaximized();
    const fullscreen = win.isFullScreen();
    if (display === materialDisplay && maximized === materialMaximized && fullscreen === materialFullscreen) return;
    materialFullscreen = fullscreen;
    materialDisplay = display;
    materialMaximized = maximized;
    windowMaterials.get(win)?.refresh(nativeTheme.prefersReducedTransparency);
  };
  const scheduleBoundsSave = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      boundsTimer = null;
      refreshMacMaterial();
      persistBounds();
    }, 300);
  };
  win.on?.("resize", onWindowResize);
  win.on?.("move", scheduleBoundsSave);
  win.on?.("maximize", () => {
    clearResizePhaseImmediately();
    scheduleBoundsSave();
  });
  win.on?.("unmaximize", () => {
    clearResizePhaseImmediately();
    scheduleBoundsSave();
  });
  win.on?.("focus", () => {
    try {
      win.flashFrame?.(false);
    } catch {
      // Ignore flashFrame clear errors.
    }
  });
  // A window on another display can stay visible without focus.
  win.on?.("hide", () => sendWindowActivity(true));
  win.on?.("minimize", () => sendWindowActivity(true));
  win.on?.("show", () => sendWindowActivity(false));
  win.on?.("restore", () => sendWindowActivity(false));
  win.on?.("close", (event) => {
    if (!quitting && registration.intercept()) {
      event.preventDefault();
      return;
    }
    if (boundsTimer) {
      clearTimeout(boundsTimer);
      boundsTimer = null;
    }
    if (resizePhaseTimer) {
      clearTimeout(resizePhaseTimer);
      resizePhaseTimer = null;
    }
    sendResizePhase(false);
    persistBounds();
    if (quitting) sessionStore().flush();
  });
  win.on?.("closed", () => {
    if (boundsTimer) {
      clearTimeout(boundsTimer);
      boundsTimer = null;
    }
    if (resizePhaseTimer) {
      clearTimeout(resizePhaseTimer);
      resizePhaseTimer = null;
    }
    resizePhaseActive = false;
    windowInactive = false;
    renderers.delete(contents);
    if (liveCapsuleOwner === win) {
      stopOwnedLive(win);
      if (!liveStopPending()) {
        liveCapsuleOwner = null;
        liveCapsuleController.hide();
      }
    }
    rendererReady.delete(contents);
    trayStates.delete(contents);
    clearFrames();
    registration.remove(quitting);
    const queued = pendingWorkbenchEvents.get(contents) ?? [];
    pendingWorkbenchEvents.delete(contents);
    if (!quitting) {
      for (const [channel, payload] of queued) {
        if (channel === "ramulus:deep-link") deepLinks.enqueueParsedDeepLink(payload);
        if (channel === "ramulus:open-file") sendWorkbenchEvent(focusMainWindow(payload), channel, payload);
        if (channel === "ramulus:notification-click") sendWorkbenchEvent(focusMainWindow(payload), channel, payload);
      }
    }
    if (!content.ordered().length) {
      deepLinks.markNotReady();
      if (!quitting) {
        const tray = shellPrefs.closeToTray ? initializeTray() : null;
        if (tray?.active) {
          trayPanelController?.dispose();
          trayPanelController = null;
          lastTrayState = emptyTrayState();
          tray.updateState(lastTrayState, true);
        } else {
          app.quit();
        }
      }
    }
  });
  renderers.set(win.webContents, 0);
  const publishFullscreen = () => {
    clearResizePhaseImmediately();
    refreshMacMaterial();
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("ramulus:window-fullscreen-changed", win.isFullScreen());
    }
  };
  win.on("enter-full-screen", publishFullscreen);
  win.on("leave-full-screen", publishFullscreen);
  browserController.attachWindow(win);
  const lifecycle = attachRendererLifecycle(win, {
    ...(background ? { reveal: () => win.showInactive() } : {}),
    devUrl: DEV_URL,
    rendererFile: RENDERER_FILE,
    isQuitting: () => quitting,
  });
  // The explicit bridge is the only route from renderer content to the system browser.
  // Sandboxed Design/GenUI/HTML preview iframes render via `about:srcdoc` or active `ramulus-sandbox://frame/<token>` URLs
  // without preload/IPC access; all other subframe navigations remain blocked.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const resetRenderer = () => {
    const generation = renderers.get(contents);
    if (generation !== undefined) renderers.set(contents, generation + 1);
    stopOwnedLive(win);
    rendererReady.delete(contents);
    trayStates.delete(contents);
    registration.reset();
    refreshSystemTray();
    clearFrames();
  };
  let navigating = false;
  win.webContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    if (navigating) resetRenderer();
    navigating = true;
  });
  win.webContents.on("render-process-gone", resetRenderer);
  win.webContents.on("will-frame-navigate", (e) => {
    if (
      e.isMainFrame
        ? !matchesRenderer(e.url, RENDERER_URL)
        : e.url !== "about:srcdoc" &&
          !(sandboxFrames.isAllowedNavigationUrl(e.url) && tokens.has(new URL(e.url).pathname.slice(1)))
    ) {
      e.preventDefault();
    }
  });
  win.webContents.on("will-redirect", (e) => {
    if (!e.isMainFrame || !matchesRenderer(e.url, RENDERER_URL)) e.preventDefault();
  });
  // Allow microphone/media and sanitized clipboard writes ONLY for the trusted main Workbench renderer main frame;
  // deny all other permissions (including clipboard-read), subframes (`about:srcdoc`), foreign WebContents,
  // and `<webview>` guests (which use isolated partitions).
  const matchesRendererRequestingUrl = (value: string): boolean => {
    if (matchesRenderer(value, RENDERER_URL)) return true;
    const parsed = URL.parse(value);
    if (!parsed) return false;
    // Chromium permission checks sometimes pass only the origin (e.g. `http://127.0.0.1:5173/` or `file:///`).
    if (RENDERER_URL.protocol === "file:") {
      return parsed.protocol === "file:" && (parsed.pathname === "/" || parsed.pathname === "");
    }
    return parsed.origin === RENDERER_URL.origin;
  };
  const isTrustedMainRendererFrame = (
    wc: WebContents | null | undefined,
    details?: { isMainFrame?: boolean; requestingUrl?: string },
  ): boolean => {
    if (!wc || wc.isDestroyed?.() || !renderers.has(wc)) return false;
    if (details?.isMainFrame === false) return false;
    if (!matchesRenderer(wc.mainFrame.url, RENDERER_URL)) return false;
    if (details?.requestingUrl && !matchesRendererRequestingUrl(details.requestingUrl)) return false;
    return true;
  };
  const isMediaPermission = (permission: string): boolean =>
    permission === "media" ||
    permission === "microphone" ||
    permission === "audioCapture" ||
    permission === "camera" ||
    permission === "videoCapture";
  const requestedMacMediaKinds = (
    permission: string,
    details?: { mediaTypes?: readonly string[] },
  ): ("microphone" | "camera")[] => {
    const kinds: ("microphone" | "camera")[] = [];
    const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
    if (permission === "microphone" || permission === "audioCapture" || mediaTypes.includes("audio")) {
      kinds.push("microphone");
    }
    if (permission === "camera" || permission === "videoCapture" || mediaTypes.includes("video")) {
      kinds.push("camera");
    }
    if (kinds.length === 0 && permission === "media") {
      kinds.push("microphone");
    }
    return kinds;
  };
  const isClipboardWritePermission = (permission: string): boolean => permission === "clipboard-sanitized-write";
  const isLocalFontsPermission = (permission: string): boolean => permission === "local-fonts";
  const isFullscreenPermission = (permission: string): boolean => permission === "fullscreen";
  win.webContents.session.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (!isTrustedMainRendererFrame(wc, details)) {
      cb(false);
      return;
    }
    if (
      isClipboardWritePermission(permission) ||
      isLocalFontsPermission(permission) ||
      isFullscreenPermission(permission)
    ) {
      cb(true);
      return;
    }
    if (!isMediaPermission(permission)) {
      cb(false);
      return;
    }
    if (process.platform === "darwin" && typeof systemPreferences?.getMediaAccessStatus === "function") {
      try {
        const kinds = requestedMacMediaKinds(permission, details as { mediaTypes?: readonly string[] } | undefined);
        const toAsk: ("microphone" | "camera")[] = [];
        for (const kind of kinds) {
          const status = systemPreferences.getMediaAccessStatus(kind);
          if (status === "denied" || status === "restricted") {
            cb(false);
            return;
          }
          if (status === "not-determined" && typeof systemPreferences.askForMediaAccess === "function") {
            toAsk.push(kind);
          }
        }
        if (toAsk.length > 0) {
          const generation = renderers.get(wc);
          const frame = wc.mainFrame;
          void (async () => {
            for (const kind of toAsk) {
              const granted = await systemPreferences.askForMediaAccess(kind);
              if (
                !granted ||
                quitting ||
                generation !== renderers.get(wc) ||
                !isTrustedMainRendererFrame(wc, details) ||
                wc.mainFrame !== frame
              ) {
                cb(false);
                return;
              }
            }
            cb(true);
          })().catch(() => cb(false));
          return;
        }
      } catch {
        // Fall through if the OS API is unavailable in a given environment.
      }
    }
    cb(true);
  });
  win.webContents.session.setPermissionCheckHandler(
    (wc, permission, _requestingOrigin, details) =>
      isTrustedMainRendererFrame(wc, details) &&
      (isMediaPermission(permission) ||
        isClipboardWritePermission(permission) ||
        isLocalFontsPermission(permission) ||
        isFullscreenPermission(permission)),
  );
  lifecycle.load();
  return win;
}

function notifyPowerResume(force = false) {
  const now = Date.now();
  const runHostWake = force || now - lastPowerResumeAt >= POWER_RESUME_COALESCE_MS;
  if (runHostWake) {
    lastPowerResumeAt = now;
    if (!quitting) {
      embeddedComputer.ensureRunning();
      // Notify the local Host so any live transport_lost / backoff auto-resume timers wake immediately.
      void Promise.resolve(localHost.connection(true))
        .then((conn) => {
          if (quitting || !conn?.baseUrl || !conn.token) return;
          lastHostLiveAt = Date.now();
          const client = createDesktopHostClient(conn);
          return client.notifyPowerResume(AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)]));
        })
        .catch(() => {
          // Best-effort wake signal; local Host may be intentionally stopped or starting.
        });
    }
  }
  broadcastToMainRenderers("ramulus:power-resume");
}

let lastPowerSuspendAt = 0;
function notifyPowerSuspend() {
  const now = Date.now();
  if (quitting || now - lastPowerSuspendAt < 5_000) return;
  lastPowerSuspendAt = now;
  // Notify renderers synchronously so active SSE/Relay streams enter clean suspend before OS sleep freezes TCP sockets.
  broadcastToMainRenderers("ramulus:power-suspend");
  void Promise.resolve(localHost.connection(true))
    .then((conn) => {
      if (quitting || !conn?.baseUrl || !conn.token) return;
      const client = createDesktopHostClient(conn);
      return client.notifyPowerSuspend?.(AbortSignal.any([shutdown.signal, AbortSignal.timeout(700)]));
    })
    .catch(() => {
      // Best-effort sleep signal; never delay OS suspend.
    });
}

function deriveLocalHostTrayNotice(status: LocalHostStatus | null): DesktopTrayLocalHostNotice | null {
  if (!status) return null;
  const issue = status.diagnostics?.issue;
  const hostCrashed =
    status.state === "cleanup_failed" ||
    (status.state !== "running" &&
      status.state !== "starting" &&
      (status.operation?.outcome === "failed" ||
        (issue !== undefined && issue !== "none" && issue !== "build_outdated") ||
        (status.state === "closed" && status.startup !== "suppressed")));
  if (hostCrashed) {
    return { kind: "host_crashed", busyCount: 0 };
  }
  if (status.deferredRestart?.reason === "build_outdated") {
    const busyCount =
      status.deferredRestart.activeAgents +
      status.deferredRestart.pendingAgents +
      (status.deferredRestart.busyJobs ?? 0);
    return { kind: "deferred_upgrade", busyCount };
  }
  if (status.diagnostics?.buildOutdated && status.autoUpgrade?.failedRevision) {
    return { kind: "upgrade_failed", busyCount: 0 };
  }
  return null;
}

function syncLocalHostTrayNotice(status: LocalHostStatus | null): void {
  const next = deriveLocalHostTrayNotice(status);
  lastLocalHostTrayNotice = next;
  trayController?.updateLocalHostNotice(next);
}

function stopDeferredUpgradeWatch(): void {
  if (deferredUpgradeWatchTimer) {
    clearInterval(deferredUpgradeWatchTimer);
    deferredUpgradeWatchTimer = null;
  }
}

const recoveredFailedRestartOpIds = new Set<string>();

function shouldAutoRecoverFailedRestart(status: LocalHostStatus | null): status is LocalHostStatus {
  const op = status?.operation;
  return Boolean(
    status &&
      (status.state === "closed" || status.state === "absent") &&
      status.startup !== "suppressed" &&
      status.actions.includes("start") &&
      op?.action === "restart" &&
      op.settled &&
      op.outcome === "failed" &&
      !op.steps.some(
        (step) => step.failure || /insufficient disk space|SQLITE_FULL|ENOSPC/i.test(step.message ?? ""),
      ) &&
      !recoveredFailedRestartOpIds.has(op.id),
  );
}

async function awaitLocalHostOperation(initialOp: LocalHostOperation): Promise<LocalHostOperation> {
  const pollStart = Date.now();
  let deadline = pollStart + 35_000;
  let current = initialOp;
  const isMigrating = (op: LocalHostOperation) =>
    op.steps.some(
      (step) =>
        step.state === "starting" && Boolean(step.migration || (step.message && /migrat|backup/i.test(step.message))),
    );
  if (isMigrating(current)) deadline = Math.max(deadline, pollStart + 310_000);
  while (!current.settled && !quitting && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const next = await localHost.operation(initialOp.id).catch(() => null);
    if (next) {
      current = next;
      if (isMigrating(current)) deadline = Math.max(deadline, pollStart + 310_000);
    }
  }
  return current;
}

function isClientHandoffDeferred(deferredId: string | undefined): boolean {
  return Boolean(deferredId && (deferredId.startsWith("legacy-handoff-") || deferredId.startsWith("session-handoff-")));
}

function watchDeferredLocalHostUpgrade(
  previousInstanceId: string | null,
  opts?: { clientHandoff?: boolean; sessionOnly?: boolean },
): void {
  if (quitting || deferredUpgradeWatchTimer) return;
  let inFlight = false;
  const clientHandoff = Boolean(opts?.clientHandoff);
  const sessionOnly = Boolean(opts?.sessionOnly);
  deferredUpgradeWatchTimer = setInterval(() => {
    if (quitting || inFlight) return;
    inFlight = true;
    const step = async () => {
      if (clientHandoff) {
        const reconciled = await localHost
          .reconcileBuild?.(sessionOnly ? { sessionOnly: true } : undefined)
          .catch(() => null);
        if (quitting) return;
        if (!reconciled) {
          const status = await localHost.status();
          if (quitting) return;
          syncLocalHostTrayNotice(status);
          stopDeferredUpgradeWatch();
          const swapped = Boolean(
            previousInstanceId &&
              status.state === "running" &&
              status.connection === "connected" &&
              status.instance?.id &&
              status.instance.id !== previousInstanceId,
          );
          if (swapped) {
            localHost.invalidateConnection();
            lastHostLiveAt = Date.now();
            notifyPowerResume(true);
          }
          return;
        }
        syncLocalHostTrayNotice(reconciled.status);
        if (reconciled.mode === "deferred") return;
        stopDeferredUpgradeWatch();
        if (reconciled.mode === "immediate" && reconciled.operation) {
          localHost.invalidateConnection();
          const settled = await awaitLocalHostOperation(reconciled.operation);
          if (quitting) return;
          const finalStatus = await localHost.status().catch(() => null);
          syncLocalHostTrayNotice(finalStatus);
          if (settled.outcome === "complete") {
            lastHostLiveAt = Date.now();
            notifyPowerResume(true);
          }
        }
        return;
      }

      const status = await localHost.status();
      if (quitting) return;
      syncLocalHostTrayNotice(status);
      const swapped = Boolean(
        previousInstanceId &&
          status.state === "running" &&
          status.connection === "connected" &&
          status.instance?.id &&
          status.instance.id !== previousInstanceId,
      );
      if (swapped) {
        stopDeferredUpgradeWatch();
        localHost.invalidateConnection();
        lastHostLiveAt = Date.now();
        notifyPowerResume(true);
        return;
      }
      if (!status.deferredRestart && status.operation?.settled !== false) {
        stopDeferredUpgradeWatch();
        if (shouldAutoRecoverFailedRestart(status) && status.operation) {
          recoveredFailedRestartOpIds.add(status.operation.id);
          kickLocalHostBootstrap();
        }
      }
    };
    void step()
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  }, 3_000);
  deferredUpgradeWatchTimer.unref?.();
}

let bootstrapInFlight: Promise<void> | null = null;

function kickLocalHostBootstrap(mode: "startup" | "session" = "startup") {
  if (quitting || bootstrapInFlight) return;
  bootstrapInFlight = (async () => {
    try {
      const before = await Promise.resolve(localHost.connection(false)).catch(() => null);
      if (before?.token) lastHostLiveAt = Date.now();
      let activeOp = mode === "startup" ? await localHost.bootstrap() : null;
      if (!activeOp && !quitting) {
        const allowAutoUpgrade = mode === "startup" && autoUpgradeEligible();
        if (allowAutoUpgrade) {
          await localHost.setAutoUpgradeWatch?.(true).catch(() => {});
        }
        const reconciled = await localHost
          .reconcileBuild?.(allowAutoUpgrade ? undefined : { sessionOnly: true })
          .catch(() => null);
        if (reconciled) {
          syncLocalHostTrayNotice(reconciled.status);
          if (reconciled.mode === "immediate" && reconciled.operation) {
            activeOp = reconciled.operation;
          } else if (reconciled.mode === "deferred") {
            watchDeferredLocalHostUpgrade(reconciled.status.instance?.id ?? null, {
              clientHandoff: isClientHandoffDeferred(reconciled.deferred?.id),
              sessionOnly: !allowAutoUpgrade,
            });
          }
        }
      }
      const after = await Promise.resolve(localHost.connection(false)).catch(() => null);
      if (after?.token) lastHostLiveAt = Date.now();
      const baseUrlChanged = Boolean(before?.baseUrl && after?.baseUrl && before.baseUrl !== after.baseUrl);
      if (!activeOp || quitting) {
        if (baseUrlChanged && !quitting) notifyPowerResume(true);
        return;
      }
      let current = await awaitLocalHostOperation(activeOp);
      if (!quitting) {
        let finalStatus = await localHost.status().catch(() => null);
        if (shouldAutoRecoverFailedRestart(finalStatus) && finalStatus.operation) {
          recoveredFailedRestartOpIds.add(finalStatus.operation.id);
          const recoveryOp = await localHost.bootstrap().catch(() => null);
          if (recoveryOp && !quitting) {
            current = await awaitLocalHostOperation(recoveryOp);
            finalStatus = await localHost.status().catch(() => null);
          }
        }
        syncLocalHostTrayNotice(finalStatus);
      }
      if (!quitting && (current.outcome === "complete" || baseUrlChanged)) {
        lastHostLiveAt = Date.now();
        notifyPowerResume(true);
      }
    } catch (error) {
      console.error("Local Host startup could not be confirmed:", error);
    } finally {
      if (updaterController.needsStartupHostHealth()) {
        const startupStatus = await localHost.status().catch(() => null);
        const health: DesktopUpgradeHostHealth = !startupStatus
          ? "unknown"
          : startupStatus.state === "running" && startupStatus.connection === "connected" && startupStatus.instance
            ? "healthy"
            : startupStatus.startup === "suppressed" &&
                (startupStatus.state === "absent" || startupStatus.state === "closed")
              ? "not-applicable"
              : "unavailable";
        updaterController.recordStartupHostHealth(health);
      }
      bootstrapInFlight = null;
    }
  })();
}

if (gotSingleInstanceLock) {
  const webAuthnReady = configureBrowserWebAuthn(app, DESKTOP_APP_ID);
  app.whenReady().then(async () => {
    await webAuthnReady;
    if (quitting) return;
    if (process.platform === "darwin") {
      // Older desktop builds could leave a numeric badge on the Dock tile.
      app.dock?.setBadge("");
      app.on("activate", () => app.dock?.setBadge(""));
      nativeTheme.on("updated", () => {
        const reduced = nativeTheme.prefersReducedTransparency;
        for (const { win } of content.ordered()) windowMaterials.get(win)?.update(reduced);
      });
    } else if (useTitleBarOverlay) {
      nativeTheme.on("updated", () => {
        const { symbolColor } = titleBarOverlay(nativeTheme.shouldUseDarkColors);
        for (const { win } of content.ordered()) win.setTitleBarOverlay({ symbolColor });
      });
    }
    if (typeof protocol?.handle === "function") {
      try {
        protocol.handle(SANDBOX_FRAME_SCHEME, (request) => sandboxFrames.handleRequest(request));
      } catch {
        // Ignore duplicate handler registration in test harnesses.
      }
    }
    startRendererPatches();
    // Create the main window first so Chromium starts loading the renderer immediately; defer heavy
    // OS/disk/subprocess startup onto the next tick so boot IPCs (`ramulus:host`, chrome) stay uncontended.
    const restored = getMainWindow() ? [] : sessionStore().launch();
    for (const record of restored.slice(1).reverse()) {
      try {
        createWindow(record, true);
      } catch {
        sessionStore().close(record);
      }
    }
    const initialWin = restored.length ? createWindow(restored[0]) : (getMainWindow() ?? createWindow());
    if (!localPreview) updaterController.start();
    if (rendererPatches) setTimeout(pollRendererPatches, 35_000).unref();
    powerMonitor?.on("suspend", () => {
      desktopHangWatchdog?.suspend();
      notifyPowerSuspend();
    });
    const onWake = () => {
      desktopHangWatchdog?.resume();
      updaterController.resume();
      // A reachable HTTP listener can outlive its login session. Only OS events
      // trigger this check, never the resume signal sent after a successful swap.
      if (process.platform === "darwin" && !deferredUpgradeWatchTimer) kickLocalHostBootstrap("session");
      notifyPowerResume(false);
    };
    powerMonitor?.on("resume", onWake);
    powerMonitor?.on("unlock-screen", onWake);
    app.on("activate", () => {
      if (!quitting) embeddedComputer.ensureRunning();
      const hadWindow = Boolean(getMainWindow());
      focusMainWindow();
      if (!hadWindow || Date.now() - lastHostLiveAt >= HOST_ACTIVATE_FRESH_MS) {
        kickLocalHostBootstrap();
      }
    });

    // Defer non-first-paint OS shell setup (embedded Computer bridge, native menu, tray icon,
    // global shortcuts, login item check) until after the initial window paints (`ready-to-show`),
    // with a bounded fallback so hidden/headless launches still finish initialization.
    let deferredChromeInitialized = false;
    let deferredChromeTimer: ReturnType<typeof setTimeout> | null = null;
    const initDeferredDesktopChrome = () => {
      if (deferredChromeInitialized || quitting) return;
      deferredChromeInitialized = true;
      if (deferredChromeTimer) {
        clearTimeout(deferredChromeTimer);
        deferredChromeTimer = null;
      }
      embeddedComputer.start();
      if (!app.isPackaged && process.platform === "darwin" && APP_ICON_PATH) {
        app.dock?.setIcon?.(APP_ICON_PATH);
      }
      initializeTray();
      rebuildAppMenu();
      if (shellPrefs.quickEntryShortcut) {
        quickEntryController.registerShortcut(shellPrefs.quickEntryShortcut);
      }
      computerLiveSafety.registerDefaultShortcut();
      registerLiveLaunch();
      studioWindows.start();
      if (
        !localPreview &&
        app.isPackaged &&
        shellPrefs.launchAtLogin &&
        typeof app.setLoginItemSettings === "function"
      ) {
        try {
          const alreadyEnabled =
            typeof app.getLoginItemSettings === "function" && app.getLoginItemSettings().openAtLogin === true;
          if (!alreadyEnabled) {
            app.setLoginItemSettings({ openAtLogin: true });
          }
        } catch {
          // Ignore login-item errors on restricted environments.
        }
      }
    };
    initialWin.once?.("ready-to-show", () => setImmediate(initDeferredDesktopChrome));
    deferredChromeTimer = setTimeout(initDeferredDesktopChrome, 1500);
    deferredChromeTimer.unref?.();

    setImmediate(() => {
      if (quitting) return;
      syncEmbeddedComputerHostEnv();
      // Pre-warm single-flight local Host token verification in parallel while Chromium parses
      // the renderer bootstrap bundle so the first `client.snapshot()` hits the warm 30s cache.
      void Promise.resolve(localHost.connection(true)).catch(() => {});
      // Boot the local Host in parallel with Desktop Browser Bridge (Host discovers live bridge
      // dynamically via `<desktopData>/browser-bridge.json`), eliminating serial startup stall!
      if (!quitting) kickLocalHostBootstrap();
      void startDesktopBrowserBridge({
        markerDir: desktopData,
        getBoundGuest: browserController.getBoundGuest,
      })
        .then((bridge) => {
          desktopBrowserBridge = bridge;
          browserController.setSessionAttachListener((sid, wc) => bridge.onLiveGuestAttached(sid, wc));
          if (quitting) {
            desktopBrowserBridge = null;
            browserController.setSessionAttachListener(null);
            void bridge.close().catch(() => {});
            return;
          }
        })
        .catch((error) => {
          console.warn("[browser-bridge] failed to start:", error);
        });
    });
  });

  // Main-window closure decides whether to quit. Closing an auxiliary window must not remove the tray.
  app.on("window-all-closed", () => {});

  app.on("before-quit", (event) => {
    if (updateQuitResolved) return;
    if (!quitting && content.requestQuit()) {
      event.preventDefault();
      return;
    }
    savedSession?.flush();
    quitting = true;
    void desktopHangWatchdog?.stop();
    shutdown.abort();
    updaterController.stop();
    permissionGuideController.dispose();
    quickEntryController.dispose();
    unregisterLiveLaunch();
    studioWindows.dispose();
    computerLiveSafety.dispose();
    liveCapsuleController.dispose();
    stopDeferredUpgradeWatch();
    runtimePower.dispose();
    trayPanelController?.dispose();
    trayPanelController = null;
    trayController?.destroy();
    trayController = null;
    for (const n of activeNotificationsByTag.values()) {
      try {
        n.close();
      } catch {
        // Ignore teardown errors.
      }
    }
    activeNotificationsByTag.clear();
    sandboxFrames.clear();
    const activeBrowserBridge = desktopBrowserBridge;
    desktopBrowserBridge = null;
    browserController.setSessionAttachListener(null);
    if (computerStopped || !embeddedComputer.isRunning()) {
      computerStopped = true;
      void embeddedComputer.stop(0);
      if (activeBrowserBridge) void activeBrowserBridge.close().catch(() => {});
      if (updaterController.shouldInstallOnQuit()) {
        event.preventDefault();
        if (updateQuitValidationPending) return;
        updateQuitValidationPending = true;
        // A stalled network or platform verifier must never trap the user on quit.
        const deadline = setTimeout(() => {
          updateQuitResolved = true;
          updateQuitValidationPending = false;
          app.quit();
        }, 15000);
        void updaterController.revalidateForInstall().then((valid) => {
          clearTimeout(deadline);
          if (updateQuitResolved) return;
          updateQuitResolved = true;
          const started = valid && updaterController.installOnQuit();
          updateQuitValidationPending = false;
          if (!started) setImmediate(() => app.quit());
          else setTimeout(() => app.quit(), 10000).unref();
        });
        return;
      }

      return;
    }
    event.preventDefault();
    const forceQuitTimer = setTimeout(() => {
      computerStopped = true;
      setImmediate(() => app.quit());
    }, 3_800);
    forceQuitTimer.unref();
    // Close active Computer sessions and streams strictly before stopping
    // the embedded daemon so Host cleanup RPCs never race with daemon teardown.
    void Promise.allSettled([
      activeBrowserBridge ? activeBrowserBridge.close().catch(() => {}) : Promise.resolve(),
      localHost
        .connection()
        .then(async (conn) => {
          if (!conn.token) return;
          const client = createDesktopHostClient(conn);
          await client.computer.closeSession("all", AbortSignal.timeout(1_200));
        })
        .catch(() => {}),
    ])
      .then(() => embeddedComputer.stop(2_200))
      .catch(() => {})
      .finally(() => {
        clearTimeout(forceQuitTimer);
        computerStopped = true;
        setImmediate(() => app.quit());
      });
  });

  app.on("will-quit", () => {
    unregisterLiveLaunch();
    computerLiveSafety.dispose();
    liveCapsuleController.dispose();
  });
}
