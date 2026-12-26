// Project-native Mobile Simulator & Emulator Acceptance Driver (`pnpm accept:mobile`).
// Escalate to this T3 driver ONLY when changes touch `apps/mobile` native bridges, Capacitor
// plugins, system bars/safe-area, soft keyboard, edge gestures, deep links, or native builds.
// Works directly over system Android SDK (`adb`, `emulator`) and Xcode (`xcrun simctl`, `xcodebuild`)
// with zero external orchestrator dependencies, and bridges straight to `pnpm accept:env` Hosts.
// Mobile acceptance boot and build are independent of the shared verification-slot coordinator.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

type MobilePlatform = "android" | "ios";

interface MobileDeviceEntry {
  platform: MobilePlatform;
  id: string;
  name: string;
  kind: "emulator" | "device" | "avd" | "simulator";
  state: "booted" | "shutdown" | "offline" | "available";
  runtime?: string;
}

interface AndroidUiNode {
  index: number;
  className: string;
  resourceId: string;
  text: string;
  contentDesc: string;
  clickable: boolean;
  focusable: boolean;
  enabled: boolean;
  focused: boolean;
  checked: boolean;
  bounds: { x: number; y: number; width: number; height: number; cx: number; cy: number };
}

interface AcceptEnvStateSlice {
  name: string;
  hostPort: number;
  hostUrl: string;
  webPort: number | null;
  innerCli: string;
  relay: { port: number; url: string } | null;
  peers: Array<{
    alias: string;
    hostPort: number;
    hostUrl: string;
    innerCli: string;
  }>;
}

const APP_ID = "dev.ramulus.mobile";
const ANDROID_DEBUG_APP_ID = "dev.ramulus.mobile.debug";
const ANDROID_MAIN_ACTIVITY_CLASS = "dev.ramulus.mobile.MainActivity";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mobileDir = resolve(repoRoot, "apps/mobile");
const defaultDebugApk = resolve(mobileDir, "android/app/build/outputs/apk/debug/app-debug.apk");
const defaultReleaseApk = resolve(mobileDir, "android/app/build/outputs/apk/release/app-release-unsigned.apk");
const androidBuildScript = resolve(mobileDir, "scripts/build-android.ts");
const iosProjectDir = resolve(mobileDir, "ios/App");

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "headless",
  "release",
  "skip-web-build",
  "clear-data",
  "interactive",
  "open",
  "relay",
]);

function usage(): string {
  return [
    "Usage: pnpm accept:mobile <subcommand> [options]",
    "",
    "Project-native iOS Simulator & Android Emulator driver for T3 `@ramulus/mobile` acceptance.",
    "Use ONLY when changes touch native Capacitor bridges, system bars, IME, gestures, or deep links.",
    "",
    "Subcommands:",
    "  doctor        Check installed Android SDK (adb/emulator/AVDs), Xcode simctl, and built artifacts",
    "  devices       List available/booted Android emulators/AVDs and iOS simulators",
    "  boot          Boot (or reuse) an Android AVD or iOS Simulator and wait until ready",
    "  build         Build `@ramulus/mobile` debug/release APK (Android) or unsigned Simulator .app (iOS)",
    "  install       Install built APK or Simulator .app onto the target simulator/emulator",
    "  launch        Launch `dev.ramulus.mobile` (optionally `--clear-data` or `--url <deep-link>`)",
    "  connect       Bridge a `pnpm accept:env` Host to the simulator (`adb reverse` + loopback `ramulus://invite#...`)",
    "  open-url      Open a `ramulus://...` deep link in the simulator/emulator",
    "  screenshot       Capture PNG screenshot to `--output <path>`",
    "  ui-tree          Dump Android UI hierarchy (`--interactive`) or iOS Simulator AX tree (via outer `ramulus computer`)",
    "  tap              Tap `<x> <y>` (Android pixel coords; iOS normalized 0..1, window px, or `--token <ax-token>` via `ramulus computer`)",
    "  swipe            Swipe `<x1> <y1> <x2> <y2> [--duration <ms>]` (Android native or iOS via `ramulus computer drag`)",
    "  type             Type text into the focused input (Android native or iOS via `ramulus computer type`)",
    "  key              Press hardware/system key (`back|home|enter|escape|tab|delete|menu|recents`)",
    "  webview-eval     Evaluate JS inside Android Debug WebView via CDP (`adb forward` + WebSocket)",
    "  webview-console  Capture Android Debug WebView console logs & exceptions via CDP (+ recent Capacitor logcat)",
    "  appearance       Switch OS theme (`light | dark`) for system-bar & edge-to-edge verification",
    "  font-scale       Set Android OS font scale (e.g. `1.3` or `1.0`) or iOS Dynamic Type content size",
    "  logs             Read recent `dev.ramulus.mobile` / Capacitor / WebView native logs",
    "  shutdown         Stop the target simulator/emulator and clear `adb reverse` tunnels",
    "",
    "Common options:",
    "  --platform <android|ios>   Target mobile platform",
    "  --device <id-or-name>      AVD name / adb serial (Android) or UDID / simulator name (iOS)",
    "  --app-id <id>              Override Android package / iOS bundle ID (auto-detects dev.ramulus.mobile.debug vs dev.ramulus.mobile)",
    "  --avd-home <dir>           Isolated Android AVD root (auto-creates a clean phone AVD if needed; never mutates ~/.android/avd)",
    "  --timeout <duration>       iOS launch budget for lookup and launch (default 2m, e.g. 90s, 4m)",
    "  --json                     Emit structured JSON output",
  ].join("\n");
}

function fail(message: string, json: boolean, code = 1): never {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  } else {
    console.error(`[accept:mobile] ${message}`);
  }
  process.exit(code);
}

interface ParsedFlags {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseArgs(argv: readonly string[]): ParsedFlags {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
        continue;
      }
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(key)) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
      continue;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const v = flags.get(key);
  return v === true || v === "true" || v === "1";
}

function parseDurationMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(raw.trim().toLowerCase());
  if (!match?.[1]) throw new Error(`Invalid timeout "${raw}" (expected e.g. 90s, 2m)`);
  const n = Number(match[1]);
  const unit = match[2] ?? "s";
  return Math.round(n * (unit === "ms" ? 1 : unit === "m" ? 60_000 : 1_000));
}

function requirePlatform(flags: Map<string, string | boolean>): MobilePlatform {
  const raw = strFlag(flags, "platform")?.trim().toLowerCase();
  if (raw === "android" || raw === "ios") return raw;
  throw new Error("Specify --platform android or --platform ios");
}

function optionalPlatform(flags: Map<string, string | boolean>): MobilePlatform | null {
  const raw = strFlag(flags, "platform")?.trim().toLowerCase();
  if (!raw) return null;
  if (raw === "android" || raw === "ios") return raw;
  throw new Error(`Invalid --platform "${raw}" (expected android | ios)`);
}

function whichBin(name: string): string | null {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(cmd, [name], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
  return first && existsSync(first) ? first : null;
}

function resolveAndroidSdkHome(): string | null {
  const candidates = [
    process.env.ANDROID_HOME?.trim(),
    process.env.ANDROID_SDK_ROOT?.trim(),
    join(homedir(), "Library", "Android", "sdk"),
    join(homedir(), "Android", "Sdk"),
  ].filter((c): c is string => Boolean(c));
  return candidates.find((dir) => existsSync(dir)) ?? null;
}

function resolveAdbBin(): string | null {
  const sdk = resolveAndroidSdkHome();
  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  if (sdk) {
    const p = join(sdk, "platform-tools", exe);
    if (existsSync(p)) return p;
  }
  return whichBin("adb");
}

function resolveEmulatorBin(): string | null {
  const sdk = resolveAndroidSdkHome();
  const exe = process.platform === "win32" ? "emulator.exe" : "emulator";
  if (sdk) {
    const p = join(sdk, "emulator", exe);
    if (existsSync(p)) return p;
  }
  return whichBin("emulator");
}

function resolveXcrunBin(): string | null {
  if (process.platform !== "darwin") return null;
  if (existsSync("/usr/bin/xcrun")) return "/usr/bin/xcrun";
  return whichBin("xcrun");
}

function runCmd(bin: string, args: readonly string[], options?: { timeoutMs?: number; cwd?: string }): string {
  return execFileSync(bin, args, {
    cwd: options?.cwd ?? repoRoot,
    encoding: "utf8",
    timeout: options?.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

interface AndroidAvdInfo {
  name: string;
  avdHome: string;
  avdDir: string | null;
  target: string | null;
  valid: boolean;
}

interface AndroidSystemImage {
  api: string;
  tag: string;
  abi: string;
  relPath: string;
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listAndroidSystemImages(sdkHome: string | null): AndroidSystemImage[] {
  if (!sdkHome) return [];
  const base = join(sdkHome, "system-images");
  if (!existsSync(base)) return [];
  const images: AndroidSystemImage[] = [];
  for (const apiEntry of readdirSync(base, { withFileTypes: true })) {
    if (!apiEntry.isDirectory()) continue;
    const apiDir = join(base, apiEntry.name);
    for (const tagEntry of readdirSync(apiDir, { withFileTypes: true })) {
      if (!tagEntry.isDirectory()) continue;
      const tagDir = join(apiDir, tagEntry.name);
      for (const abiEntry of readdirSync(tagDir, { withFileTypes: true })) {
        if (!abiEntry.isDirectory()) continue;
        const abiDir = join(tagDir, abiEntry.name);
        if (!existsSync(join(abiDir, "system.img"))) continue;
        images.push({
          api: apiEntry.name,
          tag: tagEntry.name,
          abi: abiEntry.name,
          relPath: `system-images/${apiEntry.name}/${tagEntry.name}/${abiEntry.name}/`,
        });
      }
    }
  }
  const preferredAbi = process.arch === "arm64" ? "arm64-v8a" : "x86_64";
  return images.sort((a, b) => {
    const abiDiff = Number(b.abi === preferredAbi) - Number(a.abi === preferredAbi);
    if (abiDiff !== 0) return abiDiff;
    return b.api.localeCompare(a.api, undefined, { numeric: true });
  });
}

function inspectAndroidAvds(avdHomes: readonly string[]): AndroidAvdInfo[] {
  const seen = new Set<string>();
  const out: AndroidAvdInfo[] = [];
  for (const avdHome of avdHomes) {
    if (!existsSync(avdHome)) continue;
    for (const entry of readdirSync(avdHome, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ini")) continue;
      const name = entry.name.slice(0, -4);
      if (seen.has(name)) continue;
      seen.add(name);
      const iniPath = join(avdHome, entry.name);
      let avdDir: string | null = null;
      let target: string | null = null;
      try {
        const raw = readFileSync(iniPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith("path=")) avdDir = line.slice(5).trim();
          else if (line.startsWith("target=")) target = line.slice(7).trim();
        }
      } catch {
        // Unreadable ini.
      }
      const valid = Boolean(avdDir && existsSync(join(avdDir, "config.ini")));
      out.push({ name, avdHome, avdDir, target, valid });
    }
  }
  return out;
}

function resolveAvdSearchHomes(explicitAvdHome?: string): string[] {
  const candidates = [
    explicitAvdHome?.trim() ? resolve(explicitAvdHome.trim()) : null,
    process.env.RAMULUS_ACCEPT_AVD_HOME?.trim() ? resolve(process.env.RAMULUS_ACCEPT_AVD_HOME.trim()) : null,
    process.env.ANDROID_AVD_HOME?.trim() ? resolve(process.env.ANDROID_AVD_HOME.trim()) : null,
    join(homedir(), ".android", "avd"),
  ].filter((d): d is string => Boolean(d));
  return [...new Set(candidates)];
}

function createEphemeralAndroidAvd(
  sdkHome: string,
  avdHome: string,
  avdName: string,
  headlessMac: boolean,
): AndroidAvdInfo {
  const images = listAndroidSystemImages(sdkHome);
  const preferredAbi = process.arch === "arm64" ? "arm64-v8a" : "x86_64";
  const image = images.find((img) => img.abi === preferredAbi) ?? images[0];
  if (!image) {
    throw new Error(
      `No usable Android system images found under ${join(sdkHome, "system-images")}. Install a ${preferredAbi} system image via Android SDK Manager.`,
    );
  }
  mkdirSync(avdHome, { recursive: true });
  const avdDir = join(avdHome, `${avdName}.avd`);
  mkdirSync(avdDir, { recursive: true });
  const iniPath = join(avdHome, `${avdName}.ini`);
  writeFileSync(
    iniPath,
    [`avd.ini.encoding=UTF-8`, `path=${avdDir}`, `path.rel=avd/${avdName}.avd`, `target=${image.api}`, ""].join("\n"),
    "utf8",
  );
  const cpuArch = image.abi.startsWith("arm64") ? "arm64" : image.abi === "x86_64" ? "x86_64" : "x86";
  const configLines = [
    `AvdId=${avdName}`,
    `avd.ini.displayname=${avdName}`,
    `abi.type=${image.abi}`,
    `hw.cpu.arch=${cpuArch}`,
    `hw.cpu.ncore=${headlessMac ? 2 : 4}`,
    `hw.ramSize=${headlessMac ? 2048 : 4096}`,
    `vm.heapSize=512`,
    `disk.dataPartition.size=4096M`,
    `hw.lcd.width=1080`,
    `hw.lcd.height=2400`,
    `hw.lcd.density=420`,
    `hw.gpu.enabled=yes`,
    `hw.gpu.mode=auto`,
    `hw.keyboard=yes`,
    `hw.mainKeys=no`,
    `hw.dPad=no`,
    `hw.trackBall=no`,
    `hw.accelerometer=yes`,
    `hw.audioInput=yes`,
    `hw.battery=yes`,
    `hw.sensors.orientation=yes`,
    `hw.sensors.proximity=yes`,
    `PlayStore.enabled=false`,
    `tag.id=${image.tag}`,
    `tag.display=${image.tag}`,
    `image.sysdir.1=${image.relPath}`,
    `fastboot.forceColdBoot=yes`,
    "",
  ];
  writeFileSync(join(avdDir, "config.ini"), configLines.join("\n"), "utf8");
  return { name: avdName, avdHome, avdDir, target: image.api, valid: true };
}

function listAndroidBootedDevices(adbBin: string | null): MobileDeviceEntry[] {
  if (!adbBin) return [];
  const res = spawnSync(adbBin, ["devices", "-l"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return [];
  const devices: MobileDeviceEntry[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/).slice(1)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    const id = parts[0];
    const rawState = parts[1];
    if (!id || !rawState) continue;
    const modelMatch = /\bmodel:(\S+)/.exec(line);
    const isEmu = id.startsWith("emulator-");
    let avdName = modelMatch?.[1] ?? id;
    if (isEmu && rawState === "device") {
      const avdRes = spawnSync(adbBin, ["-s", id, "emu", "avd", "name"], { encoding: "utf8", timeout: 3_000 });
      const firstLine = avdRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && l !== "OK");
      if (firstLine) avdName = firstLine;
    }
    devices.push({
      platform: "android",
      id,
      name: avdName,
      kind: isEmu ? "emulator" : "device",
      state: rawState === "device" ? "booted" : "offline",
    });
  }
  return devices;
}

interface SimctlListJson {
  devices?: Record<
    string,
    Array<{ udid: string; name: string; state: string; isAvailable?: boolean; availabilityError?: string }>
  >;
  runtimes?: Array<{ identifier: string; name: string; isAvailable?: boolean; platform?: string }>;
  devicetypes?: Array<{ identifier: string; name: string; productFamily?: string }>;
}

function readSimctlJson(xcrunBin: string, subArgs: readonly string[], timeoutMs?: number): SimctlListJson {
  const out = runCmd(xcrunBin, ["simctl", "list", ...subArgs, "--json"], { timeoutMs });
  return JSON.parse(out) as SimctlListJson;
}

function parseIosSimulators(data: SimctlListJson): MobileDeviceEntry[] {
  const out: MobileDeviceEntry[] = [];
  for (const [runtime, list] of Object.entries(data.devices ?? {})) {
    if (!runtime.toLowerCase().includes("ios")) continue;
    for (const dev of list) {
      if (dev.isAvailable === false) continue;
      out.push({
        platform: "ios",
        id: dev.udid,
        name: dev.name,
        kind: "simulator",
        state: dev.state.toLowerCase() === "booted" ? "booted" : "shutdown",
        runtime,
      });
    }
  }
  return out;
}

function listIosSimulators(
  xcrunBin: string | null,
  options?: { required?: boolean; timeoutMs?: number },
): MobileDeviceEntry[] {
  if (!xcrunBin) return [];
  const timeoutMs = options?.timeoutMs ?? (options?.required ? 60_000 : 20_000);
  try {
    const data = readSimctlJson(xcrunBin, ["devices", "available"], timeoutMs);
    return parseIosSimulators(data);
  } catch (error) {
    // An inventory failure must never look like an empty pool when choosing or creating a device.
    if (options?.required) throw error;
    return [];
  }
}

function resolveBootedAndroidSerial(adbBin: string, requested?: string): string {
  const booted = listAndroidBootedDevices(adbBin).filter((d) => d.state === "booted");
  if (booted.length === 0) {
    throw new Error("No booted Android emulator/device found. Run `pnpm accept:mobile boot --platform android` first.");
  }
  if (!requested) {
    const first = booted[0];
    if (!first) throw new Error("No booted Android emulator/device found");
    return first.id;
  }
  const match = booted.find((d) => d.id === requested || d.name === requested || d.name.includes(requested));
  if (!match) {
    throw new Error(
      `Booted Android device matching "${requested}" not found. Active: ${booted.map((d) => `${d.id} (${d.name})`).join(", ")}`,
    );
  }
  return match.id;
}

function resolveBootedIosUdid(xcrunBin: string, requested?: string, timeoutMs = 60_000): string {
  const sims = listIosSimulators(xcrunBin, { required: true, timeoutMs }).filter((d) => d.state === "booted");
  if (sims.length === 0) {
    throw new Error("No booted iOS Simulator found. Run `pnpm accept:mobile boot --platform ios` first.");
  }
  if (!requested) {
    const first = sims[0];
    if (!first) throw new Error("No booted iOS Simulator found");
    return first.id;
  }
  const match = sims.find(
    (d) => d.id === requested || d.name.toLowerCase() === requested.toLowerCase() || d.name.includes(requested),
  );
  if (!match) {
    throw new Error(
      `Booted iOS Simulator matching "${requested}" not found. Active: ${sims.map((d) => `${d.id} (${d.name})`).join(", ")}`,
    );
  }
  return match.id;
}

function pickDefaultValidAvd(avds: readonly AndroidAvdInfo[], requested?: string): AndroidAvdInfo | null {
  const valid = avds.filter((a) => a.valid);
  if (requested) {
    return valid.find((a) => a.name === requested) ?? valid.find((a) => a.name.includes(requested)) ?? null;
  }
  const ramulusPhone = valid.find((a) => /ramulus/i.test(a.name) && /phone/i.test(a.name));
  if (ramulusPhone) return ramulusPhone;
  const ramulusAny = valid.find((a) => /ramulus/i.test(a.name));
  if (ramulusAny) return ramulusAny;
  return valid[0] ?? null;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function parseAndroidUiDump(xml: string, interactiveOnly: boolean): AndroidUiNode[] {
  const nodes: AndroidUiNode[] = [];
  const nodeRe = /<node\s+([^>]+?)\/?>(?![\s\S]*?<\/?dummy>)/g;
  const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let index = 0;

  for (const match of xml.matchAll(nodeRe)) {
    const rawAttrs = match[1];
    if (!rawAttrs) continue;
    const attrs = new Map<string, string>();
    for (const am of rawAttrs.matchAll(attrRe)) {
      if (am[1] !== undefined && am[2] !== undefined) {
        attrs.set(am[1], decodeXmlEntities(am[2]));
      }
    }
    const boundsRaw = attrs.get("bounds") ?? "";
    const bm = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(boundsRaw);
    if (!bm?.[1] || !bm[2] || !bm[3] || !bm[4]) continue;
    const x1 = Number(bm[1]);
    const y1 = Number(bm[2]);
    const x2 = Number(bm[3]);
    const y2 = Number(bm[4]);
    const width = Math.max(0, x2 - x1);
    const height = Math.max(0, y2 - y1);
    if (width === 0 || height === 0) continue;

    const text = attrs.get("text") ?? "";
    const contentDesc = attrs.get("content-desc") ?? "";
    const resourceId = attrs.get("resource-id") ?? "";
    const clickable = attrs.get("clickable") === "true";
    const focusable = attrs.get("focusable") === "true";
    const enabled = attrs.get("enabled") !== "false";
    const focused = attrs.get("focused") === "true";
    const checked = attrs.get("checked") === "true";

    if (interactiveOnly && !clickable && !text && !contentDesc && !resourceId) continue;

    nodes.push({
      index: index++,
      className: attrs.get("class") ?? "",
      resourceId,
      text,
      contentDesc,
      clickable,
      focusable,
      enabled,
      focused,
      checked,
      bounds: {
        x: x1,
        y: y1,
        width,
        height,
        cx: Math.round(x1 + width / 2),
        cy: Math.round(y1 + height / 2),
      },
    });
  }
  return nodes;
}

function escapeAdbInputText(raw: string): string {
  // Android `input text` treats %s as space and requires escaping shell metacharacters.
  return raw.replace(/ /g, "%s").replace(/([\\"'`$&|;<>()!*?#[\]{}~])/g, "\\$1");
}

function resolveAndroidKeycode(name: string): string {
  const key = name.trim().toLowerCase();
  const map: Record<string, string> = {
    back: "KEYCODE_BACK",
    home: "KEYCODE_HOME",
    enter: "KEYCODE_ENTER",
    escape: "KEYCODE_ESCAPE",
    esc: "KEYCODE_ESCAPE",
    tab: "KEYCODE_TAB",
    delete: "KEYCODE_DEL",
    backspace: "KEYCODE_DEL",
    menu: "KEYCODE_MENU",
    recents: "KEYCODE_APP_SWITCH",
    power: "KEYCODE_POWER",
    up: "KEYCODE_DPAD_UP",
    down: "KEYCODE_DPAD_DOWN",
    left: "KEYCODE_DPAD_LEFT",
    right: "KEYCODE_DPAD_RIGHT",
  };
  const code = map[key];
  if (!code) {
    throw new Error(`Unknown key "${name}". Supported: ${Object.keys(map).join(", ")}`);
  }
  return code;
}

function readAcceptEnvState(acceptName: string, explicitRoot: string | undefined): AcceptEnvStateSlice {
  const baseRoot = resolve(
    explicitRoot?.trim() || process.env.RAMULUS_ACCEPT_ROOT?.trim() || join(tmpdir(), "ramulus-accept"),
  );
  const statePath = join(baseRoot, acceptName.trim().toLowerCase(), "accept-state.json");
  if (!existsSync(statePath)) {
    throw new Error(
      `Acceptance environment "${acceptName}" not found at ${statePath}. Start it first with \`pnpm accept:env up --name ${acceptName} --root ${baseRoot}\`.`,
    );
  }
  return JSON.parse(readFileSync(statePath, "utf8")) as AcceptEnvStateSlice;
}

function findIosBuiltApp(derivedDataDir: string): string | null {
  const productsDir = join(derivedDataDir, "Build", "Products");
  if (!existsSync(productsDir)) return null;
  for (const sub of readdirSync(productsDir, { withFileTypes: true })) {
    if (!sub.isDirectory() || !sub.name.includes("iphonesimulator")) continue;
    const candidate = join(productsDir, sub.name, "App.app");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function emit(payload: unknown, json: boolean, textLines: readonly string[]): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    console.log(textLines.join("\n"));
  }
}

async function cmdDoctor(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const sdkHome = resolveAndroidSdkHome();
  const adbBin = resolveAdbBin();
  const emulatorBin = resolveEmulatorBin();
  const xcrunBin = resolveXcrunBin();
  const avdHomes = resolveAvdSearchHomes(strFlag(parsed.flags, "avd-home"));
  const allAvds = inspectAndroidAvds(avdHomes);
  const validAvds = allAvds.filter((a) => a.valid).map((a) => a.name);
  const staleAvds = allAvds.filter((a) => !a.valid).map((a) => a.name);
  const systemImages = listAndroidSystemImages(sdkHome);
  const androidBooted = listAndroidBootedDevices(adbBin);
  let iosSimulators: MobileDeviceEntry[] = [];
  let iosRuntimes: Array<{ identifier: string; name: string }> = [];
  if (xcrunBin) {
    try {
      const data = readSimctlJson(xcrunBin, [], 20_000);
      iosSimulators = parseIosSimulators(data);
      iosRuntimes = (data.runtimes ?? [])
        .filter((r) => r.isAvailable !== false && r.identifier.toLowerCase().includes("ios"))
        .map((r) => ({ identifier: r.identifier, name: r.name }));
    } catch {
      iosSimulators = [];
      iosRuntimes = [];
    }
  }

  const report = {
    ok: true,
    android: {
      ready: Boolean(
        adbBin && emulatorBin && (validAvds.length > 0 || systemImages.length > 0 || androidBooted.length > 0),
      ),
      sdkHome,
      adb: adbBin,
      emulator: emulatorBin,
      avds: validAvds,
      staleAvds,
      systemImages: systemImages.map((img) => `${img.api}/${img.tag}/${img.abi}`),
      booted: androidBooted,
      debugApkExists: existsSync(defaultDebugApk),
      debugApkPath: existsSync(defaultDebugApk) ? defaultDebugApk : null,
    },
    ios: {
      ready: Boolean(xcrunBin && iosRuntimes.length > 0),
      xcrun: xcrunBin,
      runtimes: iosRuntimes,
      simulators: iosSimulators,
    },
  };

  emit(report, json, [
    `Android: ${report.android.ready ? "ready" : "unavailable"} (adb=${adbBin ?? "missing"}, validAvds=${validAvds.length}, staleAvds=${staleAvds.length}, images=${systemImages.length}, booted=${androidBooted.length}, debugApk=${report.android.debugApkExists ? "yes" : "no"})`,
    `iOS:     ${report.ios.ready ? "ready" : "unavailable"} (xcrun=${xcrunBin ?? "missing"}, runtimes=${iosRuntimes.length}, simulators=${iosSimulators.length})`,
  ]);
}

async function cmdDevices(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const filter = optionalPlatform(parsed.flags);
  const adbBin = resolveAdbBin();
  const xcrunBin = resolveXcrunBin();
  const avdHomes = resolveAvdSearchHomes(strFlag(parsed.flags, "avd-home"));

  const devices: MobileDeviceEntry[] = [];
  if (!filter || filter === "android") {
    devices.push(...listAndroidBootedDevices(adbBin));
    for (const avd of inspectAndroidAvds(avdHomes)) {
      if (!avd.valid) continue;
      devices.push({ platform: "android", id: avd.name, name: avd.name, kind: "avd", state: "available" });
    }
  }
  if (!filter || filter === "ios") {
    devices.push(...listIosSimulators(xcrunBin));
  }

  emit(
    { ok: true, devices },
    json,
    devices.length
      ? devices.map(
          (d) =>
            `${d.platform.padEnd(8)} ${d.kind.padEnd(10)} ${d.state.padEnd(10)} ${d.id.padEnd(38)} ${d.name}${d.runtime ? ` (${d.runtime})` : ""}`,
        )
      : [
          "No valid Android emulators/AVDs or iOS simulators found (boot will auto-create an ephemeral AVD/simulator if an SDK image/runtime is installed).",
        ],
  );
}

async function cmdBoot(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const requested = strFlag(parsed.flags, "device");
  const explicitAvdHome = strFlag(parsed.flags, "avd-home");
  const headless = boolFlag(parsed.flags, "headless");
  const timeoutMs = parseDurationMs(strFlag(parsed.flags, "timeout") ?? "120s");

  if (platform === "android") {
    const sdkHome = resolveAndroidSdkHome();
    const adbBin = resolveAdbBin();
    const emulatorBin = resolveEmulatorBin();
    if (!sdkHome || !adbBin || !emulatorBin) {
      throw new Error("Android SDK `adb` and `emulator` binaries are required. Set ANDROID_HOME or install SDK.");
    }
    const alreadyBooted = listAndroidBootedDevices(adbBin).filter((d) => d.state === "booted");
    const matchingBooted = requested
      ? alreadyBooted.find((d) => d.id === requested || d.name === requested || d.name.includes(requested))
      : alreadyBooted[0];
    if (matchingBooted) {
      emit(
        { ok: true, platform: "android", reused: true, deviceId: matchingBooted.id, name: matchingBooted.name },
        json,
        [`[accept:mobile] Reusing booted Android emulator ${matchingBooted.id} (${matchingBooted.name})`],
      );
      return;
    }

    const headlessMac = headless && process.platform === "darwin" && process.arch === "arm64";
    const searchHomes = resolveAvdSearchHomes(explicitAvdHome);
    const inspected = inspectAndroidAvds(searchHomes);
    let chosen = pickDefaultValidAvd(inspected, requested);
    let created = false;
    if (!chosen) {
      const targetAvdHome = explicitAvdHome?.trim()
        ? resolve(explicitAvdHome.trim())
        : process.env.RAMULUS_ACCEPT_AVD_HOME?.trim()
          ? resolve(process.env.RAMULUS_ACCEPT_AVD_HOME.trim())
          : join(tmpdir(), "ramulus-accept-avds");
      const avdName = requested ? requested.replace(/[^a-zA-Z0-9_.-]+/g, "_") : "ramulus_accept_phone";
      chosen = createEphemeralAndroidAvd(sdkHome, targetAvdHome, avdName, headlessMac);
      created = true;
    }

    const beforeIds = new Set(listAndroidBootedDevices(adbBin).map((d) => d.id));
    const emuArgs = [
      "-avd",
      chosen.name,
      "-no-boot-anim",
      "-no-snapshot-save",
      "-no-snapshot-load",
      ...(headless
        ? ["-no-window", "-no-audio", "-gpu", process.platform === "darwin" ? "host" : "swiftshader_indirect"]
        : []),
      // On Apple Silicon the Cuttlefish modem can spin in ChannelMonitor even with the VM paused.
      ...(headlessMac ? ["-feature", "-ModemSimulator"] : []),
    ];
    const logPath = join(chosen.avdHome, `${chosen.name}.boot.log`);
    mkdirSync(dirname(logPath), { recursive: true });
    const logFd = openSync(logPath, "w", 0o600);
    let childPid: number | null = null;
    try {
      const child = spawn(emulatorBin, emuArgs, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: headless,
        env: {
          ...process.env,
          ANDROID_HOME: sdkHome,
          ANDROID_SDK_ROOT: sdkHome,
          ANDROID_AVD_HOME: chosen.avdHome,
        },
      });
      childPid = child.pid ?? null;
      child.unref();
    } finally {
      closeSync(logFd);
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (childPid && !isPidAlive(childPid)) {
        const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-1_500).trim() : "";
        throw new Error(`Android emulator exited during startup (avd=${chosen.name}). Log:\n${tail}`);
      }
      const current = listAndroidBootedDevices(adbBin).filter((d) => d.state === "booted");
      const fresh =
        current.find((d) => !beforeIds.has(d.id) && d.kind === "emulator") ??
        current.find((d) => d.name === chosen.name);
      if (fresh) {
        const bootDone = spawnSync(adbBin, ["-s", fresh.id, "shell", "getprop", "sys.boot_completed"], {
          encoding: "utf8",
          timeout: 4_000,
        });
        if (bootDone.stdout.trim() === "1") {
          const pmCheck = spawnSync(adbBin, ["-s", fresh.id, "shell", "pm", "path", "android"], {
            encoding: "utf8",
            timeout: 4_000,
          });
          if (pmCheck.status === 0 && pmCheck.stdout.includes("package:")) {
            // Wake screen, dismiss keyguard, and disable animations for deterministic acceptance runs.
            spawnSync(adbBin, ["-s", fresh.id, "shell", "input", "keyevent", "KEYCODE_WAKEUP"], {
              stdio: "ignore",
              timeout: 4_000,
            });
            spawnSync(adbBin, ["-s", fresh.id, "shell", "wm", "dismiss-keyguard"], {
              stdio: "ignore",
              timeout: 4_000,
            });
            spawnSync(adbBin, ["-s", fresh.id, "shell", "settings", "put", "global", "window_animation_scale", "0"], {
              stdio: "ignore",
              timeout: 4_000,
            });
            spawnSync(
              adbBin,
              ["-s", fresh.id, "shell", "settings", "put", "global", "transition_animation_scale", "0"],
              { stdio: "ignore", timeout: 4_000 },
            );
            spawnSync(adbBin, ["-s", fresh.id, "shell", "settings", "put", "global", "animator_duration_scale", "0"], {
              stdio: "ignore",
              timeout: 4_000,
            });
            emit(
              {
                ok: true,
                platform: "android",
                reused: false,
                createdAvd: created,
                deviceId: fresh.id,
                name: chosen.name,
                avdHome: chosen.avdHome,
                pid: childPid,
              },
              json,
              [
                `[accept:mobile] Booted Android emulator ${fresh.id} (${chosen.name}${created ? ", ephemeral AVD" : ""})`,
              ],
            );
            return;
          }
        }
      }
      await delay(1_000);
    }
    const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-1_500).trim() : "";
    throw new Error(
      `Timed out waiting for Android AVD "${chosen.name}" to finish booting (${Math.round(timeoutMs / 1000)}s). Log:\n${tail}`,
    );
  }

  // iOS Simulator boot
  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("iOS Simulator requires macOS with Xcode command line tools (`xcrun simctl`).");

  let sims = listIosSimulators(xcrunBin, { required: true });
  const alreadyBooted = sims.filter((s) => s.state === "booted");
  const matchingBooted = requested
    ? alreadyBooted.find((s) => s.id === requested || s.name.toLowerCase() === requested.toLowerCase())
    : alreadyBooted[0];
  if (matchingBooted) {
    emit({ ok: true, platform: "ios", reused: true, deviceId: matchingBooted.id, name: matchingBooted.name }, json, [
      `[accept:mobile] Reusing booted iOS Simulator ${matchingBooted.id} (${matchingBooted.name})`,
    ]);
    return;
  }

  let target = requested
    ? sims.find(
        (s) => s.id === requested || s.name.toLowerCase() === requested.toLowerCase() || s.name.includes(requested),
      )
    : (sims.find((s) => /iPhone/i.test(s.name)) ?? sims[0]);

  if (!target) {
    // Auto-create a clean iOS simulator device if none exist yet on the available iOS runtime.
    const runtimeData = readSimctlJson(xcrunBin, ["runtimes"]);
    const iosRuntime = (runtimeData.runtimes ?? [])
      .filter((r) => r.isAvailable !== false && r.identifier.toLowerCase().includes("ios"))
      .sort((a, b) => b.identifier.localeCompare(a.identifier))[0];
    if (!iosRuntime) throw new Error("No available iOS Simulator runtime found in Xcode.");
    const typeData = readSimctlJson(xcrunBin, ["devicetypes"]);
    const devTypes = (typeData.devicetypes ?? []).filter((d) => d.productFamily === "iPhone" || /iPhone/i.test(d.name));
    const chosenType =
      (requested ? devTypes.find((d) => d.name.toLowerCase().includes(requested.toLowerCase())) : undefined) ??
      devTypes.find((d) => /iPhone 17 Pro$/.test(d.name)) ??
      devTypes.find((d) => /iPhone 16 Pro$/.test(d.name)) ??
      devTypes[0];
    if (!chosenType) throw new Error("No iPhone simulator device type found in Xcode.");
    const createdName = requested ? `Ramulus ${requested}` : `Ramulus ${chosenType.name}`;
    const createdUdid = runCmd(xcrunBin, [
      "simctl",
      "create",
      createdName,
      chosenType.identifier,
      iosRuntime.identifier,
    ]).trim();
    sims = listIosSimulators(xcrunBin);
    target = sims.find((s) => s.id === createdUdid) ?? {
      platform: "ios",
      id: createdUdid,
      name: createdName,
      kind: "simulator",
      state: "shutdown",
      runtime: iosRuntime.identifier,
    };
  }

  spawnSync(xcrunBin, ["simctl", "boot", target.id], { encoding: "utf8", timeout: 30_000 });
  runCmd(xcrunBin, ["simctl", "bootstatus", target.id, "-b"], { timeoutMs });
  if (!headless) {
    spawnSync("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", target.id], { stdio: "ignore" });
  }
  emit(
    {
      ok: true,
      platform: "ios",
      reused: false,
      deviceId: target.id,
      name: target.name,
      runtime: target.runtime ?? null,
    },
    json,
    [`[accept:mobile] Booted iOS Simulator ${target.id} (${target.name})`],
  );
}

async function cmdBuild(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const isRelease = boolFlag(parsed.flags, "release");
  const skipWebBuild = boolFlag(parsed.flags, "skip-web-build");
  const outDir = strFlag(parsed.flags, "out-dir")?.trim();

  if (platform === "android") {
    const args = [
      androidBuildScript,
      ...(isRelease ? ["--release"] : []),
      ...(skipWebBuild ? ["--skip-web-build"] : []),
      ...(outDir ? ["--out-dir", resolve(outDir)] : []),
    ];
    const res = spawnSync(process.execPath, args, {
      cwd: repoRoot,
      stdio: json ? "pipe" : "inherit",
      encoding: "utf8",
      timeout: 10 * 60_000,
    });
    if (res.status !== 0) {
      throw new Error(`Android build failed: ${(res.stderr || res.stdout || "").slice(-1_500)}`);
    }
    const apkPath = isRelease ? defaultReleaseApk : defaultDebugApk;
    emit({ ok: true, platform: "android", variant: isRelease ? "release" : "debug", appPath: apkPath }, json, [
      `[accept:mobile] Android APK ready: ${apkPath}`,
    ]);
    return;
  }

  if (process.platform !== "darwin") throw new Error("iOS Simulator builds require macOS with Xcode.");
  const xcodebuild = whichBin("xcodebuild");
  if (!xcodebuild) throw new Error("`xcodebuild` not found. Install full Xcode to build the iOS Simulator app.");
  const pnpmCmd = "pnpm";
  if (!skipWebBuild) {
    const webRes = spawnSync(pnpmCmd, ["--filter", "@ramulus/mobile", "build"], {
      cwd: repoRoot,
      stdio: json ? "pipe" : "inherit",
      encoding: "utf8",
      timeout: 5 * 60_000,
    });
    if (webRes.status !== 0) {
      throw new Error(`@ramulus/mobile web build failed: ${(webRes.stderr || webRes.stdout || "").slice(-1_200)}`);
    }
  }
  const syncRes = spawnSync(pnpmCmd, ["--filter", "@ramulus/mobile", "exec", "cap", "sync", "ios"], {
    cwd: repoRoot,
    stdio: json ? "pipe" : "inherit",
    encoding: "utf8",
    timeout: 3 * 60_000,
  });
  if (syncRes.status !== 0) {
    throw new Error(`cap sync ios failed: ${(syncRes.stderr || syncRes.stdout || "").slice(-1_200)}`);
  }

  const derivedData = resolve(outDir ? join(outDir, "DerivedData") : join(tmpdir(), "ramulus-ios-sim-derived"));
  mkdirSync(derivedData, { recursive: true });
  const workspacePath = join(iosProjectDir, "App.xcworkspace");
  const projectArgs = existsSync(workspacePath) ? ["-workspace", "App.xcworkspace"] : ["-project", "App.xcodeproj"];
  // CI installs this build on the same Mac. Avoid compiling every Swift package
  // twice while the Simulator is booting. Leave local architecture choices intact.
  const ci = process.env.GITHUB_ACTIONS === "true";
  const simulatorArch = process.arch === "x64" ? "x86_64" : process.arch;
  const buildMinutes = ci ? 22 : 15;
  const buildRes = spawnSync(
    xcodebuild,
    [
      ...projectArgs,
      "-scheme",
      "App",
      "-configuration",
      isRelease ? "Release" : "Debug",
      "-sdk",
      "iphonesimulator",
      ...(ci ? ["-destination", "generic/platform=iOS Simulator", `ARCHS=${simulatorArch}`] : []),
      "-derivedDataPath",
      derivedData,
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ],
    {
      cwd: iosProjectDir,
      stdio: json ? "pipe" : "inherit",
      encoding: "utf8",
      timeout: buildMinutes * 60_000,
    },
  );
  if (buildRes.error) {
    if ("code" in buildRes.error && buildRes.error.code === "ETIMEDOUT") {
      throw new Error(`xcodebuild timed out after ${buildMinutes} minutes`);
    }
    throw buildRes.error;
  }
  if (buildRes.status !== 0) {
    const reason = buildRes.signal ?? `exit ${buildRes.status}`;
    const detail = (buildRes.stderr || buildRes.stdout || "").trim().slice(-1_500);
    throw new Error(`xcodebuild failed (${reason})${detail ? `: ${detail}` : ""}`);
  }
  const appPath = findIosBuiltApp(derivedData);
  if (!appPath) throw new Error(`xcodebuild succeeded but App.app was not found under ${derivedData}`);
  emit({ ok: true, platform: "ios", variant: isRelease ? "release" : "debug", appPath, derivedData }, json, [
    `[accept:mobile] iOS Simulator app ready: ${appPath}`,
  ]);
}

async function cmdInstall(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const requestedDevice = strFlag(parsed.flags, "device");
  const explicitApp = strFlag(parsed.flags, "app");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    const apk = resolve(explicitApp ?? defaultDebugApk);
    if (!existsSync(apk)) {
      throw new Error(
        `APK not found at ${apk}. Run \`pnpm accept:mobile build --platform android\` or pass --app <path>.`,
      );
    }
    runCmd(adbBin, ["-s", serial, "install", "-r", apk], { timeoutMs: 120_000 });
    const installedAppId = resolveAndroidAppId(adbBin, serial, strFlag(parsed.flags, "app-id"));
    emit({ ok: true, platform: "android", deviceId: serial, appPath: apk, appId: installedAppId }, json, [
      `[accept:mobile] Installed ${apk} (${installedAppId}) on ${serial}`,
    ]);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  const udid = resolveBootedIosUdid(xcrunBin, requestedDevice);
  const appPath = explicitApp ? resolve(explicitApp) : findIosBuiltApp(join(tmpdir(), "ramulus-ios-sim-derived"));
  if (!appPath || !existsSync(appPath)) {
    throw new Error(
      "iOS Simulator App.app not found. Run `pnpm accept:mobile build --platform ios` or pass --app <path>.",
    );
  }
  runCmd(xcrunBin, ["simctl", "install", udid, appPath], { timeoutMs: 120_000 });
  const bundleId = strFlag(parsed.flags, "app-id")?.trim() || APP_ID;
  emit({ ok: true, platform: "ios", deviceId: udid, appPath, appId: bundleId }, json, [
    `[accept:mobile] Installed ${appPath} (${bundleId}) on ${udid}`,
  ]);
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveAndroidAppId(adbBin: string, serial: string, explicitAppId?: string): string {
  if (explicitAppId?.trim()) return explicitAppId.trim();
  const res = spawnSync(adbBin, ["-s", serial, "shell", "pm", "list", "packages", APP_ID], {
    encoding: "utf8",
    timeout: 8_000,
  });
  if (res.status === 0) {
    const pkgs = res.stdout
      .split(/\r?\n/)
      .map((line) => line.replace(/^package:/, "").trim())
      .filter(Boolean);
    if (pkgs.includes(ANDROID_DEBUG_APP_ID)) return ANDROID_DEBUG_APP_ID;
    if (pkgs.includes(APP_ID)) return APP_ID;
  }
  return ANDROID_DEBUG_APP_ID;
}

function openUrlOnDevice(platform: MobilePlatform, deviceId: string, url: string, explicitAppId?: string): string {
  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const appId = resolveAndroidAppId(adbBin, deviceId, explicitAppId);
    // Quote the URL for Android's remote `/bin/sh` so `#` fragments (e.g. `ramulus://invite#...`) are never stripped as comments.
    runCmd(
      adbBin,
      [
        "-s",
        deviceId,
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        shSingleQuote(url),
        appId,
      ],
      {
        timeoutMs: 20_000,
      },
    );
    return appId;
  }
  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  runCmd(xcrunBin, ["simctl", "openurl", deviceId, url], { timeoutMs: 20_000 });
  return explicitAppId?.trim() || APP_ID;
}

// CI already selected, booted and installed on an exact simulator. Avoid a second inventory
// request while CoreSimulator is busy with the first launch. Never replay an ambiguous launch.
export function launchIosApp(
  xcrunBin: string,
  options: { device?: string | undefined; bundleId: string; clearData: boolean; timeout: string },
): string {
  const { device, bundleId, clearData, timeout } = options;
  const timeoutMs = parseDurationMs(timeout);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid iOS launch timeout");
  }
  const deadline = Date.now() + timeoutMs;
  let stage = "device lookup";
  try {
    const udid =
      device && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device)
        ? device
        : resolveBootedIosUdid(xcrunBin, device, timeoutMs);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`iOS Simulator device lookup exhausted the ${timeoutMs} ms launch budget`);
    stage = "app launch";
    const args = ["simctl", "launch", ...(clearData ? ["--terminate-running-process"] : []), udid, bundleId];
    const output = runCmd(xcrunBin, args, { timeoutMs: remaining });
    const prefix = `${bundleId}: `;
    if (
      !output
        .split(/\r?\n/)
        .some((line) => line.startsWith(prefix) && /^[1-9]\d*$/.test(line.slice(prefix.length).trim()))
    ) {
      throw new Error("iOS Simulator app launch did not return a PID for the requested bundle");
    }
    return udid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`iOS Simulator ${stage} timed out (launch budget ${timeoutMs} ms)`, { cause: error });
    }
    throw error;
  }
}

async function cmdLaunch(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const requestedDevice = strFlag(parsed.flags, "device");
  const explicitAppId = strFlag(parsed.flags, "app-id");
  const clearData = boolFlag(parsed.flags, "clear-data");
  const deepLink = strFlag(parsed.flags, "url");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    const appId = resolveAndroidAppId(adbBin, serial, explicitAppId);
    if (clearData) {
      spawnSync(adbBin, ["-s", serial, "shell", "am", "force-stop", appId], { stdio: "ignore", timeout: 10_000 });
      spawnSync(adbBin, ["-s", serial, "shell", "pm", "clear", appId], { stdio: "ignore", timeout: 15_000 });
    }
    if (deepLink) {
      openUrlOnDevice("android", serial, deepLink, appId);
    } else {
      runCmd(adbBin, ["-s", serial, "shell", "am", "start", "-W", "-n", `${appId}/${ANDROID_MAIN_ACTIVITY_CLASS}`], {
        timeoutMs: 20_000,
      });
    }
    emit({ ok: true, platform: "android", deviceId: serial, appId, clearData, url: deepLink ?? null }, json, [
      `[accept:mobile] Launched ${appId} on ${serial}${deepLink ? ` (${deepLink})` : ""}`,
    ]);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  const bundleId = explicitAppId?.trim() || APP_ID;
  const udid = launchIosApp(xcrunBin, {
    device: requestedDevice,
    bundleId,
    clearData,
    timeout: strFlag(parsed.flags, "timeout") ?? "2m",
  });
  if (deepLink) {
    await delay(500);
    openUrlOnDevice("ios", udid, deepLink, bundleId);
  }
  emit({ ok: true, platform: "ios", deviceId: udid, appId: bundleId, clearData, url: deepLink ?? null }, json, [
    `[accept:mobile] Launched ${bundleId} on ${udid}${deepLink ? ` (${deepLink})` : ""}`,
  ]);
}

async function cmdConnect(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const acceptName = strFlag(parsed.flags, "accept-name") ?? strFlag(parsed.flags, "name");
  if (!acceptName) throw new Error("`accept:mobile connect` requires --accept-name <slug>");
  const state = readAcceptEnvState(acceptName, strFlag(parsed.flags, "root"));
  const targetName = strFlag(parsed.flags, "target") ?? "primary";
  const useRelay = boolFlag(parsed.flags, "relay");
  const shouldOpen = boolFlag(parsed.flags, "open");
  const requestedDevice = strFlag(parsed.flags, "device");

  const target =
    targetName === "primary"
      ? { hostPort: state.hostPort, hostUrl: state.hostUrl, innerCli: state.innerCli }
      : state.peers.find((p) => p.alias === targetName);
  if (!target) {
    throw new Error(
      `Unknown --target "${targetName}" in accept env "${acceptName}". Available: primary${state.peers.length ? `, ${state.peers.map((p) => p.alias).join(", ")}` : ""}`,
    );
  }

  const reversedPorts: number[] = [];
  let deviceId: string;
  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    deviceId = resolveBootedAndroidSerial(adbBin, requestedDevice);
    const portsToReverse = [
      target.hostPort,
      ...(state.webPort && targetName === "primary" ? [state.webPort] : []),
      ...(state.relay ? [state.relay.port] : []),
    ];
    for (const port of [...new Set(portsToReverse)]) {
      runCmd(adbBin, ["-s", deviceId, "reverse", `tcp:${port}`, `tcp:${port}`], { timeoutMs: 10_000 });
      reversedPorts.push(port);
    }
  } else {
    const xcrunBin = resolveXcrunBin();
    if (!xcrunBin) throw new Error("`xcrun` not found.");
    deviceId = resolveBootedIosUdid(xcrunBin, requestedDevice);
    // iOS Simulator shares the macOS host loopback interface (`127.0.0.1`) directly.
  }

  const inviteOut = runCmd(target.innerCli, ["host", "invite", "--quick", ...(useRelay ? ["--relay"] : []), "--json"], {
    timeoutMs: 20_000,
  });
  const inviteJson = JSON.parse(inviteOut) as {
    data?: { invitation?: string; shortCode?: string; fingerprint?: string };
  };
  const invitation = inviteJson.data?.invitation;
  if (!invitation) throw new Error(`Target Host at ${target.hostUrl} did not return a signed invitation`);
  const payload = invitation.startsWith("ramulus-invite:") ? invitation.slice("ramulus-invite:".length) : invitation;
  const deepLink = `ramulus://invite#${payload}`;

  if (shouldOpen) {
    openUrlOnDevice(platform, deviceId, deepLink, strFlag(parsed.flags, "app-id"));
  }

  emit(
    {
      ok: true,
      platform,
      deviceId,
      acceptName,
      target: targetName,
      hostUrl: target.hostUrl,
      reversedPorts,
      shortCode: inviteJson.data?.shortCode ?? null,
      fingerprint: inviteJson.data?.fingerprint ?? null,
      deepLink,
      opened: shouldOpen,
    },
    json,
    [
      `[accept:mobile] Connected ${platform}:${deviceId} -> ${target.hostUrl}${reversedPorts.length ? ` (adb reverse: ${reversedPorts.join(", ")})` : " (shared loopback)"}`,
      `  Short code: ${inviteJson.data?.shortCode ?? "—"}`,
      `  Deep link:  ${deepLink}`,
      ...(shouldOpen ? ["  Delivered deep link to running app."] : []),
    ],
  );
}

async function cmdOpenUrl(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const url = strFlag(parsed.flags, "url") ?? parsed.positionals[0];
  if (!url) throw new Error("Provide a URL to open (e.g. `ramulus://invite#...`)");
  const requestedDevice = strFlag(parsed.flags, "device");
  const deviceId =
    platform === "android"
      ? resolveBootedAndroidSerial(resolveAdbBin() ?? "", requestedDevice)
      : resolveBootedIosUdid(resolveXcrunBin() ?? "", requestedDevice);
  openUrlOnDevice(platform, deviceId, url, strFlag(parsed.flags, "app-id"));
  emit({ ok: true, platform, deviceId, url }, json, [`[accept:mobile] Opened ${url} on ${platform}:${deviceId}`]);
}

async function cmdScreenshot(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const outputRaw = strFlag(parsed.flags, "output") ?? parsed.positionals[0];
  if (!outputRaw) throw new Error("`accept:mobile screenshot` requires --output <path>");
  const outputPath = resolve(outputRaw);
  mkdirSync(dirname(outputPath), { recursive: true });
  const requestedDevice = strFlag(parsed.flags, "device");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    const png = execFileSync(adbBin, ["-s", serial, "exec-out", "screencap", "-p"], {
      timeout: 20_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    writeFileSync(outputPath, png);
    emit({ ok: true, platform: "android", deviceId: serial, screenshotPath: outputPath, bytes: png.length }, json, [
      `[accept:mobile] Saved Android screenshot: ${outputPath} (${png.length} bytes)`,
    ]);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  const udid = resolveBootedIosUdid(xcrunBin, requestedDevice);
  runCmd(xcrunBin, ["simctl", "io", udid, "screenshot", "--type=png", outputPath], { timeoutMs: 20_000 });
  emit({ ok: true, platform: "ios", deviceId: udid, screenshotPath: outputPath }, json, [
    `[accept:mobile] Saved iOS screenshot: ${outputPath}`,
  ]);
}

interface ComputerTargetSummary {
  id: string;
  kind: string;
  label: string;
  appName: string | null;
  bounds: { x: number; y: number; width: number; height: number };
  geometryEpoch: number;
}

interface ComputerInspectElement {
  token?: string;
  role?: string;
  title?: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

function resolveOuterRamulusCli(): string | null {
  const bin = process.env.RAMULUS_CLI_BIN?.trim();
  return bin && existsSync(bin) ? bin : null;
}

function runOuterComputerJson<T>(outerCli: string, computerArgs: readonly string[], timeoutMs = 20_000): T {
  const res = spawnSync(outerCli, ["computer", ...computerArgs, "--json"], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `Outer ramulus computer ${computerArgs[0] ?? ""} failed: ${(res.stderr || res.stdout).slice(-800)}`,
    );
  }
  return JSON.parse(res.stdout) as T;
}

function resolveIosSimulatorComputerTarget(
  outerCli: string,
  xcrunBin: string,
  udid: string,
): { target: ComputerTargetSummary; simName: string } | null {
  const sim = listIosSimulators(xcrunBin).find((d) => d.id === udid);
  const simName = sim?.name ?? udid;
  const targetsRes = runOuterComputerJson<{ ok: boolean; data?: ComputerTargetSummary[] }>(outerCli, [
    "targets",
    "--app",
    "Simulator",
  ]);
  const windows = (targetsRes.data ?? []).filter((t) => t.kind === "window");
  if (windows.length === 0) return null;
  const matched =
    windows.find((w) => w.label.toLowerCase().includes(simName.toLowerCase())) ??
    windows.find((w) => /iphone|ipad/i.test(w.label)) ??
    windows[0];
  return matched ? { target: matched, simName } : null;
}

function toNormalizedSimCoord(raw: string, axisSize: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid coordinate "${raw}" (expected normalized 0..1 or non-negative window pixels)`);
  }
  if (num <= 1 && (raw.includes(".") || num === 0 || num === 1)) {
    return Math.min(1, Math.max(0, num));
  }
  if (axisSize <= 0) return 0.5;
  return Math.min(1, Math.max(0, num / axisSize));
}

function resolveIosComputerKey(name: string): { kind: "key"; key: string } | { kind: "hotkey"; keys: string } {
  const key = name.trim().toLowerCase();
  if (key === "home") return { kind: "hotkey", keys: "meta+shift+h" };
  if (key === "back") return { kind: "key", key: "Escape" };
  const map: Record<string, string> = {
    enter: "Return",
    return: "Return",
    escape: "Escape",
    esc: "Escape",
    tab: "Tab",
    delete: "Backspace",
    backspace: "Backspace",
    up: "ArrowUp",
    down: "ArrowDown",
    left: "ArrowLeft",
    right: "ArrowRight",
    space: "Space",
  };
  const mapped = map[key];
  if (!mapped) {
    throw new Error(`Unknown iOS key "${name}". Supported: home, back, ${Object.keys(map).join(", ")}`);
  }
  return { kind: "key", key: mapped };
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => rejectPort(new Error("Could not allocate local loopback port for WebView CDP")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

interface AndroidWebViewCdpTarget {
  id: string;
  title?: string;
  url?: string;
  type?: string;
  webSocketDebuggerUrl?: string;
}

interface AndroidWebViewConnection {
  serial: string;
  appId: string;
  pid: string;
  socketName: string;
  localPort: number;
  target: AndroidWebViewCdpTarget;
  cleanup: () => void;
}

function discoverAndroidWebViewSocket(
  adbBin: string,
  serial: string,
  explicitAppId?: string,
): { appId: string; pid: string; socketName: string } {
  const appId = resolveAndroidAppId(adbBin, serial, explicitAppId);
  const pidof = spawnSync(adbBin, ["-s", serial, "shell", "pidof", appId], { encoding: "utf8", timeout: 8_000 });
  const appPids =
    pidof.status === 0
      ? pidof.stdout
          .trim()
          .split(/\s+/)
          .filter((p) => /^\d+$/.test(p))
      : [];

  const unixRaw = runCmd(adbBin, ["-s", serial, "shell", "cat", "/proc/net/unix"], { timeoutMs: 10_000 });
  const sockets: Array<{ pid: string; socketName: string }> = [];
  for (const match of unixRaw.matchAll(/@(webview_devtools_remote_(\d+))\b/g)) {
    const socketName = match[1];
    const pid = match[2];
    if (socketName && pid && !sockets.some((s) => s.socketName === socketName)) {
      sockets.push({ pid, socketName });
    }
  }
  if (sockets.length === 0) {
    throw new Error(
      `No Android Debug WebView CDP socket found on ${serial}. Launch a debug build (${appId}) and ensure the WebView is active.`,
    );
  }
  const preferred = appPids.length > 0 ? sockets.find((s) => appPids.includes(s.pid)) : undefined;
  const chosen = preferred ?? sockets[0];
  if (!chosen) {
    throw new Error(`No Android Debug WebView CDP socket found for ${appId} on ${serial}`);
  }
  return { appId, pid: chosen.pid, socketName: chosen.socketName };
}

async function openAndroidWebViewCdp(
  adbBin: string,
  serial: string,
  explicitAppId: string | undefined,
  urlFilter: string | undefined,
): Promise<AndroidWebViewConnection> {
  const { appId, pid, socketName } = discoverAndroidWebViewSocket(adbBin, serial, explicitAppId);
  const localPort = await reserveLoopbackPort();
  runCmd(adbBin, ["-s", serial, "forward", `tcp:${localPort}`, `localabstract:${socketName}`], { timeoutMs: 10_000 });
  const cleanup = () => {
    spawnSync(adbBin, ["-s", serial, "forward", "--remove", `tcp:${localPort}`], {
      stdio: "ignore",
      timeout: 5_000,
    });
  };
  try {
    let targets: AndroidWebViewCdpTarget[] = [];
    let lastError = "empty CDP target list";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${localPort}/json/list`, {
          signal: AbortSignal.timeout(4_000),
        });
        if (!res.ok) {
          lastError = `HTTP ${res.status}`;
        } else {
          const parsed = (await res.json()) as unknown;
          if (Array.isArray(parsed)) {
            targets = parsed as AndroidWebViewCdpTarget[];
            if (targets.length > 0) break;
          }
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await delay(200);
    }
    const pages = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
    if (pages.length === 0) {
      throw new Error(`Android WebView CDP at ${socketName} returned no inspectable targets (${lastError})`);
    }
    const target =
      (urlFilter ? pages.find((t) => (t.url ?? "").includes(urlFilter)) : undefined) ??
      pages.find((t) => t.type === "page" && /^(https?|capacitor):\/\//i.test(t.url ?? "")) ??
      pages.find((t) => t.type === "page") ??
      pages[0];
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`Android WebView CDP target missing webSocketDebuggerUrl`);
    }
    // Rewrite any remote host in webSocketDebuggerUrl to our forwarded loopback port.
    const wsUrl = target.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/i, `ws://127.0.0.1:${localPort}`);
    return {
      serial,
      appId,
      pid,
      socketName,
      localPort,
      target: { ...target, webSocketDebuggerUrl: wsUrl },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function openCdpWebSocket(
  wsUrl: string,
  timeoutMs: number,
  onEvent?: (method: string, params: Record<string, unknown>) => void,
): Promise<{
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolveSocket, rejectSocket) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    let settledOpen = false;
    const pending = new Map<
      number,
      {
        resolve: (value: Record<string, unknown>) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();

    const openTimer = setTimeout(() => {
      if (settledOpen) return;
      settledOpen = true;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
      rejectSocket(new Error(`Timed out connecting to WebView CDP WebSocket (${wsUrl})`));
    }, timeoutMs);

    const rejectAllPending = (err: Error) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    ws.addEventListener("open", () => {
      if (settledOpen) return;
      settledOpen = true;
      clearTimeout(openTimer);
      resolveSocket({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise<Record<string, unknown>>((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          rejectAllPending(new Error("CDP WebSocket closed"));
          try {
            ws.close();
          } catch {
            // Ignore close errors.
          }
        },
      });
    });

    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: CdpMessage;
      try {
        msg = JSON.parse(raw) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? `CDP error ${msg.error.code ?? ""}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method && onEvent) {
        onEvent(msg.method, msg.params ?? {});
      }
    });

    ws.addEventListener("error", () => {
      const err = new Error(`WebView CDP WebSocket error (${wsUrl})`);
      if (!settledOpen) {
        settledOpen = true;
        clearTimeout(openTimer);
        rejectSocket(err);
      } else {
        rejectAllPending(err);
      }
    });

    ws.addEventListener("close", () => {
      if (!settledOpen) {
        settledOpen = true;
        clearTimeout(openTimer);
        rejectSocket(new Error(`WebView CDP WebSocket closed before open (${wsUrl})`));
      } else {
        rejectAllPending(new Error("WebView CDP WebSocket closed"));
      }
    });
  });
}

function formatCdpRemoteObject(arg: unknown): string {
  if (!arg || typeof arg !== "object") return String(arg ?? "");
  const obj = arg as {
    value?: unknown;
    unserializableValue?: string;
    description?: string;
    type?: string;
  };
  if (obj.value !== undefined) {
    return typeof obj.value === "string" ? obj.value : JSON.stringify(obj.value);
  }
  if (obj.unserializableValue) return obj.unserializableValue;
  if (obj.description) return obj.description;
  return obj.type ?? "";
}

async function cmdWebviewEval(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  if (platform !== "android") {
    throw new Error(
      "`webview-eval` currently supports Android Debug WebView via CDP (`--platform android`). iOS WKWebView requires Safari Web Inspector / webkit-debug-proxy.",
    );
  }
  const expression = strFlag(parsed.flags, "expr") ?? parsed.positionals.join(" ").trim();
  if (!expression) {
    throw new Error(
      'Usage: pnpm accept:mobile webview-eval --platform android "<js-expression>" [--url <substr>] [--json]',
    );
  }
  const adbBin = resolveAdbBin();
  if (!adbBin) throw new Error("`adb` binary not found.");
  const serial = resolveBootedAndroidSerial(adbBin, strFlag(parsed.flags, "device"));
  const timeoutMs = parseDurationMs(strFlag(parsed.flags, "timeout") ?? "10s");

  const conn = await openAndroidWebViewCdp(
    adbBin,
    serial,
    strFlag(parsed.flags, "app-id"),
    strFlag(parsed.flags, "url"),
  );
  try {
    const cdp = await openCdpWebSocket(conn.target.webSocketDebuggerUrl ?? "", timeoutMs);
    try {
      const evalRes = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const exceptionDetails = evalRes.exceptionDetails as
        | { text?: string; exception?: { description?: string; value?: unknown } }
        | undefined;
      if (exceptionDetails) {
        const msg =
          exceptionDetails.exception?.description ||
          (exceptionDetails.exception?.value !== undefined ? String(exceptionDetails.exception.value) : "") ||
          exceptionDetails.text ||
          "Uncaught WebView evaluation exception";
        throw new Error(`WebView evaluation failed: ${msg}`);
      }
      const resultObj = (evalRes.result ?? {}) as { type?: string; value?: unknown; description?: string };
      const value = resultObj.value !== undefined ? resultObj.value : (resultObj.description ?? null);
      emit(
        {
          ok: true,
          platform: "android",
          deviceId: serial,
          appId: conn.appId,
          pid: conn.pid,
          target: { title: conn.target.title ?? "", url: conn.target.url ?? "" },
          type: resultObj.type ?? typeof value,
          value,
        },
        json,
        [typeof value === "string" ? value : JSON.stringify(value, null, 2)],
      );
    } finally {
      cdp.close();
    }
  } finally {
    conn.cleanup();
  }
}

async function cmdWebviewConsole(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  if (platform !== "android") {
    throw new Error(
      "`webview-console` currently supports Android Debug WebView via CDP (`--platform android`). Use `logs --platform ios` for iOS Simulator logs.",
    );
  }
  const adbBin = resolveAdbBin();
  if (!adbBin) throw new Error("`adb` binary not found.");
  const serial = resolveBootedAndroidSerial(adbBin, strFlag(parsed.flags, "device"));
  const durationMs = Math.max(200, Math.min(15_000, Number(strFlag(parsed.flags, "duration") ?? "1000") || 1000));
  const levelFilter = (strFlag(parsed.flags, "level") ?? "all").trim().toLowerCase();
  const timeoutMs = parseDurationMs(strFlag(parsed.flags, "timeout") ?? "10s");

  const conn = await openAndroidWebViewCdp(
    adbBin,
    serial,
    strFlag(parsed.flags, "app-id"),
    strFlag(parsed.flags, "url"),
  );
  const events: Array<{ source: string; level: string; text: string; timestamp?: number }> = [];
  const exceptions: Array<{ text: string; url?: string; lineNumber?: number }> = [];

  try {
    const cdp = await openCdpWebSocket(conn.target.webSocketDebuggerUrl ?? "", timeoutMs, (method, params) => {
      if (method === "Runtime.consoleAPICalled") {
        const level = String(params.type ?? "log");
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args.map(formatCdpRemoteObject).join(" ").trim();
        events.push({
          source: "console",
          level,
          text,
          timestamp: typeof params.timestamp === "number" ? params.timestamp : undefined,
        });
      } else if (method === "Log.entryAdded") {
        const entry = (params.entry ?? {}) as {
          source?: string;
          level?: string;
          text?: string;
          timestamp?: number;
        };
        events.push({
          source: entry.source ?? "log",
          level: entry.level ?? "info",
          text: entry.text ?? "",
          timestamp: entry.timestamp,
        });
      } else if (method === "Runtime.exceptionThrown") {
        const details = (params.exceptionDetails ?? {}) as {
          text?: string;
          url?: string;
          lineNumber?: number;
          exception?: { description?: string };
        };
        exceptions.push({
          text: details.exception?.description || details.text || "Uncaught exception",
          url: details.url,
          lineNumber: details.lineNumber,
        });
      }
    });
    try {
      await cdp.send("Runtime.enable");
      await cdp.send("Log.enable");
      await delay(durationMs);
    } finally {
      cdp.close();
    }
  } finally {
    conn.cleanup();
  }

  // Also grab recent Capacitor/Chromium console lines from logcat so pre-attach messages are visible.
  const rawLogcat = spawnSync(adbBin, ["-s", serial, "logcat", "-d", "-t", "200"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  const logcatConsole = (rawLogcat.status === 0 ? rawLogcat.stdout : "")
    .split(/\r?\n/)
    .filter((line) => /Capacitor\/Console|chromium.*CONSOLE|CONSOLE/i.test(line))
    .slice(-60);

  const matchesLevel = (level: string): boolean => {
    if (levelFilter === "all") return true;
    if (levelFilter === "error") return level === "error" || level === "assert";
    if (levelFilter === "warning" || levelFilter === "warn") {
      return level === "warning" || level === "warn" || level === "error";
    }
    return level === levelFilter;
  };
  const filteredEvents = events.filter((e) => matchesLevel(e.level.toLowerCase()));
  const filteredLogcat =
    levelFilter === "error"
      ? logcatConsole.filter((l) => /\bE\s+Capacitor\/Console|error|exception|uncaught|failed/i.test(l))
      : logcatConsole;

  emit(
    {
      ok: true,
      platform: "android",
      deviceId: serial,
      appId: conn.appId,
      pid: conn.pid,
      target: { title: conn.target.title ?? "", url: conn.target.url ?? "" },
      level: levelFilter,
      events: filteredEvents,
      exceptions,
      logcatConsole: filteredLogcat,
    },
    json,
    [
      `[accept:mobile] Android WebView console (${conn.target.url || conn.appId}): ${filteredEvents.length} CDP events, ${exceptions.length} exceptions, ${filteredLogcat.length} logcat console lines`,
      ...filteredEvents.map((e) => `  [${e.source}:${e.level}] ${e.text}`),
      ...exceptions.map((e) => `  [exception] ${e.text}`),
      ...filteredLogcat.slice(-20).map((l) => `  [logcat] ${l}`),
    ],
  );
}

async function cmdUiTree(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const requestedDevice = strFlag(parsed.flags, "device");
  const interactive = boolFlag(parsed.flags, "interactive");

  if (platform === "ios") {
    const xcrunBin = resolveXcrunBin();
    if (!xcrunBin) throw new Error("`xcrun` not found.");
    const udid = resolveBootedIosUdid(xcrunBin, requestedDevice);
    const outerCli = resolveOuterRamulusCli();
    if (outerCli) {
      const resolved = resolveIosSimulatorComputerTarget(outerCli, xcrunBin, udid);
      if (resolved) {
        const inspectRes = runOuterComputerJson<{
          ok: boolean;
          data?: {
            geometryEpoch?: number;
            elements?: ComputerInspectElement[];
          };
        }>(outerCli, ["inspect", resolved.target.id, "--max-elements", "150"]);
        const elements = inspectRes.data?.elements ?? [];
        const nodes = elements
          .map((el, index) => {
            const label = el.title || el.label || el.value || el.role || "element";
            const bounds = el.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
            const clickable = /button|link|textfield|searchfield|checkbox|switch|tab|menuitem|cell/i.test(
              el.role ?? "",
            );
            return {
              index,
              token: el.token ?? null,
              role: el.role ?? "",
              text: label,
              enabled: el.enabled !== false,
              focused: Boolean(el.focused),
              clickable,
              bounds: {
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
                cx: Math.round(bounds.x + bounds.width / 2),
                cy: Math.round(bounds.y + bounds.height / 2),
              },
            };
          })
          .filter((n) => !interactive || n.clickable || Boolean(n.token));
        emit(
          {
            ok: true,
            platform: "ios",
            deviceId: udid,
            supported: true,
            bridge: "ramulus-computer",
            targetId: resolved.target.id,
            windowLabel: resolved.target.label,
            bounds: resolved.target.bounds,
            geometryEpoch: inspectRes.data?.geometryEpoch ?? resolved.target.geometryEpoch,
            count: nodes.length,
            nodes,
          },
          json,
          [
            `[accept:mobile] iOS Simulator AX tree via ramulus computer (${resolved.target.id}, ${nodes.length} nodes):`,
            ...nodes.slice(0, 40).map((n) => `  [${n.index}] ${n.token ?? "-"} (${n.role}) ${n.text}`),
          ],
        );
        return;
      }
    }
    emit(
      {
        ok: true,
        platform: "ios",
        deviceId: udid,
        supported: false,
        note: outerCli
          ? "No Simulator.app window is currently open for outer `ramulus computer` inspection (boot without `--headless` and select the matching Simulator.app window)."
          : "xcrun simctl does not expose raw iOS Accessibility trees; run inside Ramulus (`RAMULUS_CLI_BIN`) with Simulator.app open to bridge AX inspection through `ramulus computer`, or use `accept:mobile screenshot`.",
        nodes: [],
      },
      json,
      [
        `[accept:mobile] iOS Simulator ${udid}: raw UI tree unavailable (${outerCli ? "Simulator.app window not open" : "RAMULUS_CLI_BIN not set"}).`,
      ],
    );
    return;
  }

  const adbBin = resolveAdbBin();
  if (!adbBin) throw new Error("`adb` binary not found.");
  const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
  const dumpPath = "/sdcard/ramulus_accept_ui.xml";
  runCmd(adbBin, ["-s", serial, "shell", "uiautomator", "dump", dumpPath], { timeoutMs: 20_000 });
  const xml = runCmd(adbBin, ["-s", serial, "exec-out", "cat", dumpPath], { timeoutMs: 15_000 });
  spawnSync(adbBin, ["-s", serial, "shell", "rm", "-f", dumpPath], { stdio: "ignore" });
  const nodes = parseAndroidUiDump(xml, interactive);
  emit({ ok: true, platform: "android", deviceId: serial, count: nodes.length, nodes }, json, [
    `[accept:mobile] Android UI tree (${nodes.length} nodes):`,
    ...nodes.slice(0, 40).map((n) => {
      const label = n.text || n.contentDesc || n.resourceId || n.className.split(".").at(-1) || "node";
      return `  [${n.index}] (${n.bounds.cx},${n.bounds.cy}) ${n.clickable ? "tap" : "   "} ${label}`;
    }),
  ]);
}

async function cmdMobileInput(sub: "tap" | "swipe" | "type" | "key", parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  if (platform === "ios") {
    const xcrunBin = resolveXcrunBin();
    if (!xcrunBin) throw new Error("`xcrun` not found.");
    const udid = resolveBootedIosUdid(xcrunBin, strFlag(parsed.flags, "device"));
    const outerCli = resolveOuterRamulusCli();
    if (!outerCli) {
      throw new Error(
        `iOS \`${sub}\` requires outer \`RAMULUS_CLI_BIN\` (\`ramulus computer\`) because xcrun simctl does not expose touch/key injection.`,
      );
    }
    const resolved = resolveIosSimulatorComputerTarget(outerCli, xcrunBin, udid);
    if (!resolved) {
      throw new Error(
        `No Simulator.app window found for iOS Simulator ${udid}. Boot without \`--headless\` and select the matching window before sending \`${sub}\`.`,
      );
    }
    const { target } = resolved;

    if (sub === "tap") {
      const token = strFlag(parsed.flags, "token");
      if (token) {
        runOuterComputerJson(outerCli, [
          "act",
          target.id,
          "--token",
          token,
          "--op",
          "click",
          "--epoch",
          String(target.geometryEpoch),
        ]);
        emit(
          {
            ok: true,
            platform: "ios",
            deviceId: udid,
            bridge: "ramulus-computer",
            targetId: target.id,
            action: "tap",
            token,
          },
          json,
          [`[accept:mobile] Clicked iOS AX token ${token} on ${target.id} (${udid})`],
        );
        return;
      }
      const [x, y] = parsed.positionals;
      if (!x || !y) {
        throw new Error("Usage: pnpm accept:mobile tap --platform ios <nx|px> <ny|py>  OR  --token <ax-token>");
      }
      const nx = toNormalizedSimCoord(x, target.bounds.width);
      const ny = toNormalizedSimCoord(y, target.bounds.height);
      runOuterComputerJson(outerCli, [
        "click",
        target.id,
        "--nx",
        nx.toFixed(4),
        "--ny",
        ny.toFixed(4),
        "--epoch",
        String(target.geometryEpoch),
      ]);
      emit(
        {
          ok: true,
          platform: "ios",
          deviceId: udid,
          bridge: "ramulus-computer",
          targetId: target.id,
          action: "tap",
          nx,
          ny,
        },
        json,
        [`[accept:mobile] Clicked iOS Simulator ${target.id} at (${nx.toFixed(3)}, ${ny.toFixed(3)})`],
      );
      return;
    }

    if (sub === "swipe") {
      const [x1, y1, x2, y2] = parsed.positionals;
      if (!x1 || !y1 || !x2 || !y2) {
        throw new Error("Usage: pnpm accept:mobile swipe --platform ios <x1> <y1> <x2> <y2>");
      }
      const nx = toNormalizedSimCoord(x1, target.bounds.width);
      const ny = toNormalizedSimCoord(y1, target.bounds.height);
      const toNx = toNormalizedSimCoord(x2, target.bounds.width);
      const toNy = toNormalizedSimCoord(y2, target.bounds.height);
      runOuterComputerJson(outerCli, [
        "drag",
        target.id,
        "--nx",
        nx.toFixed(4),
        "--ny",
        ny.toFixed(4),
        "--to-nx",
        toNx.toFixed(4),
        "--to-ny",
        toNy.toFixed(4),
        "--epoch",
        String(target.geometryEpoch),
      ]);
      emit(
        {
          ok: true,
          platform: "ios",
          deviceId: udid,
          bridge: "ramulus-computer",
          targetId: target.id,
          action: "swipe",
          nx,
          ny,
          toNx,
          toNy,
        },
        json,
        [
          `[accept:mobile] Dragged iOS Simulator ${target.id} (${nx.toFixed(3)},${ny.toFixed(3)}) -> (${toNx.toFixed(3)},${toNy.toFixed(3)})`,
        ],
      );
      return;
    }

    if (sub === "type") {
      const text = parsed.positionals.join(" ");
      if (!text) throw new Error("Usage: pnpm accept:mobile type --platform ios <text>");
      runOuterComputerJson(outerCli, ["type", target.id, "--text", text]);
      emit(
        {
          ok: true,
          platform: "ios",
          deviceId: udid,
          bridge: "ramulus-computer",
          targetId: target.id,
          action: "type",
          length: text.length,
        },
        json,
        [`[accept:mobile] Typed ${text.length} chars into iOS Simulator ${target.id}`],
      );
      return;
    }

    const keyName = parsed.positionals[0];
    if (!keyName)
      throw new Error("Usage: pnpm accept:mobile key --platform ios <home|back|enter|escape|tab|delete|...>");
    const mapped = resolveIosComputerKey(keyName);
    if (mapped.kind === "hotkey") {
      runOuterComputerJson(outerCli, ["hotkey", target.id, "--keys", mapped.keys]);
    } else {
      runOuterComputerJson(outerCli, ["key", target.id, "--key", mapped.key]);
    }
    emit(
      {
        ok: true,
        platform: "ios",
        deviceId: udid,
        bridge: "ramulus-computer",
        targetId: target.id,
        action: "key",
        key: keyName,
        mapped,
      },
      json,
      [`[accept:mobile] Sent ${mapped.kind === "hotkey" ? mapped.keys : mapped.key} to iOS Simulator ${target.id}`],
    );
    return;
  }
  const adbBin = resolveAdbBin();
  if (!adbBin) throw new Error("`adb` binary not found.");
  const serial = resolveBootedAndroidSerial(adbBin, strFlag(parsed.flags, "device"));

  if (sub === "tap") {
    const [x, y] = parsed.positionals;
    if (!x || !y || !/^\d+$/.test(x) || !/^\d+$/.test(y)) {
      throw new Error("Usage: pnpm accept:mobile tap --platform android <x> <y>");
    }
    runCmd(adbBin, ["-s", serial, "shell", "input", "tap", x, y], { timeoutMs: 10_000 });
    emit({ ok: true, platform: "android", deviceId: serial, action: "tap", x: Number(x), y: Number(y) }, json, [
      `[accept:mobile] Tapped (${x}, ${y}) on ${serial}`,
    ]);
    return;
  }

  if (sub === "swipe") {
    const [x1, y1, x2, y2] = parsed.positionals;
    const dur = strFlag(parsed.flags, "duration") ?? "300";
    if (!x1 || !y1 || !x2 || !y2 || ![x1, y1, x2, y2, dur].every((v) => /^\d+$/.test(v))) {
      throw new Error("Usage: pnpm accept:mobile swipe --platform android <x1> <y1> <x2> <y2> [--duration 300]");
    }
    runCmd(adbBin, ["-s", serial, "shell", "input", "swipe", x1, y1, x2, y2, dur], { timeoutMs: 15_000 });
    emit({ ok: true, platform: "android", deviceId: serial, action: "swipe", durationMs: Number(dur) }, json, [
      `[accept:mobile] Swiped (${x1},${y1}) -> (${x2},${y2}) in ${dur}ms on ${serial}`,
    ]);
    return;
  }

  if (sub === "type") {
    const text = parsed.positionals.join(" ");
    if (!text) throw new Error("Usage: pnpm accept:mobile type --platform android <text>");
    runCmd(adbBin, ["-s", serial, "shell", "input", "text", escapeAdbInputText(text)], { timeoutMs: 10_000 });
    emit({ ok: true, platform: "android", deviceId: serial, action: "type", length: text.length }, json, [
      `[accept:mobile] Typed ${text.length} chars on ${serial}`,
    ]);
    return;
  }

  const keyName = parsed.positionals[0];
  if (!keyName) throw new Error("Usage: pnpm accept:mobile key --platform android <back|home|enter|escape|...>");
  const keycode = resolveAndroidKeycode(keyName);
  runCmd(adbBin, ["-s", serial, "shell", "input", "keyevent", keycode], { timeoutMs: 10_000 });
  emit({ ok: true, platform: "android", deviceId: serial, action: "key", key: keyName, keycode }, json, [
    `[accept:mobile] Sent ${keycode} on ${serial}`,
  ]);
}

async function cmdAppearance(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const mode = (parsed.positionals[0] ?? strFlag(parsed.flags, "mode"))?.trim().toLowerCase();
  if (mode !== "light" && mode !== "dark") {
    throw new Error("Usage: pnpm accept:mobile appearance --platform <android|ios> <light|dark>");
  }
  const requestedDevice = strFlag(parsed.flags, "device");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    runCmd(adbBin, ["-s", serial, "shell", "cmd", "uimode", "night", mode === "dark" ? "yes" : "no"], {
      timeoutMs: 10_000,
    });
    emit({ ok: true, platform: "android", deviceId: serial, appearance: mode }, json, [
      `[accept:mobile] Set Android appearance=${mode} on ${serial}`,
    ]);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  const udid = resolveBootedIosUdid(xcrunBin, requestedDevice);
  runCmd(xcrunBin, ["simctl", "ui", udid, "appearance", mode], { timeoutMs: 10_000 });
  emit({ ok: true, platform: "ios", deviceId: udid, appearance: mode }, json, [
    `[accept:mobile] Set iOS Simulator appearance=${mode} on ${udid}`,
  ]);
}

async function cmdFontScale(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const scaleRaw = parsed.positionals[0] ?? strFlag(parsed.flags, "scale");
  const scale = scaleRaw ? Number(scaleRaw) : Number.NaN;
  if (!Number.isFinite(scale) || scale < 0.5 || scale > 2.0) {
    throw new Error("Usage: pnpm accept:mobile font-scale --platform android <0.5..2.0> (e.g. 1.3 or 1.0)");
  }
  if (platform === "ios") {
    const xcrunBin = resolveXcrunBin();
    if (!xcrunBin) throw new Error("`xcrun` not found.");
    const udid = resolveBootedIosUdid(xcrunBin, strFlag(parsed.flags, "device"));
    const contentSize = scale >= 1.25 ? "extra-extra-large" : scale <= 0.9 ? "small" : "large";
    runCmd(xcrunBin, ["simctl", "ui", udid, "content_size", contentSize], { timeoutMs: 10_000 });
    emit({ ok: true, platform: "ios", deviceId: udid, contentSize }, json, [
      `[accept:mobile] Set iOS Dynamic Type content_size=${contentSize} on ${udid}`,
    ]);
    return;
  }
  const adbBin = resolveAdbBin();
  if (!adbBin) throw new Error("`adb` binary not found.");
  const serial = resolveBootedAndroidSerial(adbBin, strFlag(parsed.flags, "device"));
  runCmd(adbBin, ["-s", serial, "shell", "settings", "put", "system", "font_scale", String(scale)], {
    timeoutMs: 10_000,
  });
  emit({ ok: true, platform: "android", deviceId: serial, fontScale: scale }, json, [
    `[accept:mobile] Set Android font_scale=${scale} on ${serial}`,
  ]);
}

async function cmdLogs(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const linesCount = Math.max(10, Math.min(500, Number(strFlag(parsed.flags, "lines") ?? "80") || 80));
  const requestedDevice = strFlag(parsed.flags, "device");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    const raw = runCmd(adbBin, ["-s", serial, "logcat", "-d", "-t", String(linesCount * 4)], { timeoutMs: 15_000 });
    const filtered = raw
      .split(/\r?\n/)
      .filter((line) => /ramulus|capacitor|chromium|webview|console|AndroidRuntime/i.test(line))
      .slice(-linesCount);
    emit({ ok: true, platform: "android", deviceId: serial, lines: filtered }, json, filtered);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  const udid = resolveBootedIosUdid(xcrunBin, requestedDevice);
  const raw = runCmd(
    xcrunBin,
    [
      "simctl",
      "spawn",
      udid,
      "log",
      "show",
      "--style",
      "compact",
      "--last",
      "2m",
      "--predicate",
      'process == "App" OR subsystem CONTAINS "ramulus"',
    ],
    { timeoutMs: 20_000 },
  );
  const lines = raw.split(/\r?\n/).filter(Boolean).slice(-linesCount);
  emit({ ok: true, platform: "ios", deviceId: udid, lines }, json, lines);
}

async function cmdShutdown(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const platform = requirePlatform(parsed.flags);
  const requestedDevice = strFlag(parsed.flags, "device");

  if (platform === "android") {
    const adbBin = resolveAdbBin();
    if (!adbBin) throw new Error("`adb` binary not found.");
    const serial = resolveBootedAndroidSerial(adbBin, requestedDevice);
    spawnSync(adbBin, ["-s", serial, "reverse", "--remove-all"], { stdio: "ignore", timeout: 5_000 });
    if (serial.startsWith("emulator-")) {
      spawnSync(adbBin, ["-s", serial, "emu", "kill"], { stdio: "ignore", timeout: 10_000 });
    }
    emit({ ok: true, platform: "android", deviceId: serial, shutdown: serial.startsWith("emulator-") }, json, [
      `[accept:mobile] ${serial.startsWith("emulator-") ? "Shut down Android emulator" : "Cleared adb reverse on physical device"} ${serial}`,
    ]);
    return;
  }

  const xcrunBin = resolveXcrunBin();
  if (!xcrunBin) throw new Error("`xcrun` not found.");
  // CoreSimulator can take several minutes to drain after first launch on hosted macOS runners.
  // Share the same six-minute budget as CI boot across device lookup and shutdown.
  const timeoutMs = 6 * 60_000;
  const deadline = Date.now() + timeoutMs;
  const udid = resolveBootedIosUdid(xcrunBin, requestedDevice, timeoutMs);
  runCmd(xcrunBin, ["simctl", "shutdown", udid], { timeoutMs: Math.max(1, deadline - Date.now()) });
  emit({ ok: true, platform: "ios", deviceId: udid, shutdown: true }, json, [
    `[accept:mobile] Shut down iOS Simulator ${udid}`,
  ]);
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest);
  const json = boolFlag(parsed.flags, "json");

  if (!sub || sub === "--help" || sub === "-h" || sub === "help" || boolFlag(parsed.flags, "help")) {
    console.log(usage());
    return;
  }

  try {
    switch (sub) {
      case "doctor":
        await cmdDoctor(parsed);
        return;
      case "devices":
        await cmdDevices(parsed);
        return;
      case "boot":
        await cmdBoot(parsed);
        return;
      case "build":
        await cmdBuild(parsed);
        return;
      case "install":
        await cmdInstall(parsed);
        return;
      case "launch":
        await cmdLaunch(parsed);
        return;
      case "connect":
        await cmdConnect(parsed);
        return;
      case "open-url":
        await cmdOpenUrl(parsed);
        return;
      case "screenshot":
        await cmdScreenshot(parsed);
        return;
      case "ui-tree":
        await cmdUiTree(parsed);
        return;
      case "tap":
      case "swipe":
      case "type":
      case "key":
        await cmdMobileInput(sub, parsed);
        return;
      case "webview-eval":
        await cmdWebviewEval(parsed);
        return;
      case "webview-console":
        await cmdWebviewConsole(parsed);
        return;
      case "appearance":
        await cmdAppearance(parsed);
        return;
      case "font-scale":
        await cmdFontScale(parsed);
        return;
      case "logs":
        await cmdLogs(parsed);
        return;
      case "shutdown":
        await cmdShutdown(parsed);
        return;
      default:
        fail(`Unknown subcommand "${sub}". Run \`pnpm accept:mobile --help\`.`, json, 2);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), json, 1);
  }
}

if (import.meta.main) await main();
