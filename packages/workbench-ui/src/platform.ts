// Shell differences injected by each client (Desktop, Mobile, Web/H5). See docs/en/architecture/clients.md.
// The Workbench never reaches native capabilities directly; a missing capability shows as unavailable.

import type { InspectedInvitation } from "@ramulus/client";
import type {
  BrowserDiscoveredServer,
  CloudHostDirectoryEntry,
  HostBindingsDocument,
  HostInvitation,
  NotificationKind,
} from "@ramulus/core";
import type {
  LocalHostAction,
  LocalHostDeferRestartRequest,
  LocalHostDeferRestartResult,
  LocalHostOperation,
  LocalHostRecoveryRequest,
  LocalHostRecoveryResult,
  LocalHostReview,
  LocalHostStatus,
} from "@ramulus/host-service";
import type { Locale } from "@ramulus/i18n/runtime";
import { createBrowserFullscreen } from "./browser-fullscreen.ts";
import type { ShortcutPrefs } from "./state/shortcuts.ts";

export type PlatformKind = "web" | "desktop" | "mobile";

export type DesktopMenuAction =
  | "computer-live"
  | "new-agent"
  | "new-terminal"
  | "new-browser"
  | "open-folder"
  | "command-palette"
  | "shortcuts-cheatsheet"
  | "open-settings"
  | "open-updates"
  | "open-keys"
  | "open-voice"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset";

export interface ForwardedShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface DesktopDeepLinkPayload {
  url: string;
  pairCode?: string;
  invite?: string;
  hostId?: string;
  agentId?: string;
  companionId?: string;
  scheduleId?: string;
  cloudAuthCode?: string;
  cloudAuthState?: string;
  cloudAuthError?: string;
  cloudAuthLinked?: string;
  cloudDeviceCode?: string;
}

export interface DesktopOpenFilePayload {
  path: string;
  isDirectory: boolean;
}

export interface DesktopQuickEntryPayload {
  text: string;
  imageDataUrl?: string;
  target?: "new" | "companion";
}

export type DesktopKeepAwakeMode = "off" | "prevent_sleep" | "prevent_lock";
export type DesktopUpdateMode = "auto" | "notify" | "manual";

export interface DesktopShellPreferences {
  closeToTray: boolean;
  launchAtLogin: boolean;
  quickEntryShortcut: string;
  updateChannel: "stable" | "beta";
  updateMode?: DesktopUpdateMode;
  updatePausedUntil?: number;
  /** Keep the computer awake for background Companion triggers and long-running turns (default: "off"). */
  keepAwakeMode?: DesktopKeepAwakeMode;
  /** Automatically restart the local Host when idle after a newer build is installed (default: true). */
  autoUpgradeLocalHost?: boolean;
  /** Device-local choice for signed Host patches. Absent on shells without support. */
  silentHostPatches?: boolean;
}

export interface DesktopTrayItem {
  id: string;
  kind: "approval" | "question" | "failed" | "completed" | "companion" | "plan" | "running";
  title: string;
  subtitle?: string;
  executor?: string;
  projectName?: string;
  agentId?: string;
  companionId?: string;
  hostId?: string;
  scheduleId?: string;
  notificationId?: string;
  deepLink?: string;
  updatedAt?: number;
  unread?: boolean;
}

export type DesktopTrayPalette = "ramulus" | "paper" | "rose" | "iris" | "slate" | "neutral";

export interface DesktopTrayCustomPalette {
  surface: string;
  raised: string;
  inset: string;
  text: string;
  secondary: string;
  muted: string;
  border: string;
  selection: string;
  accent: string;
  button: string;
  buttonText: string;
}

export interface DesktopTrayState {
  locale: Locale;
  connection: "live" | "connecting" | "reconnecting" | "offline" | "unauthorized";
  hostName?: string;
  onlineHosts?: number;
  totalHosts?: number;
  running: boolean;
  hasUnreadNotifications: boolean;
  dndUntil: number | null;
  dndActive: boolean;
  quickEntryShortcut?: string;
  /** Canonical voice dictation shortcut chord synced from Workbench Shortcuts settings (e.g. `⌥⌘V`). */
  voiceDictateShortcut?: string;
  theme?: DesktopTrayPalette;
  darkTheme?: DesktopTrayPalette;
  /** Optional derived token sets when a user-created custom theme is active. */
  customPalette?: {
    light?: DesktopTrayCustomPalette;
    dark?: DesktopTrayCustomPalette;
  };
  /** Device-local light-mode translucency level (0–100) synced from Workbench Appearance settings. */
  glass?: number;
  /** Device-local dark-mode translucency level (0–100) synced from Workbench Appearance settings. */
  darkGlass?: number;
  items: DesktopTrayItem[];
}

export type DesktopTrayAction =
  | { kind: "open-agent"; agentId: string; hostId?: string; notificationId?: string }
  | { kind: "open-companion"; companionId?: string; hostId?: string; notificationId?: string }
  | { kind: "open-plans"; scheduleId?: string; notificationId?: string }
  | { kind: "open-uri"; url: string; notificationId?: string }
  | { kind: "new-agent" }
  | { kind: "set-dnd"; preset: "off" | "30m" | "1h" | "2h" | "tomorrow" | "indefinite" }
  | { kind: "mark-all-read" };

export interface DesktopUpdateStatus {
  state: "idle" | "checking" | "available" | "downloading" | "downloaded" | "not_available" | "unsupported" | "error";
  currentVersion: string;
  availableVersion?: string | null;
  progressPercent?: number | null;
  checkedAt?: number;
  downloadBytes?: number;
  transfer?: { transferred: number; total: number; bytesPerSecond?: number } | null;
  downloadFailed?: boolean;
  downloadPhase?: "retrying" | "verifying" | null;
  downloadFailure?: "verification" | "network" | "unavailable" | null;
  /** The current release will install automatically only when Desktop actually quits. */
  installOnQuit?: boolean;
  message?: string | null;
  channel: "stable" | "beta" | "nightly";
  urgency?: "normal" | "important";
  releaseSummary?: string;
  /** Source SHA for the selected immutable Nightly update, when available. */
  availableBuildSha?: string;
  /** Durable local confirmation for the most recent Nightly Desktop install attempt. */
  upgradeAttempt?: DesktopUpgradeAttempt;
  shouldNotify?: boolean;
}

export type DesktopUpgradeResult = "pending" | "success" | "unchanged" | "unexpected" | "unknown";
export type DesktopUpgradeHostHealth = "healthy" | "unavailable" | "not-applicable" | "unknown";
export type DesktopUpgradeChannel = "stable" | "beta" | "nightly";

export interface DesktopUpgradeIdentity {
  version: string;
  sha: string;
  channel: DesktopUpgradeChannel;
  architecture: string;
}

export interface DesktopUpgradeAttempt {
  result: DesktopUpgradeResult;
  source: DesktopUpgradeIdentity;
  target: DesktopUpgradeIdentity;
  validatedDigest: { sha256: string; sha512: string };
  attemptedAt: number;
  completedAt?: number;
  hostHealth?: DesktopUpgradeHostHealth;
  /** Localized for the current session when sent to the renderer; never persisted. */
  message?: string;
}

export interface DesktopScreenCaptureResult {
  dataUrl: string;
  width: number;
  height: number;
  name: string;
}

export interface DesktopDiagnosticsExportResult {
  savedPath: string | null;
  filesIncluded: number;
}

export interface WorkbenchDesktopShellAdapter {
  windows?: import("./windows.ts").DesktopWindows;
  getPreferences(): Promise<DesktopShellPreferences>;
  inspectPreferences?(shortcut?: string): Promise<{
    launchAtLogin: boolean | null;
    quickEntryShortcut: string | null;
    validatedShortcut: string | null;
    defaults: DesktopShellPreferences;
    channelLocked: boolean;
  }>;
  setPreferences(patch: Partial<DesktopShellPreferences>): Promise<{
    prefs: DesktopShellPreferences;
    shortcutRegistered?: boolean;
    shortcutError?: string | null;
  }>;
  updateTrayState?(state: DesktopTrayState): Promise<void>;
  setLocale?(locale: Locale): Promise<void>;
  setShortcutBindings?(bindings: ShortcutPrefs["bindings"]): Promise<void>;
  captureScreen(mode: "screen" | "window"): Promise<DesktopScreenCaptureResult | null>;
  openQuickEntry(): Promise<void>;
  exportDiagnostics(): Promise<DesktopDiagnosticsExportResult | null>;
  updater: {
    status(): Promise<DesktopUpdateStatus>;
    check(): Promise<DesktopUpdateStatus>;
    download?(channel: DesktopUpdateStatus["channel"], version: string): Promise<DesktopUpdateStatus>;
    install(): Promise<boolean>;
    dismiss?(): Promise<DesktopUpdateStatus>;
    onStatus(listener: (status: DesktopUpdateStatus) => void): () => void;
  };
}

export interface DesktopNotificationClickPayload {
  agentId?: string;
  hostId?: string;
  companionId?: string;
  scheduleId?: string;
  notificationId?: string;
  url?: string;
}

export interface WorkbenchDesktopEventsAdapter {
  onMenuAction?: (listener: (action: DesktopMenuAction) => void) => () => void;
  onWebviewShortcut?: (listener: (event: ForwardedShortcutEvent) => void) => () => void;
  onNotificationClick?: (listener: (payload: DesktopNotificationClickPayload) => void) => () => void;
  onTrayAction?: (listener: (action: DesktopTrayAction) => void) => () => void;
  onDeepLink?: (listener: (payload: DesktopDeepLinkPayload) => void) => () => void;
  onOpenFile?: (listener: (payload: DesktopOpenFilePayload) => void) => () => void;
  onQuickEntrySubmit?: (listener: (payload: DesktopQuickEntryPayload) => void) => () => void;
}

export type SystemPrivacyPane =
  | "microphone"
  | "camera"
  | "screen_recording"
  | "accessibility"
  | "full_disk_access"
  | "automation"
  | "local_network"
  | "notifications";

export type SystemPermissionId = SystemPrivacyPane;

export type SystemPermissionStatus =
  "granted" | "not_determined" | "denied" | "restricted" | "check_manually" | "managed_by_os" | "unsupported";

export type AppCodeSignatureKind = "developer_id" | "local_cert" | "ad_hoc" | "unsigned" | "dev_runtime" | "unknown";

export interface SystemPermissionsCodeSignature {
  /** Signing category of the currently running macOS Desktop app bundle. */
  kind: AppCodeSignatureKind;
  /** Bundle/signing identifier reported by `codesign` (e.g. "dev.ramulus.desktop"). */
  identifier?: string | null;
  /** Primary leaf certificate authority / common name (e.g. "Developer ID Application: …" or "Ramulus Local"). */
  authority?: string | null;
  /** Apple Developer Team ID when signed with Developer ID. */
  teamId?: string | null;
  /** Truncated SHA-256 fingerprint of the bundle's normalized Designated Requirement (or CDHash for ad-hoc). */
  requirementHash?: string | null;
  /** True when the bundle's Designated Requirement changed since the previous Desktop launch. */
  changedSinceLastLaunch?: boolean;
  /** Previous launch's signing category when a signature change was detected. */
  previousKind?: AppCodeSignatureKind | null;
  /** Previous launch's signing authority when a signature change was detected. */
  previousAuthority?: string | null;
  /** True when the Desktop app version changed since the previous launch. */
  appVersionChanged?: boolean;
  /** Previous launch's Desktop app version. */
  previousAppVersion?: string | null;
  /** Current Desktop app version. */
  currentAppVersion?: string | null;
  /** Verifiable macOS permissions that were granted on a previous launch and are now missing after update/re-sign. */
  lostAfterUpdate?: SystemPermissionId[];
}

export interface SystemPermissionEntry {
  id: SystemPermissionId;
  status: SystemPermissionStatus;
  /** True when the primary action can trigger a native OS consent dialog directly. */
  canRequest: boolean;
  /** True when the OS exposes a direct System Settings / Preferences pane for this item. */
  canOpenSettings: boolean;
  /** True when this permission can be safely reset for the app's own bundle ID via macOS `tccutil reset`. */
  canReset?: boolean;
  /** True when granting or toggling this permission typically requires restarting the app or runtime. */
  restartRecommended?: boolean;
  /** Optional supplementary fact token or short note (e.g. "app_granted", "restart_required", "system_events_ok"). */
  detail?: string | null;
}

export interface LocalNetworkTestResult {
  ok: boolean;
  target: string;
  latencyMs: number | null;
  checkedAt: number;
  message?: string | null;
}

export interface SystemPermissionDragTarget {
  /** Display name of the macOS .app bundle being dragged (e.g. "Ramulus.app" or "Electron.app"). */
  bundleName: string;
  /** True when running a packaged Ramulus.app build rather than a dev Electron host. */
  isPackaged: boolean;
  /** True when the native macOS floating drag-guide helper binary is available on this host. */
  hasNativeGuide?: boolean;
  /** Permission IDs on this platform whose OS privacy list accepts dragging the .app bundle directly. */
  supportedPermissions: SystemPermissionId[];
}

export interface SystemPermissionGuideCopy {
  waitingSettings: string;
  instruction: string;
  instructionDragging: string;
  instructionDropped: string;
  instructionGranted: string;
  instructionAllGranted: string;
  dragHint: string;
  dragBadge: string;
  draggingHint: string;
  droppedHint: string;
  grantedHint: string;
  relaunchHint: string;
  relaunchButton: string;
  nextButton: string;
  doneButton: string;
  revealTooltip: string;
  focusSettingsTooltip: string;
  closeTooltip: string;
  fallbackHint: string;
  devBadge: string;
  paneLabels: Partial<Record<SystemPermissionId, string>>;
}

export interface SystemPermissionGuideOpenOptions {
  /** Target macOS privacy pane to open and anchor the floating drag helper to. */
  pane: SystemPermissionId;
  /** Ordered drag-supported permission IDs exposed as live step tabs inside the floating panel. */
  queue?: readonly SystemPermissionId[] | undefined;
  /** Preferred light/dark appearance matching the active Workbench theme. */
  appearance?: "light" | "dark" | undefined;
  /** Optional `#RRGGBB` accent tint matching the active Workbench palette. */
  accentHex?: string | undefined;
  /** Localized UI strings rendered inside the native floating panel. */
  copy?: SystemPermissionGuideCopy | undefined;
}

export type SystemPermissionGuidePhase = "idle" | "waiting_settings" | "ready" | "dragging" | "dropped" | "granted";

export interface SystemPermissionGuideState {
  active: boolean;
  pane: SystemPermissionId | null;
  phase: SystemPermissionGuidePhase;
  queue: SystemPermissionId[];
}

export interface SystemPermissionsSnapshot {
  platform: "darwin" | "win32" | "linux" | "unknown";
  checkedAt: number;
  /** True when Desktop owns the macOS privacy envelope inherited by child tools. */
  inheritsPrivacyEnvelope: boolean;
  /** True when Desktop can cleanly relaunch itself after granting restart-sensitive permissions. */
  canRelaunch: boolean;
  permissions: SystemPermissionEntry[];
  /** Most recent persisted Local Network test result (if any). */
  lastLocalNetworkTest?: LocalNetworkTestResult | null;
  /** True when Accessibility & Screen Recording came from a live non-cached out-of-process macOS TCC probe. */
  liveTccProbed?: boolean;
  /** macOS code-signing & update-drift metadata for diagnosing TCC invalidations across updates. */
  signature?: SystemPermissionsCodeSignature | null;
  /** Native drag-to-authorize metadata when the host OS supports dragging the .app bundle onto System Settings. */
  dragTarget?: SystemPermissionDragTarget | null;
}

export interface SystemPermissionActionResult {
  id: SystemPermissionId;
  action: "request" | "open_settings";
  triggered: boolean;
  status: SystemPermissionStatus;
  message?: string | null;
}

export interface SystemPermissionResetResult {
  id: SystemPermissionId;
  ok: boolean;
  message?: string | null;
}

export interface WorkbenchSystemPermissionsAdapter {
  /** Inspect all OS privacy and notification permissions without raising unsolicited prompts. */
  inspect(): Promise<SystemPermissionsSnapshot>;
  /** Trigger native OS permission prompt where supported, or open the relevant OS privacy pane. */
  request(id: SystemPermissionId): Promise<SystemPermissionActionResult>;
  /** Open the exact OS System Settings / Preferences pane for this permission. */
  openSettings(id: SystemPermissionId): Promise<boolean>;
  /** Probe local network connectivity (mDNS multicast or explicit private LAN host:port) and persist result. */
  testLocalNetwork(target?: string | null): Promise<LocalNetworkTestResult>;
  /** Safely reset a stale macOS TCC entry for this app's own bundle ID (allowlisted services only). */
  resetPermission?: (id: SystemPermissionId) => Promise<SystemPermissionResetResult>;
  /** Relaunch Desktop cleanly so newly granted macOS TCC permissions take full effect. */
  relaunchApp?: () => Promise<boolean>;
  /** Open the target macOS privacy pane alongside the native floating AppKit drag-to-authorize panel. */
  openDragGuide?: (opts: SystemPermissionGuideOpenOptions) => Promise<boolean>;
  /** Dismiss the native floating drag-to-authorize panel if currently open. */
  closeDragGuide?: () => Promise<boolean>;
  /** Query the live state of the native floating drag-to-authorize panel. */
  getDragGuideState?: () => Promise<SystemPermissionGuideState>;
  /** Subscribe to live state changes emitted by the native floating drag-to-authorize panel. */
  onDragGuideChange?: (listener: (state: SystemPermissionGuideState) => void) => () => void;
  /** Subscribe to live permission snapshots pushed while the native floating drag guide polls TCC. */
  onPermissionsChanged?: (listener: (snapshot: SystemPermissionsSnapshot) => void) => () => void;
  /** Reveal the enclosing app bundle in Finder as a fallback for manual System Settings selection. */
  revealAppBundle?: () => Promise<boolean>;
}

export type WindowAppearance = "system" | "light" | "dark";
export type ResolvedWindowAppearance = "light" | "dark";

export interface SystemChromeOptions {
  appearance: ResolvedWindowAppearance;
  /** Hex color matching the active top status-bar / browser-chrome surface. */
  statusBarColor: string;
  /** Hex color matching the bottom system navigation bar surface. */
  navigationBarColor: string;
  /** Whether the WebView overlays native system bars (edge-to-edge). */
  overlay: boolean;
  /** Hide system status bar for immersive fullscreen modes (e.g. Computer fullscreen). */
  hidden?: boolean;
}

export interface FullscreenControl {
  isActive(): boolean;
  subscribe(onChange: () => void): () => void;
  toggle(): Promise<void>;
}

export type WebAppInstallState = "insecure" | "manual" | "ready" | "prompting" | "installed";

export interface WebAppInstallation {
  getState(): WebAppInstallState;
  subscribe(onChange: () => void): () => void;
  prompt(): Promise<void>;
  /** Only offered by a local browser Workbench, after a separate confirmation. */
  connectToWebApp?: () => Promise<void>;
  /** Pick up an approved pairing from another window in this browser profile. */
  watchLocalPairing?: () => () => void;
}

/** Hosted Web builds have their own release sequence, independent of Desktop tags. */
export interface HostedWebRelease {
  version: string;
  revision: string;
  previous: string;
  level: "quiet" | "feature" | "important";
  notes: { en: string; "zh-CN": string }[];
}

export interface WebUpdateStatus {
  state: "idle" | "checking" | "current" | "checkFailed" | "ready" | "applying" | "applyFailed";
  release?: {
    version: string;
    summary: string;
    important: boolean;
    channel?: "stable" | "beta" | "nightly";
    revision?: string;
    hosted?: HostedWebRelease;
  };
  deferred?: boolean;
}

export interface WebUpdates {
  getState(): WebUpdateStatus;
  subscribe(onChange: () => void): () => void;
  check(): void;
  defer(): void;
  apply(canReload: () => boolean): void;
}

export type MobileUpdateChannel = "stable" | "beta" | "nightly";

/** Native update destinations stay inside the mobile shell. */
export type MobileUpdateStatus = {
  currentVersion: string;
  checkedAt?: number;
  channel: MobileUpdateChannel;
} & (
  | { state: "idle" | "checking" | "current" | "error" }
  | {
      state: "available";
      availableVersion: string;
      source: "store" | "download";
      releaseSummary: string | null;
      deferred: boolean;
      skipped?: boolean;
      download?:
        | { phase: "downloading"; bytes: number; total: number; stalled: boolean; waiting?: boolean }
        | { phase: "ready"; name: string }
        | { phase: "failed" | "invalid" }
        | undefined;
    }
);

export interface MobileUpdates {
  autoDownload?(): boolean;
  setAutoDownload?(enabled: boolean): void;
  getState(): MobileUpdateStatus;
  subscribe(onChange: () => void): () => void;
  check(): Promise<MobileUpdateStatus>;
  defer(): void;
  skip?(): void;
  cancelDownload?(): Promise<void>;
  showDownloads?(): Promise<void>;
  openWebsite(): void;
  openUpdate(): Promise<void>;
}

export interface AppMenuItemDescriptor {
  path: number[];
  label: string;
  type: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  accelerator?: string;
  enabled: boolean;
  checked?: boolean;
  submenu?: AppMenuItemDescriptor[];
}

export interface WindowHints {
  /** The OS draws macOS-style traffic lights inside the title bar in windowed mode. */
  trafficLights?: boolean;
  /** Windows provides a live menu snapshot and resolves command IDs against the current native menu. */
  appMenu?: {
    getItems(): Promise<AppMenuItemDescriptor[]>;
    runItem(path: number[]): Promise<void>;
    showNative(): Promise<void>;
  };
  /** The window can show the desktop through native vibrancy. */
  translucency?: boolean;
  /** Optional Windows system backdrop. Resolve true once the native surface is ready. */
  setMica?: (enabled: boolean, bgColor: string) => Promise<boolean>;
  /** The title bar is a drag region for moving the window. */
  draggableTitleBar?: boolean;
  fullscreen?: FullscreenControl;
  /** Synchronizes native window vibrancy/chrome appearance with the Workbench and returns the resolved mode. */
  setAppearance?: (appearance: WindowAppearance, bgColor?: string) => Promise<ResolvedWindowAppearance>;
  /** Synchronizes native window translucency (enables OS vibrancy when active; disables it at 0% to save GPU/power). */
  setTranslucency?: (enabled: boolean, bgColor?: string) => Promise<boolean>;
  /** Applies native renderer zoom (e.g. Electron `webFrame.setZoomFactor`) so viewport, media queries and portals scale natively. */
  setZoomFactor?: (factor: number, headerHeight?: number) => void;
  /** Synchronizes native mobile/tablet status bar, navigation bar, and edge-to-edge tinting. */
  setSystemChrome?: (options: SystemChromeOptions) => Promise<void>;
}

export type BrowserAppearanceOverride = "system" | "light" | "dark";

export type { BrowserDiscoveredServer };

export interface BrowserElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserInspectionTarget =
  | { x: number; y: number; lock?: boolean; detail?: "hover" | "full" }
  | { depth: number; detail?: "hover" | "full" }
  | { cachedHover: true };

export interface BrowserHoverHit {
  tagName: string;
  selector: string;
  rect: BrowserElementRect;
  unchanged?: boolean;
}

export type BrowserDevToolsDock = "bottom" | "right" | "detach";

export interface BrowserDevToolsOptions {
  devToolsGuestId?: number | null;
}

export type DetectedBrowserBrand =
  "chrome" | "chrome-canary" | "chrome-beta" | "arc" | "brave" | "edge" | "dia" | "vivaldi" | "chromium" | "firefox";

export interface DetectedBrowserProfile {
  id: string;
  name: string;
  email?: string | null;
  hasCookies: boolean;
  hasBookmarks: boolean;
  bookmarkCount?: number | null;
}

export interface DetectedLocalBrowser {
  id: DetectedBrowserBrand;
  name: string;
  family: "chromium" | "firefox";
  requiresKeychain: boolean;
  profiles: DetectedBrowserProfile[];
}

export interface BrowserLocalImportRequest {
  browserId: DetectedBrowserBrand;
  sourceProfileId: string;
  targetProfileId: string;
  importCookies: boolean;
  importBookmarks: boolean;
  domains?: string[];
}

export interface BrowserLocalImportResult {
  cookiesImported: number;
  cookiesSkipped: number;
  bookmarks: Array<{ url: string; title: string; favicon?: string | null }>;
  warnings: string[];
  keychainDenied?: boolean;
  error?: string | null;
}

export interface BrowserInspectedElement {
  tagName: string;
  id: string;
  classes: string[];
  selector: string;
  role: string;
  ariaLabel: string;
  text: string;
  outerHtml: string;
  rect: BrowserElementRect;
  styles: {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    color: string;
    backgroundColor: string;
    display: string;
    padding: string;
    borderRadius: string;
  };
  ancestors: { selector: string; tagName: string }[];
  depth: number;
}

export interface BrowserCaptureResult {
  dataUrl: string;
  width: number;
  height: number;
}

export interface BrowserCookieImportResult {
  imported: number;
  skipped: number;
  errors: string[];
}

export interface BrowserExtensionInfo {
  id: string;
  name: string;
  version: string;
  path: string;
}

export interface BrowserFoundInPage {
  guestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface BrowserDownload {
  id: string;
  name: string;
  state: "downloading" | "paused" | "completed" | "cancelled" | "failed";
  received: number;
  total: number;
  resumable: boolean;
  retryable: boolean;
}
export interface BrowserSitePermission {
  origin: string;
  key:
    | "sysPerm.item.camera"
    | "sysPerm.item.microphone"
    | "sysPerm.item.notifications"
    | "browser.location"
    | "browser.clipboardRead"
    | "browser.network";
  allowed: boolean;
}
export type BrowserActivityAction =
  | { type: "pause" | "resume" | "cancel" | "retry" | "reveal"; id: string }
  | { type: "clearDownloads" }
  | { type: "resetPermission"; origin: string; key: BrowserSitePermission["key"] };
export interface BrowserActivity {
  downloads: BrowserDownload[];
  permissions: BrowserSitePermission[];
}

export interface WorkbenchBrowserAdapter {
  browserActivity?(profileId: string, action?: BrowserActivityAction): Promise<BrowserActivity>;
  onBrowserActivity?(listener: (profileId: string, activeDownloads: number) => void): () => void;
  onSearchSelection?(listener: (guestId: number, query: string) => void): () => void;

  /** True when the Electron hardened `<webview>` surface is available. */
  nativeWebview: boolean;
  /** Discover live local loopback HTTP servers (optionally prioritized for a workspace path). */
  discoverServers(workspacePath?: string | null): Promise<BrowserDiscoveredServer[]>;
  /** Capture a live guest viewport or cropped rect (in CSS pixels) as a PNG data URL. */
  capturePage(guestId: number, rect?: BrowserElementRect): Promise<BrowserCaptureResult>;
  /** Copy a PNG data URL directly to the native clipboard as an image. */
  copyImage(dataUrl: string): Promise<void>;
  /** Write captured text without moving focus away from the browser surface. */
  copyText?(text: string): Promise<void>;
  /** Save a PNG data URL via the native save dialog. Returns saved path or null if canceled. */
  saveImage(dataUrl: string, defaultName: string): Promise<string | null>;
  /** Inspect a point in guest CSS viewport coordinates, or walk the locked node's ancestry. */
  inspectAt(guestId: number, target: BrowserInspectionTarget): Promise<BrowserInspectedElement | null>;
  /** Fast hover-only inspection returning tag, selector, and rect without styles/HTML serialization. */
  inspectHover?(guestId: number, x: number, y: number): Promise<BrowserHoverHit | null>;
  /** Pre-initialize the isolated-world element inspector before the first hover pointermove. */
  warmInspector?(guestId: number): Promise<void>;
  /** Read the locked node's current bounds without collecting markup or styles. */
  measureLocked?(guestId: number, depth: number): Promise<BrowserElementRect | null>;
  /** Forward a wheel scroll event to a guest while an interactive capture overlay covers it. */
  sendWheel(guestId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  /** Override `prefers-color-scheme` on a guest via CDP Emulation. */
  setAppearance(guestId: number, appearance: BrowserAppearanceOverride): Promise<void>;
  /** Open, close, or toggle Chromium DevTools (detached, or docked into `options.devToolsGuestId`). */
  devTools(guestId: number, action: "toggle" | "open" | "close", options?: BrowserDevToolsOptions): Promise<boolean>;
  /** Run or continue Chromium find-in-page on a guest. */
  findInPage(
    guestId: number,
    text: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ): Promise<void>;
  /** Stop Chromium find-in-page highlighting on a guest. */
  stopFindInPage(guestId: number): Promise<void>;
  /** Import cookies from JSON, Netscape cookies.txt, Cookie header, or cURL command into a profile partition. */
  importCookies(profileId: string, rawText: string, defaultUrl?: string): Promise<BrowserCookieImportResult>;
  /** Detect locally installed desktop browsers and their profiles without prompting Keychain. */
  detectLocalBrowsers?(): Promise<DetectedLocalBrowser[]>;
  /** Import cookies and/or bookmarks directly from a detected desktop browser profile. */
  importFromLocalBrowser?(request: BrowserLocalImportRequest): Promise<BrowserLocalImportResult>;
  /** Pick a cookies (.json/.txt) or bookmarks (.html) file via native dialog. */
  pickImportFile(kind: "cookies" | "bookmarks"): Promise<{ name: string; content: string } | null>;
  /** Clear cookies/cache/storage for a profile partition. */
  clearProfileData(profileId: string, kinds: ("cookies" | "cache" | "storage")[]): Promise<void>;
  /** Permanently wipe storage/cache/extensions for a deleted profile partition. */
  deleteProfile?(profileId: string): Promise<void>;
  /** Bind a live `<webview>` guest WebContents to a Host BrowserSession ID (or unbind with null). */
  bindSession?(guestId: number, sessionId: string | null): Promise<void>;
  /** Notify main process when a keep-alive `<webview>` guest transitions between visible and hidden tabs. */
  setGuestVisibility?(guestId: number, visible: boolean): Promise<void>;
  /** List unpacked Chrome extensions loaded in a profile partition. */
  listExtensions(profileId: string): Promise<BrowserExtensionInfo[]>;
  /** Pick and load an unpacked Chrome extension folder into a profile partition. */
  loadExtension(profileId: string): Promise<BrowserExtensionInfo | null>;
  /** Unload a Chrome extension from a profile partition. */
  removeExtension(profileId: string, extensionId: string): Promise<void>;
  /** Subscribe to guest `target="_blank"` link open requests (returned function unsubscribes). */
  onOpenTab(listener: (payload: { guestId: number; url: string }) => void): () => void;
  /** Subscribe to guest find-in-page match count updates. */
  onFoundInPage(listener: (payload: BrowserFoundInPage) => void): () => void;
  /** Subscribe to guest DevTools open/close transitions. */
  onDevToolsChanged?(listener: (payload: { guestId: number; open: boolean }) => void): () => void;
  /** Subscribe to guest console error/warning count changes (resets on main-frame navigation). */
  onErrorCountChanged?(listener: (payload: { guestId: number; errors: number; warnings: number }) => void): () => void;
  onPasskeyHint?(listener: (guestId: number) => void): () => void;
  /** Subscribe to guest renderer process crashes. */
  onGuestCrashed?(listener: (payload: { guestId: number; reason: string }) => void): () => void;
  /** Subscribe to guest audio playback start/pause transitions. */
  onMediaChanged?(listener: (payload: { guestId: number; audible: boolean }) => void): () => void;
}

export interface WorkbenchHaptics {
  impact(style: "light" | "medium" | "heavy"): void;
  notify(type: "success" | "warning" | "error"): void;
  /** Subtle selection tick for switches, segmented controls, tabs, and detent snaps. */
  selection?(): void;
}

export type SaveClientFileMode = "downloads" | "save-as";

export interface SaveClientFileInput {
  /** Authenticated original supplied in bounded parts when the device cannot fetch a direct URL. */
  stream?: ReadableStream<Uint8Array>;
  filename: string;
  mimeType?: string;
  blob?: Blob;
  bytes?: Uint8Array;
  text?: string;
  url?: string;
  /** Optional local Host absolute path for zero-copy native Desktop saves (verified by main process). */
  localPath?: string;
  /** Save directly to OS Downloads (default on Desktop) or open native Save As dialog. */
  mode?: SaveClientFileMode;
}

export interface SaveClientFileResult {
  saved: boolean;
  canceled?: boolean;
  /** Saved local OS file path when available (Desktop), usable with `platform.revealPath`. */
  path?: string;
  /** Final saved filename (may include deduplication suffix like `photo (1).jpg`). */
  filename?: string;
}

export type CopyClientImageMode = "image" | "file" | "image+file";

export interface CopyClientImageInput {
  mode: CopyClientImageMode;
  filename: string;
  mimeType?: string;
  /** Raw original image bytes (PNG/JPEG/WebP/GIF/AVIF/SVG). */
  bytes?: Uint8Array;
  /** Optional PNG raster bytes for non-PNG/JPEG formats when writing bitmap representation. */
  pngBytes?: Uint8Array;
  /** Verified `/media-stream/` URL on local or paired Host for zero-heap streaming into clipboard staging. */
  url?: string;
  /** Local Host absolute path for zero-copy native file clipboard reference (verified by main process). */
  localPath?: string;
}

export interface CopyClientFileInput {
  filename: string;
  mimeType?: string;
  bytes?: Uint8Array;
  text?: string;
  url?: string;
  localPath?: string;
}

export interface WorkbenchDeviceAdapter {
  /** Scan a QR code (e.g. Host pairing / invitation) using native camera; returns decoded string or null if cancelled. */
  scanQrCode?: () => Promise<string | null>;
  /** Pick image(s) from native camera or photo library; avoids WKWebView detached-input drops. */
  pickMedia?: (source: "camera" | "photos") => Promise<File[]>;
  /** Open OS native share sheet for text, code, or links. */
  share?: (data: { title?: string; text?: string; url?: string }) => Promise<void>;
  /** Export or save a file natively (Capacitor Filesystem + Share on Mobile; native Downloads / Save As on Desktop). */
  saveFile?: (data: SaveClientFileInput) => Promise<boolean | SaveClientFileResult>;
  /** Native OS image clipboard write supporting bitmap-only, original file-only, or composite bitmap + original file. */
  copyImage?: (data: CopyClientImageInput) => Promise<boolean>;
  /** Native OS file clipboard write (macOS NSFilenamesPboardType / Windows CF_HDROP / Linux text/uri-list). */
  copyFile?: (data: CopyClientFileInput) => Promise<boolean>;
  /** Native clipboard read fallback when browser `navigator.clipboard.readText()` is restricted on iOS/WebViews. */
  readClipboardText?: () => Promise<string | null>;
  /** Native clipboard write bridge (e.g. `@capacitor/clipboard` on Mobile WebViews or Electron main process). */
  writeClipboardText?: (text: string) => Promise<void>;
  /** Lock or unlock screen orientation (e.g. landscape for immersive Computer sessions). */
  setOrientationLock?: (mode: "auto" | "landscape" | "portrait") => Promise<void>;
}

export interface WorkbenchNotificationPayload {
  updatedAt?: number;
  id: string;
  title: string;
  body: string;
  tag?: string;
  silent?: boolean;
  priority?: "urgent" | "normal" | "low";
  agentId?: string;
  hostId?: string;
  companionId?: string;
  scheduleId?: string;
  notificationId?: string;
  deepLink?: string;
}

export interface WorkbenchPushPreferenceSync {
  locale: Locale;
  mutedEvents: ("needs_approval" | "needs_answer" | "completed" | "failed")[];
  mutedKinds?: NotificationKind[];
  dndUntil: number | null;
  quietHours: { enabled: boolean; start: string; end: string; allowUrgent: boolean };
}

export interface WorkbenchNotificationsAdapter {
  /** Inspect current OS notification permission state without prompting. */
  checkPermission?: () => Promise<"granted" | "denied" | "prompt" | "unsupported">;
  /** Request OS notification permission if not yet granted. */
  requestPermission?: () => Promise<"granted" | "denied" | "prompt">;
  /** Schedule an immediate local/OS notification when an Agent/Companion/Plan needs attention. */
  notify?: (payload: WorkbenchNotificationPayload) => Promise<boolean | void>;
  /** Dismiss any active OS notification matching `tag` once the user views or reads the item. */
  dismissByTag?: (tag: string) => Promise<void>;
  /** Synchronize native app icon / PWA badge count. */
  setBadgeCount?: (count: number, opts?: { urgent?: boolean }) => Promise<void>;
  /** Synchronize device push routing preferences (locale, muted events, DND, quiet hours) with connected Hosts. */
  syncPushPreferences?: (prefs: WorkbenchPushPreferenceSync) => Promise<void>;
}

/** Main-process isolated sandbox frame document store (used on Desktop so sandboxed iframes do not inherit strict main-frame CSP). */
export interface WorkbenchSandboxFrameAdapter {
  register(html: string): Promise<{ id: string; url: string }>;
  release(id: string): Promise<void>;
}

export type ComputerLiveCapsuleStatus = "guide" | "act" | "preempted" | "stopping" | "unconfirmed" | "stopped";
export type ComputerLiveCapsuleSubMode = "guide" | "act";

export type ComputerLiveCapsuleAction =
  | { kind: "submit"; sessionId: string; liveRunId: string; text: string; submissionId?: string }
  | { kind: "open-task"; sessionId: string; liveRunId: string }
  | { kind: "microphone"; sessionId: string; liveRunId: string }
  | { kind: "toggle-submode"; targetSubMode: ComputerLiveCapsuleSubMode; sessionId?: string | null }
  | { kind: "handoff-bg"; sessionId?: string | null }
  | { kind: "emergency-stop"; sessionId?: string | null };

export interface ComputerLiveCapsuleSubmission {
  sessionId: string;
  liveRunId: string;
  submissionId: string;
  status: "accepted" | "rejected" | "unknown" | "discarded";
}

export interface ComputerLiveCapsuleState {
  sessionId: string | null;
  liveRunId?: string | null;
  canSubmit?: boolean;
  canSelectAgent?: boolean;
  canTalk?: boolean;
  micOpen?: boolean;
  status: ComputerLiveCapsuleStatus;
  subMode: ComputerLiveCapsuleSubMode;
  voiceLevel: number;
  voiceActive: boolean;
  label: string | null;
  locale: Locale;
  displayId: number | null;
  transcript?: string | null;
  providerLabel?: string | null;
  progressLabel?: string | null;
  avoidBounds?: { x: number; y: number; width: number; height: number } | null;
}

export type ComputerLiveCapsuleStatePatch = Partial<ComputerLiveCapsuleState>;

export interface ComputerLiveEmergencyShortcutResult {
  registered: boolean;
  accelerator: string | null;
  error: string | null;
}

export interface ComputerLiveEmergencyStopPayload {
  requestId?: string;
  delivery?: "pending" | "confirmed" | "unknown";
  sessionId: string | "all";
  reason: string;
  source: "global_shortcut" | "live_capsule";
  triggeredAt: number;
  accelerator?: string | null;
}

/** Focusless floating Live Capsule & OS-level global emergency shortcut bridge supplied by Desktop shell. */
export interface WorkbenchComputerLiveAdapter {
  showCapsule(state?: ComputerLiveCapsuleStatePatch): Promise<ComputerLiveCapsuleState>;
  hideCapsule(sessionId?: string): Promise<void>;
  updateCapsuleState(patch: ComputerLiveCapsuleStatePatch): Promise<ComputerLiveCapsuleState>;
  setEmergencyShortcut(accelerator: string): Promise<ComputerLiveEmergencyShortcutResult>;
  getLaunchShortcut?(): Promise<string | null>;
  resolveCapsuleSubmission?(result: ComputerLiveCapsuleSubmission): Promise<void>;
  onCapsuleAction(listener: (action: ComputerLiveCapsuleAction) => void): () => void;
  onEmergencyStop(listener: (event: ComputerLiveEmergencyStopPayload) => void): () => void;
}

export interface WorkbenchPlatform {
  kind: PlatformKind;
  /** Build channel for isolated Nightly installations. Stable and Beta retain their existing update preferences. */
  distribution?: "nightly";
  /** Full source commit associated with this client build. */
  buildSha?: string;
  /** ISO UTC build timestamp associated with this client build. */
  buildDate?: string;
  /** Single-line summary associated with this client build. */
  buildSummary?: string;
  /** Native folder picker on the Host machine. Absent → remote Host directory browser or manual path input. */
  pickFolder?: () => Promise<string | null>;
  /** Native multi-folder picker on Desktop. Absent → fall back to single pickFolder or RemoteDirBrowser. */
  pickFolders?: (opts?: { defaultPath?: string }) => Promise<string[]>;
  /** Opens a URL outside the Workbench (system browser). Absent → a new browser tab where possible. */
  openExternal?: (url: string) => void;
  /** Opens a local OS privacy permission pane (e.g. macOS Accessibility or Screen Recording). Absent → unavailable. */
  openSystemPrivacySettings?: (pane: SystemPrivacyPane) => Promise<boolean>;
  /** Unified Desktop OS privacy & notification permissions inspection/request bridge. Absent → unavailable. */
  systemPermissions?: WorkbenchSystemPermissionsAdapter;
  /** Restarts Desktop's embedded Computer daemon to pick up fresh OS TCC grants or recover a crashed daemon. */
  refreshComputerRuntime?: () => Promise<boolean>;
  /** Reveals a Host path in the OS file manager. Absent → unavailable. */
  revealPath?: (path: string) => void;
  /** Optional native haptic feedback bridge (Capacitor Haptics on Mobile; navigator.vibrate fallback on Web). */
  haptics?: WorkbenchHaptics;
  /** Optional native mobile/tablet device capabilities (QR scanner, camera/photos, share, clipboard, orientation). */
  device?: WorkbenchDeviceAdapter;
  /** Optional native local/push notifications bridge for background Agent attention alerts. */
  notifications?: WorkbenchNotificationsAdapter;
  /** Optional Desktop main-process event hooks (native menu actions, webview shortcut forwarding, notification clicks). */
  desktopEvents?: WorkbenchDesktopEventsAdapter;
  /** Optional Desktop shell built-ins (tray, launch at login, Quick Entry, screen capture, updater, diagnostics). */
  desktop?: WorkbenchDesktopShellAdapter;
  /** Embedded browser capabilities supplied by native desktop shells (or synthetic fixtures). */
  browser?: WorkbenchBrowserAdapter;
  /** Focusless floating Live Capsule & OS-level global emergency shortcut bridge (Desktop shell). */
  computerLive?: WorkbenchComputerLiveAdapter;
  /** Isolated sandbox protocol adapter for untrusted HTML preview iframes (e.g. Electron `ramulus-sandbox://`). */
  sandboxFrame?: WorkbenchSandboxFrameAdapter;
  localHost?: {
    status(): Promise<LocalHostStatus>;
    diagnose?(): Promise<LocalHostStatus>;
    recover?(request: LocalHostRecoveryRequest): Promise<LocalHostRecoveryResult>;
    revealLog?(): Promise<boolean>;
    review(action: LocalHostAction): Promise<LocalHostReview>;
    apply(review: LocalHostReview): Promise<LocalHostOperation>;
    deferRestart?(request?: LocalHostDeferRestartRequest): Promise<LocalHostDeferRestartResult>;
    cancelDeferredRestart?(): Promise<LocalHostStatus>;
    operation(id: string): Promise<LocalHostOperation | null>;
  };
  remoteHosts?: {
    inspect(invitation: HostInvitation, signal?: AbortSignal): Promise<InspectedInvitation>;
    claimByShortCode?(address: string, shortCode: string, signal?: AbortSignal): Promise<InspectedInvitation>;
    /** Device-local AI sharing preference across current and future pairings. */
    aiSharing?: {
      decision(): boolean | undefined;
      setEnabled(enabled: boolean): Promise<void>;
    };
    pair(invitation: InspectedInvitation, name: string, aiSharing?: boolean): Promise<string>;
    pairCloudHost?(entry: CloudHostDirectoryEntry, accessToken: string, deviceName: string): Promise<string>;
    pending(): HostBindingsDocument["pending"];
    pendingRotation(): string | null;
    resume(): Promise<string>;
    discardPending(): Promise<void>;
    rotate(key: string): Promise<void>;
    storageStatus?: () => { backend: "secure" | "preferences" | "localStorage"; error: string | null };
    resetCorruptedStorage?: () => Promise<void>;
    setAlias?: (key: string, alias: string | null) => Promise<void>;
  };
  /** Drains any cold-launch deep links buffered before `<Workbench>` mounted its event listener. */
  consumePendingDeepLinks?: () => {
    url: string;
    pairCode?: string;
    invite?: string;
    hostId?: string;
    agentId?: string;
    companionId?: string;
    scheduleId?: string;
  }[];
  window?: WindowHints;
  /** Installation of the browser shell on its current origin. */
  webApp?: WebAppInstallation;
  /** Identity of the currently loaded document, even while another worker is waiting. */
  webRelease?: HostedWebRelease;
  webUpdates?: WebUpdates;
  /** Native Mobile release check with store/download/website fallback. */
  mobileUpdates?: MobileUpdates;
  /** Only available on native shells built for direct frontend delivery. */
  frontendPatches?: {
    status(): Promise<{ enabled: boolean }>;
    setEnabled(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  };
  /** Optional interactive browser preview mode (used on `ramulus.app` so visitors without a local Host can explore first). */
  demoMode?: {
    active: boolean;
    enter: () => void;
    exit: () => void;
  };
}

const WEB_IMPACT_MS: Record<"light" | "medium" | "heavy", number> = {
  light: 8,
  medium: 16,
  heavy: 24,
};

const WEB_NOTIFY_PATTERN: Record<"success" | "warning" | "error", number[]> = {
  success: [10, 35, 14],
  warning: [16, 40, 16],
  error: [22, 35, 22, 35, 30],
};

function canVibrate(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return false;
  const userActivation = (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation;
  if (userActivation && !userActivation.hasBeenActive) return false;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  return true;
}

export function createWebHaptics(): WorkbenchHaptics {
  return {
    impact(style) {
      if (!canVibrate()) return;
      try {
        navigator.vibrate(WEB_IMPACT_MS[style]);
      } catch {
        // Ignore browser autoplay/gesture restrictions
      }
    },
    notify(type) {
      if (!canVibrate()) return;
      try {
        navigator.vibrate(WEB_NOTIFY_PATTERN[type]);
      } catch {
        // Ignore browser autoplay/gesture restrictions
      }
    },
    selection() {
      if (!canVibrate()) return;
      try {
        navigator.vibrate(5);
      } catch {
        // Ignore browser autoplay/gesture restrictions
      }
    },
  };
}

function createWebNotificationsAdapter(): WorkbenchNotificationsAdapter {
  const activeByTag = new Map<string, Notification>();

  return {
    async checkPermission() {
      if (typeof Notification === "undefined") return "unsupported";
      if (Notification.permission === "granted") return "granted";
      if (Notification.permission === "denied") return "denied";
      return "prompt";
    },
    async requestPermission() {
      if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") return "denied";
      try {
        const res = await Notification.requestPermission();
        if (res === "granted") return "granted";
        if (res === "denied") return "denied";
        return "prompt";
      } catch {
        return "denied";
      }
    },
    async notify(payload) {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
      const tag = payload.tag || payload.id;
      const detail: DesktopNotificationClickPayload = {
        ...(payload.agentId ? { agentId: payload.agentId } : {}),
        ...(payload.hostId ? { hostId: payload.hostId } : {}),
        ...(payload.companionId ? { companionId: payload.companionId } : {}),
        ...(payload.scheduleId ? { scheduleId: payload.scheduleId } : {}),
        ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
        ...(payload.deepLink ? { url: payload.deepLink } : {}),
      };
      try {
        if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
          const reg = await navigator.serviceWorker.ready;
          if (typeof reg.showNotification === "function") {
            await reg.showNotification(payload.title, {
              body: payload.body,
              tag,
              icon: "/icon-192.png",
              badge: "/icon-monochrome-192.png",
              silent: payload.silent === true,
              data: detail,
            });
            return true;
          }
        }
      } catch {
        // Fall back to direct Web Notification constructor.
      }
      try {
        const prev = activeByTag.get(tag);
        if (prev) {
          try {
            prev.close();
          } catch {
            // Ignore close errors.
          }
          activeByTag.delete(tag);
        }
        const n = new Notification(payload.title, {
          body: payload.body,
          tag,
          icon: "/icon-192.png",
          silent: payload.silent === true,
        });
        activeByTag.set(tag, n);
        n.onclose = () => {
          if (activeByTag.get(tag) === n) activeByTag.delete(tag);
        };
        n.onclick = () => {
          window.focus?.();
          window.dispatchEvent(new CustomEvent("ramulus:notification-click", { detail }));
          n.close();
        };
        return true;
      } catch {
        return false;
      }
    },
    async dismissByTag(tag) {
      if (!tag) return;
      const existing = activeByTag.get(tag);
      if (existing) {
        activeByTag.delete(tag);
        try {
          existing.close();
        } catch {
          // Ignore close errors.
        }
      }
      try {
        if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
          const reg = await navigator.serviceWorker.ready;
          const list = await reg.getNotifications?.({ tag });
          if (list) {
            for (const n of list) n.close();
          }
        }
      } catch {
        // Ignore Service Worker notification cleanup failures.
      }
    },
    async setBadgeCount(count) {
      const clamped = Number.isFinite(count) ? Math.max(0, Math.min(9999, Math.trunc(count))) : 0;
      try {
        const nav = navigator as Navigator & {
          setAppBadge?: (contents?: number) => Promise<void>;
          clearAppBadge?: () => Promise<void>;
        };
        if (clamped > 0 && typeof nav.setAppBadge === "function") {
          await nav.setAppBadge(clamped);
        } else if (clamped === 0 && typeof nav.clearAppBadge === "function") {
          await nav.clearAppBadge();
        }
      } catch {
        // Ignore unsupported Badging API.
      }
    },
  };
}

/** True when this shell has no local Host daemon and connects exclusively to paired remote Hosts (Mobile app or Web Relay shell). */
export function isRemoteOnlyPlatform(platform: Pick<WorkbenchPlatform, "kind" | "remoteHosts">): boolean {
  return platform.kind === "mobile" || (platform.kind === "web" && Boolean(platform.remoteHosts));
}

/** Default adapter for the browser build: no privileged capabilities, with safe Web Share/Vibration/Notification bridges. */
export function webPlatform(): WorkbenchPlatform {
  const fullscreen = typeof document !== "undefined" ? createBrowserFullscreen(document) : undefined;
  const share =
    typeof navigator !== "undefined" && typeof navigator.share === "function"
      ? async (data: { title?: string; text?: string; url?: string }) => {
          await navigator.share(data);
        }
      : null;
  const distribution = import.meta.env?.VITE_RAMULUS_DISTRIBUTION === "nightly" ? "nightly" : undefined;
  const buildSha = readBuildFlag(import.meta.env?.VITE_RAMULUS_BUILD_SHA);
  const buildDate = readBuildFlag(import.meta.env?.VITE_RAMULUS_BUILD_DATE);
  const buildSummary = readBuildFlag(import.meta.env?.VITE_RAMULUS_BUILD_SUMMARY);
  return {
    kind: "web",
    ...(distribution ? { distribution } : {}),
    ...(buildSha ? { buildSha } : {}),
    ...(buildDate ? { buildDate } : {}),
    ...(buildSummary ? { buildSummary } : {}),
    openExternal: (url) => {
      globalThis.open?.(url, "_blank", "noopener,noreferrer");
    },
    haptics: createWebHaptics(),
    notifications: createWebNotificationsAdapter(),
    ...(share ? { device: { share } } : {}),
    window: {
      trafficLights: false,
      translucency: false,
      draggableTitleBar: false,
      ...(fullscreen ? { fullscreen } : {}),
    },
  };
}

function readBuildFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
