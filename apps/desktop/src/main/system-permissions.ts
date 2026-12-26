// Desktop OS privacy & notification permissions controller.
// Keeps every macOS/Windows System Settings deep-link, non-poisoning live TCC probe,
// Apple Events trigger, private-LAN connectivity probe, code-signing drift detection,
// and allowlisted self-TCC reset behind narrow main-process allowlists.
import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { isIP, createConnection as netCreateConnection } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  AppCodeSignatureKind,
  LocalNetworkTestResult,
  SystemPermissionActionResult,
  SystemPermissionDragTarget,
  SystemPermissionEntry,
  SystemPermissionId,
  SystemPermissionResetResult,
  SystemPermissionStatus,
  SystemPermissionsCodeSignature,
  SystemPermissionsSnapshot,
} from "@ramulus/workbench-ui";
import type { DesktopRuntimeIdentity } from "./distribution.ts";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";

const SYSTEM_PERMISSION_IDS: readonly SystemPermissionId[] = [
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
  "automation",
  "local_network",
  "notifications",
] as const;

const VERIFIABLE_PERMISSION_IDS = new Set<SystemPermissionId>([
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
]);

export const MACOS_DRAG_SUPPORTED_PERMISSIONS: readonly SystemPermissionId[] = [
  "accessibility",
  "screen_recording",
  "full_disk_access",
] as const;

export interface ResolvedMacAppBundle {
  path: string;
  bundleName: string;
}

/**
 * Resolves the outermost valid macOS `.app` bundle enclosing an executable path
 * (e.g. `/Applications/Ramulus.app/Contents/MacOS/Ramulus` -> `/Applications/Ramulus.app`,
 * skipping nested `Contents/Frameworks/* Helper.app` bundles).
 */
export function resolveMacAppBundlePath(execPath: string = process.execPath): ResolvedMacAppBundle | null {
  if (!execPath || typeof execPath !== "string") return null;
  const resolved = resolve(execPath);
  const { root } = parse(resolved);
  const parts = resolved
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let current = root;
  for (const seg of parts) {
    current = join(current, seg);
    if (!seg.toLowerCase().endsWith(".app")) continue;
    try {
      const info = statSync(current);
      if (info.isDirectory() && existsSync(join(current, "Contents", "Info.plist"))) {
        return { path: current, bundleName: basename(current) };
      }
    } catch {
      // Continue scanning if this segment is inaccessible.
    }
  }
  return null;
}

export function isSystemPermissionId(value: unknown): value is SystemPermissionId {
  return typeof value === "string" && (SYSTEM_PERMISSION_IDS as readonly string[]).includes(value);
}

export const MACOS_SYSTEM_PRIVACY_URLS: Readonly<Record<SystemPermissionId, string>> = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  camera: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  full_disk_access: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  local_network: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
  notifications: "x-apple.systempreferences:com.apple.preference.notifications",
};

/** Allowlisted macOS `tccutil reset <Service> <bundleId>` services (own bundle ID only). */
export const RESETTABLE_TCC_SERVICES: Partial<Readonly<Record<SystemPermissionId, string>>> = {
  microphone: "Microphone",
  camera: "Camera",
  screen_recording: "ScreenCapture",
  accessibility: "Accessibility",
  full_disk_access: "SystemPolicyAllFiles",
  automation: "AppleEvents",
};

const WINDOWS_SYSTEM_PRIVACY_URLS: Partial<Readonly<Record<SystemPermissionId, string>>> = {
  microphone: "ms-settings:privacy-microphone",
  camera: "ms-settings:privacy-webcam",
  notifications: "ms-settings:notifications",
};

const STATE_FILE = "system-permissions.json";
const LOCAL_NET_TIMEOUT_MS = 3_000;
const MDNS_REPLY_TIMEOUT_MS = 2_000;
const AUTOMATION_TIMEOUT_MS = 10_000;
const LIVE_PROBE_TIMEOUT_MS = 2_000;
const CODESIGN_TIMEOUT_MS = 2_500;
const TCCUTIL_TIMEOUT_MS = 5_000;
const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

// Use the service declared in this distribution's NSBonjourServices.
export function localNetworkPromptPacket(service: DesktopRuntimeIdentity["bonjourService"]): Buffer {
  const labels = [...service.split("."), "local"];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // QDCOUNT
  const name = labels.flatMap((label) => [label.length, ...Buffer.from(label, "ascii")]);
  return Buffer.concat([header, Buffer.from(name), Buffer.from([0, 0, 12, 0, 1])]); // Root, PTR, IN
}

// RFC 6762 unicast-response (QU bit = 0x8001) PTR query for `_services._dns-sd._udp.local`.
// Responders on the local LAN answer directly to our ephemeral UDP socket, letting us
// verify actual packet transit rather than trusting a local `sendto()` success callback.
const MDNS_DISCOVERY_QU_PACKET = Buffer.from([
  0x00,
  0x00, // Transaction ID
  0x00,
  0x00, // Flags (standard query)
  0x00,
  0x01, // QDCOUNT = 1
  0x00,
  0x00, // ANCOUNT = 0
  0x00,
  0x00, // NSCOUNT = 0
  0x00,
  0x00, // ARCOUNT = 0
  0x09,
  0x5f,
  0x73,
  0x65,
  0x72,
  0x76,
  0x69,
  0x63,
  0x65,
  0x73, // _services
  0x07,
  0x5f,
  0x64,
  0x6e,
  0x73,
  0x2d,
  0x73,
  0x64, // _dns-sd
  0x04,
  0x5f,
  0x75,
  0x64,
  0x70, // _udp
  0x05,
  0x6c,
  0x6f,
  0x63,
  0x61,
  0x6c, // local
  0x00, // root
  0x00,
  0x0c, // QTYPE = PTR
  0x80,
  0x01, // QCLASS = IN with QU (unicast response requested) bit
]);

const FDA_SUBPROCESS_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const home = process.env.RAMULUS_FDA_PROBE_HOME || os.homedir();
const candidates = [
  path.join(home, "Library", "Application Support", "com.apple.TCC", "TCC.db"),
  path.join(home, "Library", "Safari", "Bookmarks.plist"),
  path.join(home, "Library", "Mail"),
  path.join(home, "Library", "Messages"),
  "/Library/Application Support/com.apple.TCC/TCC.db",
];
let sawDenied = false;
for (const p of candidates) {
  try {
    const info = fs.statSync(p);
    if (info.isDirectory()) {
      fs.readdirSync(p);
      process.stdout.write("granted");
      process.exit(0);
    }
    const fd = fs.openSync(p, fs.constants.O_RDONLY);
    try {} finally { fs.closeSync(fd); }
    process.stdout.write("granted");
    process.exit(0);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EACCES")) sawDenied = true;
  }
}
process.stdout.write(sawDenied ? "not_determined" : "check_manually");
`;

export interface LiveTccProbeResult {
  accessibility: boolean;
  screenRecording: boolean;
}

export interface RawAppCodeSignature {
  kind: AppCodeSignatureKind;
  identifier: string | null;
  authority: string | null;
  teamId: string | null;
  requirementHash: string | null;
}

interface PersistedSignatureRecord {
  kind: AppCodeSignatureKind;
  identifier: string | null;
  authority: string | null;
  teamId: string | null;
  requirementHash: string | null;
  appVersion: string | null;
  observedAt: number;
}

interface PersistedSystemPermissionsState {
  lastLocalNetworkTest?: LocalNetworkTestResult | null;
  lastLocalNetworkRequirementHash?: string | null;
  lastLocalNetworkAppVersion?: string | null;
  lastSignature?: PersistedSignatureRecord | null;
  lastGrantedPermissions?: SystemPermissionId[];
}

export interface SystemPermissionsDeps {
  desktopData: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  now?: () => number;
  getLocale?: () => Locale;
  canRelaunch?: boolean;
  /** Packaged Electron `.app` mode (enables self-reset & signature-drift tracking). */
  isPackaged?: boolean | undefined;
  /** Current Desktop version string (used to detect post-update permission drift). */
  appVersion?: string | undefined;
  identity: DesktopRuntimeIdentity;
  /** Path to the running executable or `.app` bundle (used by default `inspectCodeSignature`). */
  execPath?: string | undefined;
  resolveAppBundle?: () => ResolvedMacAppBundle | null;
  hasNativeGuide?: () => boolean;
  systemPreferences?: {
    getMediaAccessStatus?: (mediaType: "microphone" | "camera" | "screen") => string;
    askForMediaAccess?: (mediaType: "microphone" | "camera") => Promise<boolean>;
    isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  };
  desktopCapturer?: {
    getSources?: (options: {
      types: ("screen" | "window")[];
      thumbnailSize?: { width: number; height: number };
    }) => Promise<unknown[]>;
  };
  shell: {
    openExternal: (url: string) => Promise<void> | void;
    showItemInFolder?: (fullPath: string) => void;
  };
  notification?: {
    isSupported: () => boolean;
    showTest: (title: string, body: string) => boolean;
  };
  /**
   * Out-of-process live macOS TCC probe (e.g. `ramulus-computer --cua-internal-permission-probe`).
   * Avoids poisoning Electron's per-process negative `CGPreflightScreenCaptureAccess()` cache
   * and detects live grants/revocations immediately without waiting for app relaunch.
   */
  probeLiveTcc?: () => Promise<LiveTccProbeResult | null>;
  probeFullDiskAccess?: () => SystemPermissionStatus;
  /**
   * Optional short-lived subprocess Full Disk Access probe so freshly granted or revoked
   * FDA toggles are detected immediately while Electron itself still needs relaunch.
   */
  probeLiveFullDiskAccess?: () => Promise<SystemPermissionStatus | null>;
  /** Optional macOS code-signature inspector for detecting signing drift across updates. */
  inspectCodeSignature?: () => Promise<RawAppCodeSignature | null>;
  /** Optional allowlisted `tccutil reset <service> <bundleId>` executor. */
  resetTccService?: (service: string, bundleId: string) => Promise<{ ok: boolean; message?: string | null }>;
  triggerAutomationPrompt?: () => Promise<{ ok: boolean; message?: string | null }>;
  /** Fires an mDNS query solely to trigger macOS's Local Network consent prompt. */
  triggerLocalNetworkPrompt?: () => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>;
  /** Verifies Local Network reachability via mDNS response (used by `testLocalNetwork("")`). */
  probeMdns?: () => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>;
  probeLanTcp?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>;
}

export interface DesktopSystemPermissionsController {
  inspect(): Promise<SystemPermissionsSnapshot>;
  request(id: SystemPermissionId): Promise<SystemPermissionActionResult>;
  openSettings(id: SystemPermissionId): Promise<boolean>;
  testLocalNetwork(target?: string | null): Promise<LocalNetworkTestResult>;
  resetPermission(id: SystemPermissionId): Promise<SystemPermissionResetResult>;

  getAppBundlePath(): string | null;
  revealAppBundle(): boolean;
}

function mapMediaStatus(raw: string | undefined): SystemPermissionStatus {
  switch (raw) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    case "restricted":
      return "restricted";
    case "not-determined":
      return "not_determined";
    default:
      return "not_determined";
  }
}

/**
 * On macOS, Electron's `getMediaAccessStatus("screen")` wraps `CGPreflightScreenCaptureAccess()`,
 * which is strictly a boolean (`true` -> `"granted"`, `false` -> `"denied"`). It cannot distinguish
 * "never granted" from "explicitly denied", so map bare `"denied"` to `"not_determined"` while
 * preserving `"granted"` and `"restricted"`.
 */
function mapScreenFallbackStatus(raw: string | undefined): SystemPermissionStatus {
  if (raw === "granted") return "granted";
  if (raw === "restricted") return "restricted";
  return "not_determined";
}

function isValidBundleId(value: string | undefined | null): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 160 &&
    /^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(value) &&
    !value.startsWith("com.github.Electron")
  );
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  // RFC1918 private ranges
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Link-local (Bonjour / APIPA)
  if (a === 169 && b === 254) return true;
  // Shared address space (RFC6598 / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateLanIpv6(ip: string): boolean {
  const clean = ip.split("%")[0]?.toLowerCase() ?? "";
  if (!clean || clean === "::1" || clean === "::") return false;
  // Link-local fe80::/10 or ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(clean)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(clean)) return true;
  return false;
}

function isMdnsLocalHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower.length > 253 || !lower.endsWith(".local")) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/.test(lower);
}

function isLocalNetworkBlockedCode(code: string | undefined): boolean {
  return code === "EPERM" || code === "EACCES" || code === "EHOSTUNREACH" || code === "ENETUNREACH";
}

export type ParsedLocalNetworkTarget =
  { kind: "mdns" } | { kind: "tcp"; host: string; port: number; display: string } | { kind: "invalid"; reason: string };

/**
 * Strictly parses and allowlists a Local Network test target.
 * Accepts empty input (mDNS multicast probe) or a private LAN IP / `.local` host with port.
 * Rejects loopback (`127.x`, `::1`, `localhost`) and public internet destinations.
 */
export function parseLocalNetworkTarget(raw?: string | null): ParsedLocalNetworkTarget {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { kind: "mdns" };
  if (trimmed.length > 280 || /[\s\r\n\0]/.test(trimmed)) {
    return { kind: "invalid", reason: "invalid_target" };
  }

  let host = "";
  let port: number | null = null;

  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    if (!parsed || !parsed.hostname) return { kind: "invalid", reason: "invalid_target" };
    host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (parsed.port) {
      port = Number(parsed.port);
    } else {
      port = parsed.protocol === "https:" ? 443 : 80;
    }
  } else if (trimmed.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed);
    if (!m?.[1] || !m[2]) return { kind: "invalid", reason: "invalid_target" };
    host = m[1];
    port = Number(m[2]);
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon <= 0 || trimmed.indexOf(":") !== lastColon) {
      return { kind: "invalid", reason: "port_required" };
    }
    host = trimmed.slice(0, lastColon);
    const portStr = trimmed.slice(lastColon + 1);
    if (!/^\d{1,5}$/.test(portStr)) return { kind: "invalid", reason: "invalid_port" };
    port = Number(portStr);
  }

  if (port === null || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return { kind: "invalid", reason: "invalid_port" };
  }

  const lowerHost = host.toLowerCase();
  if (lowerHost === "localhost" || lowerHost === "::1" || lowerHost.startsWith("127.") || lowerHost === "0.0.0.0") {
    return { kind: "invalid", reason: "loopback_disallowed" };
  }

  const ipVer = isIP(host);
  const allowed =
    ipVer === 4 ? isPrivateLanIpv4(host) : ipVer === 6 ? isPrivateLanIpv6(host) : isMdnsLocalHostname(lowerHost);
  if (!allowed) {
    return { kind: "invalid", reason: "non_lan_target" };
  }

  const display = ipVer === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  return { kind: "tcp", host, port, display };
}

/**
 * Given a macOS executable path inside an `.app` bundle (`.../Ramulus.app/Contents/MacOS/Ramulus`),
 * returns the outer `.app` bundle path, or `null` when not running from an `.app` bundle.
 */
export function resolveMacAppBundleFromExecutable(execPath: string | undefined | null): string | null {
  if (!execPath || typeof execPath !== "string") return null;
  if (execPath.endsWith(".app")) return execPath;
  const macOsDir = dirname(execPath);
  if (basename(macOsDir) !== "MacOS") return null;
  const contentsDir = dirname(macOsDir);
  if (basename(contentsDir) !== "Contents") return null;
  const bundleDir = dirname(contentsDir);
  return bundleDir.endsWith(".app") ? bundleDir : null;
}

/**
 * Parses `codesign -dvv` (stderr) and `codesign -d -r -` (stdout) outputs into a normalized
 * code-signature summary used to detect signing drift across macOS updates.
 */
export function parseCodesignInfo(detailsOutput: string, requirementOutput: string): RawAppCodeSignature {
  let identifier: string | null = null;
  let authority: string | null = null;
  let teamId: string | null = null;
  let isAdhoc = false;
  let isNotSigned = false;

  for (const line of `${detailsOutput}\n${requirementOutput}`.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/code object is not signed at all/i.test(trimmed)) {
      isNotSigned = true;
      continue;
    }
    if (!identifier && trimmed.startsWith("Identifier=")) {
      const val = trimmed.slice("Identifier=".length).trim();
      if (val) identifier = val;
      continue;
    }
    if (!authority && trimmed.startsWith("Authority=")) {
      const val = trimmed.slice("Authority=".length).trim();
      if (val) authority = val;
      continue;
    }
    if (!teamId && trimmed.startsWith("TeamIdentifier=")) {
      const val = trimmed.slice("TeamIdentifier=".length).trim();
      if (val && val !== "not set") teamId = val;
      continue;
    }
    if (trimmed === "Signature=adhoc") {
      isAdhoc = true;
    }
  }

  let designatedRequirement: string | null = null;
  for (const line of `${requirementOutput}\n${detailsOutput}`.split(/\r?\n/u)) {
    const match = /^\s*(?:#\s*)?designated\s*=>\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      designatedRequirement = match[1].trim().replace(/\s+/g, " ");
      break;
    }
  }

  if (designatedRequirement?.startsWith("cdhash ")) {
    isAdhoc = true;
  }

  let kind: AppCodeSignatureKind = "unknown";
  if (isNotSigned) {
    kind = "unsigned";
  } else if (identifier === "com.github.Electron") {
    kind = "dev_runtime";
  } else if (isAdhoc) {
    kind = "ad_hoc";
  } else if (
    authority?.startsWith("Developer ID Application:") ||
    (designatedRequirement?.includes("anchor apple generic") && Boolean(teamId))
  ) {
    kind = "developer_id";
  } else if (authority) {
    kind = "local_cert";
  }

  const requirementHash = designatedRequirement
    ? createHash("sha256").update(designatedRequirement).digest("hex").slice(0, 16)
    : null;

  return {
    kind,
    identifier,
    authority,
    teamId,
    requirementHash,
  };
}

export async function inspectAppCodeSignature(
  execPath: string | undefined,
  options: { isPackaged?: boolean; platform?: NodeJS.Platform } = {},
): Promise<RawAppCodeSignature | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;
  if (options.isPackaged === false) {
    return { kind: "dev_runtime", identifier: null, authority: null, teamId: null, requirementHash: null };
  }
  if (!execPath) return null;
  const bundlePath = resolveMacAppBundleFromExecutable(execPath);
  if (!bundlePath) {
    return { kind: "dev_runtime", identifier: null, authority: null, teamId: null, requirementHash: null };
  }

  const runCodesign = (args: readonly string[]): Promise<{ stdout: string; stderr: string; ok: boolean }> =>
    new Promise((resolve) => {
      nodeExecFile(
        "/usr/bin/codesign",
        [...args],
        { timeout: CODESIGN_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
        (err, stdout, stderr) => {
          resolve({
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            ok: !err,
          });
        },
      );
    });

  const [details, req] = await Promise.all([
    runCodesign(["-dvv", bundlePath]),
    runCodesign(["-d", "-r", "-", bundlePath]),
  ]);
  const combinedDetails = `${details.stdout}\n${details.stderr}`;
  const combinedReq = `${req.stdout}\n${req.stderr}`;
  if (!combinedDetails.trim() && !combinedReq.trim()) return null;
  return parseCodesignInfo(combinedDetails, combinedReq);
}

/**
 * Spawns `ramulus-computer --cua-internal-permission-probe` as a short-lived child process
 * (inheriting Ramulus.app's TCC responsibility chain) to read live macOS Accessibility and
 * Screen Recording state without poisoning Electron's per-process TCC cache.
 * Concurrent calls share a single in-flight probe.
 */
export function createComputerBinaryTccProbe(
  getBinaryPath: () => string | null,
  options: {
    timeoutMs?: number;
    execFile?: typeof nodeExecFile;
  } = {},
): () => Promise<LiveTccProbeResult | null> {
  const timeoutMs = options.timeoutMs ?? LIVE_PROBE_TIMEOUT_MS;
  const exec = options.execFile ?? nodeExecFile;
  let inflight: Promise<LiveTccProbeResult | null> | null = null;

  return () => {
    const binaryPath = getBinaryPath();
    if (!binaryPath) return Promise.resolve(null);
    if (inflight) return inflight;
    inflight = new Promise<LiveTccProbeResult | null>((resolve) => {
      try {
        exec(
          binaryPath,
          ["--cua-internal-permission-probe"],
          { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
          (err, stdout) => {
            if (err || typeof stdout !== "string") {
              resolve(null);
              return;
            }
            try {
              const parsed = JSON.parse(stdout.trim()) as Record<string, unknown> | null;
              if (
                parsed &&
                typeof parsed === "object" &&
                typeof parsed.accessibility === "boolean" &&
                typeof parsed.screen_recording === "boolean"
              ) {
                resolve({
                  accessibility: parsed.accessibility,
                  screenRecording: parsed.screen_recording,
                });
                return;
              }
            } catch {
              // Ignore malformed probe output.
            }
            resolve(null);
          },
        );
      } catch {
        resolve(null);
      }
    }).finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

/**
 * Spawns a short-lived `ELECTRON_RUN_AS_NODE=1` helper child process from the app's own
 * executable to check live macOS Full Disk Access without relying solely on the parent
 * Electron process's launch-time TCC state. Single-flight deduplicated.
 */
export function createSubprocessFullDiskAccessProbe(
  options: { execPath?: string; homeDir?: string; timeoutMs?: number; execFile?: typeof nodeExecFile } = {},
): () => Promise<SystemPermissionStatus | null> {
  const execPath = options.execPath ?? process.execPath;
  const homeDir = options.homeDir ?? homedir();
  const timeoutMs = options.timeoutMs ?? LIVE_PROBE_TIMEOUT_MS;
  const exec = options.execFile ?? nodeExecFile;
  let inflight: Promise<SystemPermissionStatus | null> | null = null;

  return () => {
    if (!execPath) return Promise.resolve(null);
    if (inflight) return inflight;
    inflight = new Promise<SystemPermissionStatus | null>((resolve) => {
      try {
        exec(
          execPath,
          ["-e", FDA_SUBPROCESS_SCRIPT],
          {
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 16 * 1024,
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: "1",
              RAMULUS_FDA_PROBE_HOME: homeDir,
            },
          },
          (err, stdout) => {
            if (err || typeof stdout !== "string") {
              resolve(null);
              return;
            }
            const out = stdout.trim();
            if (out === "granted" || out === "not_determined" || out === "check_manually") {
              resolve(out);
              return;
            }
            resolve(null);
          },
        );
      } catch {
        resolve(null);
      }
    }).finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

/**
 * Non-prompting, read-only macOS Full Disk Access probe.
 * Attempts to open/list canonical FDA-protected user TCC paths without reading contents.
 */
function defaultProbeFullDiskAccess(homeDir = homedir()): SystemPermissionStatus {
  const candidates = [
    join(homeDir, "Library", "Application Support", "com.apple.TCC", "TCC.db"),
    join(homeDir, "Library", "Safari", "Bookmarks.plist"),
    join(homeDir, "Library", "Mail"),
    join(homeDir, "Library", "Messages"),
    "/Library/Application Support/com.apple.TCC/TCC.db",
  ];
  let sawDenied = false;
  for (const path of candidates) {
    try {
      const info = statSync(path);
      if (info.isDirectory()) {
        readdirSync(path);
        return "granted";
      }
      const fd = openSync(path, fsConstants.O_RDONLY);
      try {
        // Opening the file descriptor succeeds only when Full Disk Access is granted.
      } finally {
        closeSync(fd);
      }
      return "granted";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES") {
        sawDenied = true;
      }
    }
  }
  return sawDenied ? "not_determined" : "check_manually";
}

function defaultResetTccService(service: string, bundleId: string): Promise<{ ok: boolean; message?: string | null }> {
  return new Promise((resolve) => {
    nodeExecFile(
      "/usr/bin/tccutil",
      ["reset", service, bundleId],
      { timeout: TCCUTIL_TIMEOUT_MS, windowsHide: true },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, message: null });
          return;
        }
        const detail = typeof stderr === "string" && stderr.trim() ? stderr.trim().slice(0, 200) : err.message;
        resolve({ ok: false, message: detail || "tccutil_failed" });
      },
    );
  });
}

function defaultTriggerAutomationPrompt(): Promise<{ ok: boolean; message?: string | null }> {
  return new Promise((resolve) => {
    nodeExecFile(
      "/usr/bin/osascript",
      ["-e", 'tell application "System Events" to return name of first process'],
      { timeout: AUTOMATION_TIMEOUT_MS, windowsHide: true },
      (err) => {
        if (!err) {
          resolve({ ok: true, message: "system_events_ok" });
          return;
        }
        const raw = `${err.message ?? ""} ${(err as { stderr?: string }).stderr ?? ""}`;
        if (raw.includes("-1743") || /not authorized/i.test(raw)) {
          resolve({ ok: false, message: "system_events_denied" });
          return;
        }
        resolve({ ok: false, message: err.code ? String(err.code) : "automation_failed" });
      },
    );
  });
}

function collectLocalIpv4Addresses(): Set<string> {
  const ips = new Set<string>(["127.0.0.1", "0.0.0.0"]);
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const addr of entries) {
        if (addr.family === "IPv4" && addr.address) {
          ips.add(addr.address);
        }
      }
    }
  } catch {
    // Ignore interface enumeration failures.
  }
  return ips;
}

/**
 * Sends a single mDNS multicast query solely to trigger macOS's native Local Network prompt.
 * Does NOT claim LAN reachability.
 */
function defaultTriggerLocalNetworkPrompt(service: DesktopRuntimeIdentity["bonjourService"]): Promise<{
  ok: boolean;
  latencyMs: number | null;
  message?: string | null;
}> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs: number | null; message?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
      resolve(res);
    };
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: null, message: "timeout" });
    }, LOCAL_NET_TIMEOUT_MS);
    timer.unref?.();

    socket.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? err.message;
      finish({
        ok: false,
        latencyMs: null,
        message: isLocalNetworkBlockedCode(err.code) ? "local_network_blocked" : code,
      });
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(1);
      } catch {
        // Ignore multicast TTL failures on restricted stacks.
      }
      socket.send(localNetworkPromptPacket(service), MDNS_PORT, MDNS_ADDR, (err) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          finish({
            ok: false,
            latencyMs: null,
            message: isLocalNetworkBlockedCode(code) ? "local_network_blocked" : (code ?? err.message),
          });
        } else {
          finish({ ok: true, latencyMs: Math.max(1, Date.now() - start), message: null });
        }
      });
    });
  });
}

/**
 * Verifies real Local Network mDNS transit by sending a unicast-response (`QU`) DNS-SD
 * service discovery query and waiting for an actual DNS response packet from a peer LAN IP
 * (excluding this machine's own addresses). Prevents false positives where local `sendto()`
 * succeeds while macOS drops packets or the consent dialog is still unanswered.
 */
function defaultProbeMdns(): Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const ownIps = collectLocalIpv4Addresses();
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs: number | null; message?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
      resolve(res);
    };
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: null, message: "mdns_no_reply" });
    }, MDNS_REPLY_TIMEOUT_MS);
    timer.unref?.();

    socket.on("message", (msg, rinfo) => {
      // Valid DNS response packet (QR bit set) coming from another private LAN host.
      if (
        msg.length >= 12 &&
        ((msg[2] ?? 0) & 0x80) !== 0 &&
        rinfo.address &&
        !ownIps.has(rinfo.address) &&
        isPrivateLanIpv4(rinfo.address)
      ) {
        finish({ ok: true, latencyMs: Math.max(1, Date.now() - start), message: null });
      }
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? err.message;
      finish({
        ok: false,
        latencyMs: null,
        message: isLocalNetworkBlockedCode(err.code) ? "local_network_blocked" : code,
      });
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(1);
      } catch {
        // Ignore multicast TTL failures on restricted stacks.
      }
      socket.send(MDNS_DISCOVERY_QU_PACKET, MDNS_PORT, MDNS_ADDR, (err) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          finish({
            ok: false,
            latencyMs: null,
            message: isLocalNetworkBlockedCode(code) ? "local_network_blocked" : (code ?? err.message),
          });
        }
        // Packet dispatched; wait up to MDNS_REPLY_TIMEOUT_MS for a genuine remote peer response.
      });
    });
  });
}

function defaultProbeLanTcp(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const sock = netCreateConnection({ host, port });
    const finish = (res: { ok: boolean; latencyMs: number | null; message?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
      resolve(res);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: null, message: "ETIMEDOUT" });
    }, timeoutMs);
    timer.unref?.();

    sock.once("connect", () => {
      finish({ ok: true, latencyMs: Math.max(1, Date.now() - start), message: null });
    });
    sock.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code;
      finish({
        ok: false,
        latencyMs: null,
        message: isLocalNetworkBlockedCode(code) ? "local_network_blocked" : (code ?? err.message),
      });
    });
  });
}

function isSignatureKind(value: unknown): value is AppCodeSignatureKind {
  return (
    value === "developer_id" ||
    value === "local_cert" ||
    value === "ad_hoc" ||
    value === "unsigned" ||
    value === "dev_runtime" ||
    value === "unknown"
  );
}

function readPersistedState(desktopData: string): PersistedSystemPermissionsState {
  try {
    const raw = readFileSync(join(desktopData, STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: PersistedSystemPermissionsState = {};

    const t = parsed.lastLocalNetworkTest as Record<string, unknown> | null | undefined;
    if (
      t &&
      typeof t === "object" &&
      !Array.isArray(t) &&
      typeof t.ok === "boolean" &&
      typeof t.target === "string" &&
      typeof t.checkedAt === "number" &&
      Number.isFinite(t.checkedAt)
    ) {
      out.lastLocalNetworkTest = {
        ok: t.ok,
        target: t.target.slice(0, 200),
        latencyMs: typeof t.latencyMs === "number" && Number.isFinite(t.latencyMs) ? Math.max(0, t.latencyMs) : null,
        checkedAt: Math.trunc(t.checkedAt),
        message: typeof t.message === "string" ? t.message.slice(0, 200) : null,
      };
      if (typeof parsed.lastLocalNetworkRequirementHash === "string") {
        out.lastLocalNetworkRequirementHash = parsed.lastLocalNetworkRequirementHash.slice(0, 64);
      }
      if (typeof parsed.lastLocalNetworkAppVersion === "string") {
        out.lastLocalNetworkAppVersion = parsed.lastLocalNetworkAppVersion.slice(0, 64);
      }
    }

    const sig = parsed.lastSignature as Record<string, unknown> | null | undefined;
    if (sig && typeof sig === "object" && !Array.isArray(sig) && isSignatureKind(sig.kind)) {
      out.lastSignature = {
        kind: sig.kind,
        identifier: typeof sig.identifier === "string" ? sig.identifier.slice(0, 160) : null,
        authority: typeof sig.authority === "string" ? sig.authority.slice(0, 200) : null,
        teamId: typeof sig.teamId === "string" ? sig.teamId.slice(0, 32) : null,
        requirementHash: typeof sig.requirementHash === "string" ? sig.requirementHash.slice(0, 64) : null,
        appVersion: typeof sig.appVersion === "string" ? sig.appVersion.slice(0, 64) : null,
        observedAt:
          typeof sig.observedAt === "number" && Number.isFinite(sig.observedAt) ? Math.trunc(sig.observedAt) : 0,
      };
    }

    if (Array.isArray(parsed.lastGrantedPermissions)) {
      const valid = parsed.lastGrantedPermissions.filter(
        (id): id is SystemPermissionId => isSystemPermissionId(id) && VERIFIABLE_PERMISSION_IDS.has(id),
      );
      if (valid.length > 0) {
        out.lastGrantedPermissions = [...new Set(valid)];
      }
    }

    return out;
  } catch {
    // Missing or unreadable persisted state — start clean.
  }
  return {};
}

async function writePersistedState(desktopData: string, state: PersistedSystemPermissionsState): Promise<void> {
  const filePath = join(desktopData, STATE_FILE);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, { mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch {
    try {
      await writeFile(filePath, payload, { mode: 0o600 });
    } catch {
      // Best-effort persistence only.
    }
  }
}

function normalizePlatform(platform: NodeJS.Platform): SystemPermissionsSnapshot["platform"] {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "unknown";
}

function sameIdList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function createSystemPermissionsController(deps: SystemPermissionsDeps): DesktopSystemPermissionsController {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const now = deps.now ?? Date.now;
  const probeFda = deps.probeFullDiskAccess ?? (() => defaultProbeFullDiskAccess(homeDir));
  const triggerAutomation = deps.triggerAutomationPrompt ?? defaultTriggerAutomationPrompt;
  const probeMdns = deps.probeMdns ?? defaultProbeMdns;
  const triggerLanPrompt =
    deps.triggerLocalNetworkPrompt ??
    deps.probeMdns ??
    (() => defaultTriggerLocalNetworkPrompt(deps.identity.bonjourService));
  const probeLanTcp = deps.probeLanTcp ?? defaultProbeLanTcp;
  const resetTcc = deps.resetTccService ?? defaultResetTccService;
  const currentAppVersion = deps.appVersion?.trim() || null;

  const resolveBundle =
    deps.resolveAppBundle ??
    (() => (platform === "darwin" ? resolveMacAppBundlePath(deps.execPath ?? process.execPath) : null));

  let cachedBundle: ResolvedMacAppBundle | null | undefined;
  function getAppBundle(): ResolvedMacAppBundle | null {
    if (platform !== "darwin") return null;
    if (cachedBundle === undefined) {
      cachedBundle = resolveBundle();
    }
    return cachedBundle;
  }

  function getDragTarget(): SystemPermissionDragTarget | null {
    const bundle = getAppBundle();
    if (!bundle) return null;
    return {
      bundleName: bundle.bundleName,
      isPackaged: Boolean(deps.isPackaged),
      hasNativeGuide: Boolean(deps.hasNativeGuide?.()),
      supportedPermissions: [...MACOS_DRAG_SUPPORTED_PERMISSIONS],
    };
  }

  let persisted: PersistedSystemPermissionsState | null = null;
  function getPersistedState(): PersistedSystemPermissionsState {
    if (persisted === null) {
      persisted = readPersistedState(deps.desktopData);
    }
    return persisted;
  }

  // Remember a dispatched request for this session only. It does not establish LAN access.
  let localNetworkPromptSent = false;
  let automationLastResult: "system_events_ok" | "system_events_denied" | null = null;
  let initialFdaStatus: SystemPermissionStatus | null = null;
  let signaturePromise: Promise<RawAppCodeSignature | null> | null = null;

  // Session-scoped drift memory so post-update / post-resign diagnostics remain visible
  // throughout the session until lost permissions are actually restored.
  let driftInitialized = false;
  let sessionChangedSinceLastLaunch = false;
  let sessionPreviousKind: AppCodeSignatureKind | null = null;
  let sessionPreviousAuthority: string | null = null;
  let sessionAppVersionChanged = false;
  let sessionPreviousAppVersion: string | null = null;
  let sessionPriorGranted: SystemPermissionId[] = [];

  function getCodeSignature(): Promise<RawAppCodeSignature | null> {
    if (platform !== "darwin") return Promise.resolve(null);
    if (!signaturePromise) {
      signaturePromise = (
        deps.inspectCodeSignature
          ? deps.inspectCodeSignature()
          : deps.isPackaged !== undefined || deps.execPath !== undefined
            ? inspectAppCodeSignature(deps.execPath, {
                platform,
                ...(deps.isPackaged !== undefined ? { isPackaged: deps.isPackaged } : {}),
              })
            : Promise.resolve(null)
      ).catch(() => null);
    }
    return signaturePromise;
  }

  function resolveOwnBundleId(sig: RawAppCodeSignature | null): string | null {
    if (!deps.isPackaged || sig?.kind === "dev_runtime") return null;
    const { appId } = deps.identity;
    if (sig?.identifier && sig.identifier !== appId) return null;
    return isValidBundleId(appId) ? appId : null;
  }

  async function readLiveTccSafe(): Promise<LiveTccProbeResult | null> {
    if (!deps.probeLiveTcc) return null;
    try {
      return await deps.probeLiveTcc();
    } catch {
      return null;
    }
  }

  async function readLiveFdaSafe(): Promise<SystemPermissionStatus | null> {
    if (!deps.probeLiveFullDiskAccess) return null;
    try {
      return await deps.probeLiveFullDiskAccess();
    } catch {
      return null;
    }
  }

  async function inspectDarwin(): Promise<{
    permissions: SystemPermissionEntry[];
    signature: SystemPermissionsCodeSignature | null;
    liveTccProbed: boolean;
  }> {
    const [liveTcc, liveFda, rawSig] = await Promise.all([readLiveTccSafe(), readLiveFdaSafe(), getCodeSignature()]);

    const ownBundleId = resolveOwnBundleId(rawSig);
    const canResetTcc = Boolean(ownBundleId);

    const micStatus = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("microphone"));
    const camStatus = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("camera"));

    // Screen Recording: prefer fresh out-of-process probe so we NEVER poison Electron's
    // per-process negative `CGPreflightScreenCaptureAccess()` cache while ungranted, and
    // immediately surface freshly granted permissions as "granted + restart_required".
    let screenStatus: SystemPermissionStatus;
    let screenRestartRecommended = false;
    let screenDetail: string | null = null;
    if (liveTcc !== null) {
      if (liveTcc.screenRecording) {
        const inProcessGranted =
          typeof deps.systemPreferences?.getMediaAccessStatus === "function"
            ? mapMediaStatus(deps.systemPreferences.getMediaAccessStatus("screen")) === "granted"
            : true;
        screenStatus = "granted";
        screenRestartRecommended = !inProcessGranted;
        screenDetail = !inProcessGranted ? "restart_required" : null;
      } else {
        screenStatus = "not_determined";
      }
    } else {
      screenStatus = mapScreenFallbackStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen"));
      screenRestartRecommended = screenStatus !== "granted";
    }

    // Accessibility: same non-poisoning live probe pattern.
    let axStatus: SystemPermissionStatus;
    let axRestartRecommended = false;
    let axDetail: string | null = null;
    if (liveTcc !== null) {
      if (liveTcc.accessibility) {
        let inProcessAx = true;
        if (typeof deps.systemPreferences?.isTrustedAccessibilityClient === "function") {
          try {
            inProcessAx = Boolean(deps.systemPreferences.isTrustedAccessibilityClient(false));
          } catch {
            inProcessAx = false;
          }
        }
        axStatus = "granted";
        axRestartRecommended = !inProcessAx;
        axDetail = !inProcessAx ? "restart_required" : null;
      } else {
        axStatus = "not_determined";
      }
    } else {
      let axGranted = false;
      try {
        axGranted = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(false));
      } catch {
        axGranted = false;
      }
      axStatus = axGranted ? "granted" : "not_determined";
    }

    // Full Disk Access: combine in-process probe with optional short-lived subprocess probe
    // so newly granted or revoked FDA toggles reflect immediately instead of staying stale.
    const inProcessFda = probeFda();
    if (initialFdaStatus === null) {
      initialFdaStatus = inProcessFda;
    }
    let fdaStatus: SystemPermissionStatus;
    let fdaRestartRecommended = false;
    let fdaDetail: string | null = null;
    if (inProcessFda === "granted") {
      if (liveFda === "not_determined") {
        // Fresh subprocess detected FDA was revoked while Electron was running.
        fdaStatus = "not_determined";
      } else {
        fdaStatus = "granted";
        fdaRestartRecommended = initialFdaStatus !== "granted";
        fdaDetail = fdaRestartRecommended ? "restart_required" : "app_granted";
      }
    } else if (liveFda === "granted") {
      // Fresh subprocess confirms FDA is now enabled in macOS, but Electron must relaunch.
      fdaStatus = "granted";
      fdaRestartRecommended = true;
      fdaDetail = "restart_required";
    } else {
      fdaStatus = inProcessFda;
      fdaRestartRecommended = false;
    }

    const automationStatus: SystemPermissionStatus =
      automationLastResult === "system_events_ok"
        ? "granted"
        : automationLastResult === "system_events_denied"
          ? "denied"
          : "check_manually";

    const notifSupported = deps.notification?.isSupported?.() ?? false;

    const permissions: SystemPermissionEntry[] = [
      {
        id: "microphone",
        status: micStatus,
        canRequest: micStatus === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function",
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
      },
      {
        id: "camera",
        status: camStatus,
        canRequest: camStatus === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function",
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
      },
      {
        id: "screen_recording",
        status: screenStatus,
        canRequest: screenStatus !== "granted" && screenStatus !== "restricted",
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
        restartRecommended: screenRestartRecommended,
        detail: screenDetail,
      },
      {
        id: "accessibility",
        status: axStatus,
        canRequest: axStatus !== "granted",
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
        restartRecommended: axRestartRecommended,
        detail: axDetail,
      },
      {
        id: "full_disk_access",
        status: fdaStatus,
        canRequest: false,
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
        restartRecommended: fdaRestartRecommended,
        detail: fdaDetail,
      },
      {
        id: "automation",
        status: automationStatus,
        canRequest: true,
        canOpenSettings: true,
        ...(canResetTcc ? { canReset: true } : {}),
        detail: automationLastResult,
      },
      {
        id: "local_network",
        status: "managed_by_os",
        ...(localNetworkPromptSent ? { detail: "probe_sent" } : {}),
        canRequest: true,
        canOpenSettings: true,
      },
      {
        id: "notifications",
        status: notifSupported ? "managed_by_os" : "unsupported",
        canRequest: notifSupported,
        canOpenSettings: true,
      },
    ];

    const state = getPersistedState();
    let stateDirty = false;

    if (rawSig && !driftInitialized) {
      driftInitialized = true;
      const prevSig = state.lastSignature ?? null;
      const validPrev = prevSig && prevSig.kind !== "dev_runtime";
      const validCurr = rawSig.kind !== "dev_runtime";

      if (validPrev && validCurr) {
        if (prevSig.requirementHash && rawSig.requirementHash && prevSig.requirementHash !== rawSig.requirementHash) {
          sessionChangedSinceLastLaunch = true;
          sessionPreviousKind = prevSig.kind;
          sessionPreviousAuthority = prevSig.authority;
        }
        if (
          prevSig.appVersion &&
          currentAppVersion &&
          prevSig.appVersion !== "0.0.0" &&
          currentAppVersion !== "0.0.0" &&
          prevSig.appVersion !== currentAppVersion
        ) {
          sessionAppVersionChanged = true;
          sessionPreviousAppVersion = prevSig.appVersion;
        }
        if (sessionChangedSinceLastLaunch || sessionAppVersionChanged) {
          sessionPriorGranted = [...(state.lastGrantedPermissions ?? [])];
          // Drop stale pre-update Local Network success record so it cannot masquerade
          // as a verified post-update connection.
          if (
            state.lastLocalNetworkTest &&
            ((state.lastLocalNetworkRequirementHash &&
              rawSig.requirementHash &&
              state.lastLocalNetworkRequirementHash !== rawSig.requirementHash) ||
              (state.lastLocalNetworkAppVersion &&
                currentAppVersion &&
                state.lastLocalNetworkAppVersion !== currentAppVersion))
          ) {
            state.lastLocalNetworkTest = null;
            state.lastLocalNetworkRequirementHash = null;
            state.lastLocalNetworkAppVersion = null;
            stateDirty = true;
          }
        }
      }

      if (validCurr) {
        const nextSigRecord: PersistedSignatureRecord = {
          kind: rawSig.kind,
          identifier: rawSig.identifier,
          authority: rawSig.authority,
          teamId: rawSig.teamId,
          requirementHash: rawSig.requirementHash,
          appVersion: currentAppVersion,
          observedAt: Math.trunc(now()),
        };
        const sigChangedToSave =
          !prevSig ||
          prevSig.kind !== nextSigRecord.kind ||
          prevSig.identifier !== nextSigRecord.identifier ||
          prevSig.authority !== nextSigRecord.authority ||
          prevSig.teamId !== nextSigRecord.teamId ||
          prevSig.requirementHash !== nextSigRecord.requirementHash ||
          prevSig.appVersion !== nextSigRecord.appVersion;
        if (sigChangedToSave) {
          state.lastSignature = nextSigRecord;
          stateDirty = true;
        }
      }
    }

    const grantedVerifiable = permissions
      .filter((entry) => VERIFIABLE_PERMISSION_IDS.has(entry.id) && entry.status === "granted")
      .map((entry) => entry.id);

    const lostAfterUpdate = sessionPriorGranted.filter((id) => !grantedVerifiable.includes(id));

    if (rawSig && rawSig.kind !== "dev_runtime") {
      // Preserve previously-granted IDs while post-update recovery is still incomplete so
      // restarting mid-recovery still remembers which grants were lost.
      const nextStoredGranted =
        lostAfterUpdate.length > 0 ? [...new Set([...sessionPriorGranted, ...grantedVerifiable])] : grantedVerifiable;
      if (!sameIdList(state.lastGrantedPermissions, nextStoredGranted)) {
        state.lastGrantedPermissions = nextStoredGranted;
        stateDirty = true;
      }
    }

    if (stateDirty) {
      persisted = state;
      await writePersistedState(deps.desktopData, state);
    }

    const signature: SystemPermissionsCodeSignature | null = rawSig
      ? {
          kind: rawSig.kind,
          identifier: rawSig.identifier,
          authority: rawSig.authority,
          teamId: rawSig.teamId,
          requirementHash: rawSig.requirementHash,
          changedSinceLastLaunch: sessionChangedSinceLastLaunch,
          previousKind: sessionChangedSinceLastLaunch ? sessionPreviousKind : null,
          previousAuthority: sessionChangedSinceLastLaunch ? sessionPreviousAuthority : null,
          appVersionChanged: sessionAppVersionChanged,
          previousAppVersion: sessionAppVersionChanged ? sessionPreviousAppVersion : null,
          currentAppVersion,
          lostAfterUpdate,
        }
      : null;

    return { permissions, signature, liveTccProbed: liveTcc !== null };
  }

  function inspectNonDarwin(): SystemPermissionEntry[] {
    const isWin = platform === "win32";
    const notifSupported = deps.notification?.isSupported?.() ?? false;
    return [
      {
        id: "microphone",
        status: "managed_by_os",
        canRequest: false,
        canOpenSettings: isWin,
      },
      {
        id: "camera",
        status: "managed_by_os",
        canRequest: false,
        canOpenSettings: isWin,
      },
      {
        id: "notifications",
        status: notifSupported ? "managed_by_os" : "unsupported",
        canRequest: notifSupported,
        canOpenSettings: isWin,
      },
    ];
  }

  async function openSettings(id: SystemPermissionId): Promise<boolean> {
    if (!isSystemPermissionId(id)) {
      throw new Error("Invalid system privacy pane");
    }
    if (platform === "darwin") {
      await deps.shell.openExternal(MACOS_SYSTEM_PRIVACY_URLS[id]);
      return true;
    }
    if (platform === "win32") {
      const target = WINDOWS_SYSTEM_PRIVACY_URLS[id];
      if (!target) return false;
      await deps.shell.openExternal(target);
      return true;
    }
    return false;
  }

  async function inspect(): Promise<SystemPermissionsSnapshot> {
    if (platform === "darwin") {
      const { permissions, signature, liveTccProbed } = await inspectDarwin();
      return {
        platform: "darwin",
        checkedAt: Math.trunc(now()),
        inheritsPrivacyEnvelope: true,
        canRelaunch: Boolean(deps.canRelaunch),
        permissions,
        lastLocalNetworkTest: getPersistedState().lastLocalNetworkTest ?? null,
        liveTccProbed,
        dragTarget: getDragTarget(),
        ...(signature ? { signature } : {}),
      };
    }
    return {
      platform: normalizePlatform(platform),
      checkedAt: Math.trunc(now()),
      inheritsPrivacyEnvelope: false,
      canRelaunch: Boolean(deps.canRelaunch),
      permissions: inspectNonDarwin(),
      lastLocalNetworkTest: getPersistedState().lastLocalNetworkTest ?? null,
      dragTarget: getDragTarget(),
    };
  }

  async function request(id: SystemPermissionId): Promise<SystemPermissionActionResult> {
    if (!isSystemPermissionId(id)) {
      throw new Error("Invalid system privacy pane");
    }

    if (platform !== "darwin" && id !== "notifications") {
      const opened = await openSettings(id);
      return { id, action: "open_settings", triggered: opened, status: "managed_by_os", message: null };
    }

    switch (id) {
      case "notifications": {
        const supported = deps.notification?.isSupported?.() ?? false;
        if (!supported) {
          return { id, action: "request", triggered: false, status: "unsupported", message: null };
        }
        const locale = normalizeDesktopLocale(deps.getLocale?.());
        const title = deps.identity.appName;
        const body = DESKTOP_MISC_COPY[locale].testNotificationBody;
        const shown = Boolean(deps.notification?.showTest(title, body));
        return { id, action: "request", triggered: shown, status: "managed_by_os", message: null };
      }

      case "microphone":
      case "camera": {
        const current = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.(id));
        if (current === "granted") {
          return { id, action: "request", triggered: true, status: "granted", message: null };
        }
        if (current === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function") {
          try {
            const granted = await deps.systemPreferences.askForMediaAccess(id);
            const after = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.(id));
            return {
              id,
              action: "request",
              triggered: true,
              status: granted ? "granted" : after === "not_determined" ? "denied" : after,
              message: null,
            };
          } catch {
            // Fall through to opening System Settings below.
          }
        }
        await openSettings(id);
        return { id, action: "open_settings", triggered: true, status: current, message: null };
      }

      case "screen_recording": {
        const liveBefore = await readLiveTccSafe();
        const alreadyGranted =
          liveBefore !== null
            ? liveBefore.screenRecording
            : mapScreenFallbackStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen")) === "granted";
        if (alreadyGranted) {
          return { id, action: "request", triggered: true, status: "granted", message: null };
        }
        try {
          await Promise.resolve(
            deps.desktopCapturer?.getSources?.({
              types: ["screen"],
              thumbnailSize: { width: 1, height: 1 },
            }),
          ).catch(() => {});
        } catch {
          // Ignore registration probe failures and still open System Settings.
        }
        const liveAfter = await readLiveTccSafe();
        const afterStatus: SystemPermissionStatus =
          liveAfter !== null
            ? liveAfter.screenRecording
              ? "granted"
              : "not_determined"
            : mapScreenFallbackStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen"));
        if (afterStatus !== "granted") {
          await openSettings("screen_recording");
          return { id, action: "open_settings", triggered: true, status: afterStatus, message: null };
        }
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }

      case "accessibility": {
        const liveBefore = await readLiveTccSafe();
        let trusted = false;
        if (liveBefore !== null) {
          trusted = liveBefore.accessibility;
        } else {
          try {
            trusted = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(false));
          } catch {
            trusted = false;
          }
        }
        if (!trusted) {
          try {
            const promptResult = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(true));
            const liveAfter = await readLiveTccSafe();
            trusted = liveAfter !== null ? liveAfter.accessibility : promptResult;
          } catch {
            trusted = false;
          }
        }
        if (!trusted) {
          await openSettings("accessibility");
          return { id, action: "open_settings", triggered: true, status: "not_determined", message: null };
        }
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }

      case "full_disk_access": {
        const [liveFda] = await Promise.all([readLiveFdaSafe()]);
        const inProcessFda = probeFda();
        const current: SystemPermissionStatus =
          liveFda === "granted" || inProcessFda === "granted" ? "granted" : inProcessFda;
        await openSettings("full_disk_access");
        return { id, action: "open_settings", triggered: true, status: current, message: null };
      }

      case "automation": {
        const res = await triggerAutomation();
        automationLastResult = res.ok
          ? "system_events_ok"
          : res.message === "system_events_denied"
            ? "system_events_denied"
            : null;
        return {
          id,
          action: "request",
          triggered: true,
          status:
            automationLastResult === "system_events_ok"
              ? "granted"
              : automationLastResult === "system_events_denied"
                ? "denied"
                : "check_manually",
          message: res.message ?? null,
        };
      }

      case "local_network": {
        const res = await triggerLanPrompt();
        localNetworkPromptSent = res.ok;
        return {
          id,
          action: "request",
          triggered: res.ok,
          status: "managed_by_os",
          message: res.message ?? null,
        };
      }
    }
  }

  async function resetPermission(id: SystemPermissionId): Promise<SystemPermissionResetResult> {
    if (!isSystemPermissionId(id)) {
      throw new Error("Invalid system permission id");
    }
    if (platform !== "darwin") {
      return { id, ok: false, message: "unsupported_platform" };
    }
    const service = RESETTABLE_TCC_SERVICES[id];
    if (!service) {
      return { id, ok: false, message: "not_resettable" };
    }
    const sig = await getCodeSignature();
    const bundleId = resolveOwnBundleId(sig);
    if (!bundleId) {
      return { id, ok: false, message: "dev_runtime_unsupported" };
    }
    const res = await resetTcc(service, bundleId);
    if (res.ok && id === "automation") {
      automationLastResult = null;
    }
    return { id, ok: res.ok, message: res.message ?? null };
  }

  async function testLocalNetwork(rawTarget?: string | null): Promise<LocalNetworkTestResult> {
    const parsed = parseLocalNetworkTarget(rawTarget);
    const checkedAt = Math.trunc(now());
    if (parsed.kind === "invalid") {
      return {
        ok: false,
        target: typeof rawTarget === "string" ? rawTarget.trim().slice(0, 200) : "",
        latencyMs: null,
        checkedAt,
        message: parsed.reason,
      };
    }

    const probe =
      parsed.kind === "mdns" ? await probeMdns() : await probeLanTcp(parsed.host, parsed.port, LOCAL_NET_TIMEOUT_MS);

    const result: LocalNetworkTestResult = {
      ok: probe.ok,
      target: parsed.kind === "mdns" ? "mDNS (224.0.0.251:5353)" : parsed.display,
      latencyMs: probe.latencyMs,
      checkedAt,
      message: probe.message ?? null,
    };

    if (result.ok) {
      const sig = await getCodeSignature();
      persisted = {
        ...getPersistedState(),
        lastLocalNetworkTest: result,
        lastLocalNetworkRequirementHash: sig?.requirementHash ?? null,
        lastLocalNetworkAppVersion: currentAppVersion,
      };
      await writePersistedState(deps.desktopData, persisted);
    }
    return result;
  }

  function getAppBundlePath(): string | null {
    return getAppBundle()?.path ?? null;
  }

  function revealAppBundle(): boolean {
    const bundlePath = getAppBundlePath();
    if (!bundlePath || typeof deps.shell.showItemInFolder !== "function") return false;
    deps.shell.showItemInFolder(bundlePath);
    return true;
  }

  return {
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    resetPermission,

    getAppBundlePath,
    revealAppBundle,
  };
}
