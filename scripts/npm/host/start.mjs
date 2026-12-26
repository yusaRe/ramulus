#!/usr/bin/env node
import { spawnSync } from "node:child_process";
// This file ships beside the already-bundled Host and CLI, with no repository dependencies.
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function locale(env) {
  const explicit = env.RAMULUS_LOCALE;
  const selected = explicit && explicit !== "system" ? explicit : env.LC_ALL || env.LC_MESSAGES || env.LANG;
  return /^(?:zh|yue)(?:[-_.]|$)/i.test(selected ?? Intl.DateTimeFormat().resolvedOptions().locale);
}

export function target({ platform, arch, report } = process) {
  if (!["darwin", "win32", "linux"].includes(platform) || !["arm64", "x64"].includes(arch)) return null;
  const libc = platform === "linux" ? (report.getReport().header.glibcVersionRuntime ? "glibc" : "musl") : null;
  const suffix = libc === "glibc" ? "-gnu" : libc === "musl" ? "-musl" : "";
  return {
    name: `@ramulus-ai/host-${platform}-${arch}${suffix}`,
    os: [platform],
    cpu: [arch],
    ...(libc ? { libc: [libc] } : {}),
  };
}

export function headless(env, platform = process.platform) {
  return Boolean(
    env.SSH_CONNECTION ||
      env.SSH_TTY ||
      env.SSH_CLIENT ||
      (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY),
  );
}

export function connectionHint(bin, port, env, t) {
  const command = [bin, ...(port === "14317" ? [] : ["--port", port]), "pair"].join(" ");
  const hint = `${t("Pair a trusted browser from another terminal:", "在另一终端配对可信浏览器：")} ${command}`;
  if (!headless(env)) return hint;
  const tunnel = `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:${port} user@server`;
  return [
    t(
      "On your computer, replace user@server with your SSH destination:",
      "在自己的电脑上将 user@server 换成 SSH 目标：",
    ),
    tunnel,
    `${t("On the server, for the first connection only:", "首次连接时，在服务器的另一终端执行：")} ${command}`,
    `${t("Reconnect with the same tunnel and browser:", "之后用同一隧道和浏览器访问：")} http://127.0.0.1:${port}`,
  ].join("\n");
}

export function pairingLink(result, origin) {
  const prefix = `${origin}/pair#`;
  return result?.data?.urls?.find(
    (item) => typeof item === "string" && item.startsWith(prefix) && /^[\w-]+$/.test(item.slice(prefix.length)),
  );
}

export function standaloneIdentity(version = "") {
  return /-nightly\.\d+$/.test(version)
    ? { bin: "ramulus-host-nightly", profile: ".ramulus-host-nightly", port: "24317" }
    : { bin: "ramulus-host", profile: ".ramulus-host-preview", port: "14317" };
}

export function parseCommand(argv, env, version) {
  const rest = argv.slice();
  let port = env.RAMULUS_NPM_PORT ?? standaloneIdentity(version).port;
  if (rest[0] === "--port") port = rest.splice(0, 2)[1];
  const mode = rest.shift() ?? "serve";
  if (argv[0] === "serve" && rest[0] === "--port") port = rest.splice(0, 2)[1];
  if (!/^[1-9]\d{3,4}$/.test(port) || +port < 1024 || +port > 65535 || ["4317", "24784"].includes(port)) return null;
  if (mode === "patches" && rest.length === 1 && ["on", "off", "status"].includes(rest[0])) return { mode, port, rest };
  if (mode === "serve" && rest.length === 1 && rest[0] === "--virtual-desktop") return { mode, port, rest };
  if ((mode === "onboard" || mode === "connect") && !rest.length) return { mode, port, rest };
  if (mode === "setup") {
    if (
      new Set(rest).size !== rest.length ||
      rest.some((flag) => !["--browser", "--wlroots", "--json", "--install"].includes(flag)) ||
      (rest.includes("--json") && rest.includes("--install"))
    )
      return null;
    return { mode, port, rest };
  }
  if (mode === "status" || mode === "doctor") {
    if (rest.length && !(rest.length === 1 && rest[0] === "--json")) return null;
    return { mode: "cli", port, rest: ["host", mode, ...rest] };
  }
  if (!(mode === "cli" ? rest.length > 0 : (mode === "serve" || mode === "pair") && rest.length === 0)) return null;
  return { mode, port, rest };
}

function invalidProfile() {
  return new Error(
    locale(process.env)
      ? "请使用与两个桌面版和 Ramulus 工作区分开的私有绝对 Host 目录。"
      : "Use a private, absolute Host directory separate from both Desktop installations and Ramulus workspaces.",
  );
}

function privateDirectory(dir, create) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    throw invalidProfile();
  }
}

/** Only the local operator can change this choice. Older installations stay off. */
export function servicePatches(home, action) {
  const dir = join(home, "host-service");
  const path = join(dir, "patches.json");
  if (action === "seed" && (existsSync(join(home, "host", "host.db")) || existsSync(dir))) return;
  if (!["on", "off", "status", "seed"].includes(action)) throw new Error("patches on|off|status");
  if (action === "status" && !existsSync(dir)) return false;
  privateDirectory(dir, action !== "status");
  if (action === "status") return existsSync(path) && JSON.parse(readFileSync(path, "utf8")).enabled === true;
  const enabled = action !== "off";
  const file = action === "seed" ? path : join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(file, JSON.stringify({ enabled }), { mode: 0o600, flag: "wx" });
    if (file !== path) renameSync(file, path);
    return enabled;
  } catch (error) {
    if (file === path && error.code === "EEXIST") return;
    if (file !== path) rmSync(file, { force: true });
    throw error;
  }
}

function comparisonPath(path) {
  let cursor = resolve(path);
  const suffix = [];
  for (;;) {
    try {
      const canonical = resolve(realpathSync(cursor), ...suffix);
      return process.platform === "win32" || process.platform === "darwin" ? canonical.toLowerCase() : canonical;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      try {
        if (lstatSync(cursor).isSymbolicLink()) throw invalidProfile();
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      const parent = dirname(cursor);
      if (parent === cursor) throw invalidProfile();
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function containsPath(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathsOverlap(a, b) {
  return containsPath(a, b) || containsPath(b, a);
}

export function resolveBuildSha(value, version) {
  if (value === undefined || value === "") {
    if (/-nightly\.\d+$/.test(version)) throw new Error("Nightly Host package requires RAMULUS_BUILD_SHA");
    return undefined;
  }
  if (typeof value !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)) {
    throw new Error("RAMULUS_BUILD_SHA must be a full lower-case Git SHA");
  }
  return value;
}

export function resolveProfile(user, configured, port, create, version) {
  const identity = standaloneIdentity(version);
  const base = join(user, identity.profile);
  const other = identity.profile === ".ramulus-host-preview" ? ".ramulus-host-nightly" : ".ramulus-host-preview";
  const home = configured?.trim() || join(base, port);
  if (!isAbsolute(home)) throw invalidProfile();
  const canonicalHome = comparisonPath(home);
  const canonicalUser = comparisonPath(user);
  const protectedHomes = [".ramulus", ".ramulus-nightly", "Ramulus", other].map((name) =>
    comparisonPath(join(user, name)),
  );
  if (
    containsPath(canonicalHome, canonicalUser) ||
    protectedHomes.some((protectedHome) => pathsOverlap(canonicalHome, protectedHome))
  ) {
    throw invalidProfile();
  }
  if (resolve(home) === resolve(base, port)) privateDirectory(base, create);
  privateDirectory(home, create);
  return resolve(home);
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function computerEnv(root, env, platform = process.platform) {
  const off = { RAMULUS_COMPUTER_AUTOSTART: "0" };
  if (platform !== "linux") return off;
  const custom = env.RAMULUS_COMPUTER_BIN?.trim();
  const browser = env.RAMULUS_BROWSER_BIN?.trim();
  const driver = custom || join(root, "bin", "ramulus-computer");
  // Never target an SSH-forwarded X server (e.g. localhost:10.0) by default.
  const x11 = /^(?:unix)?:\d+(?:\.\d+)?$/.test(env.DISPLAY ?? "");
  const wayland = env.RAMULUS_COMPUTER_ENABLE_WAYLAND === "1";
  const graphical = x11 || (wayland && !!env.WAYLAND_DISPLAY?.trim());
  const installed = isAbsolute(driver) && executable(driver);
  return {
    ...(installed && custom ? { RAMULUS_COMPUTER_BIN: driver } : {}),
    ...(browser && isAbsolute(browser) ? { RAMULUS_BROWSER_BIN: browser } : {}),
    ...(wayland ? { RAMULUS_COMPUTER_ENABLE_WAYLAND: "1" } : {}),
    RAMULUS_COMPUTER_AUTOSTART: installed && graphical && env.RAMULUS_COMPUTER_AUTOSTART !== "0" ? "1" : "0",
  };
}

export function runtimeEnv(root, home, port, env, releaseVersion, buildSha) {
  const safe = Object.fromEntries(Object.entries(env).filter(([key]) => !/^RAMULUS_/i.test(key)));
  return {
    ...safe,
    ...(process.platform === "win32" && !env.SHELL ? { SHELL: "cmd.exe" } : {}),
    ...(env.RAMULUS_LOCALE ? { RAMULUS_LOCALE: env.RAMULUS_LOCALE } : {}),
    ...computerEnv(root, env),
    ...(releaseVersion ? { RAMULUS_RELEASE_VERSION: releaseVersion } : {}),
    ...(buildSha ? { RAMULUS_BUILD_SHA: buildSha } : {}),
    RAMULUS_HOME: home,
    RAMULUS_SPACES_DIR: join(home, "spaces"),
    RAMULUS_HOST_LISTEN: "127.0.0.1",
    RAMULUS_HOST_PORT: port,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    RAMULUS_BUILTINS_DIR: join(root, "builtins"),
    RAMULUS_BUNDLED_RUNTIMES_DIR: join(root, "runtimes"),
    RAMULUS_WEB_DIST: join(root, "host/web"),
    RAMULUS_SKIP_SHELL_ENV: "1",
  };
}

function query(cli, command, args = [], env = process.env, family = "host") {
  const result = spawnSync(process.execPath, [cli, family, command, ...args, "--json"], {
    env,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function fail(message, code = 2) {
  console.error(message);
  process.exitCode = code;
}

async function main() {
  const t = locale(process.env) ? (_, cn) => cn : (en) => en;
  const args = process.argv.slice(2);
  if (process.env.RAMULUS_AGENT_TOKEN || process.env.RAMULUS_AGENT_ID) {
    return fail(
      t(
        "Run this from your own terminal outside a Ramulus Agent session.",
        "请从 Ramulus Agent 会话外的个人终端运行。",
      ),
      3,
    );
  }
  const root = import.meta.dirname;
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const identity = standaloneIdentity(manifest.version);
  const usage = `${identity.bin} [--port ${identity.port}] [onboard | connect | serve [--virtual-desktop] | setup [--browser] [--wlroots] [--install | --json] | pair | status | doctor | patches on|off|status | cli <args...>]`;
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(usage);
    if (process.platform === "linux") {
      console.log(
        t(
          "onboard guides installation and pairing. Use connect for each additional device.",
          "onboard 引导安装和首次配对。添加其他设备时运行 connect。",
        ),
      );
      console.log(
        t(
          "On Linux, setup checks desktop dependencies. Add --install to install packages or serve --virtual-desktop to run a headless X11 desktop.",
          "Linux 服务器可用 setup 检查桌面依赖，追加 --install 安装。用 serve --virtual-desktop 启动独立的 X11 桌面。",
        ),
      );
    }
    console.log(
      t(
        `Start in the foreground. Use ${identity.bin} pair in another terminal to open the Web app. Stop with Ctrl+C.`,
        `默认前台运行。在另一个终端执行 ${identity.bin} pair 获取浏览器配对链接。按 Ctrl+C 停止。`,
      ),
    );
    return;
  }
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (major !== 24 || minor < 22 || (minor === 22 && patch < 2)) {
    return fail(t("Use Node 24.x from 24.22.2.", "请使用 24.22.2 或更高的 24.x 系列 Node。"));
  }
  if (target()?.name !== manifest.name)
    return fail(t("Use a Host build for this platform.", "请安装对应平台的 Host。"));
  let buildSha;
  try {
    buildSha = resolveBuildSha(manifest.buildSha, manifest.version);
  } catch {
    return fail(t("Invalid Host build metadata.", "Host 构建信息无效。"));
  }
  const cmd = parseCommand(args, process.env, manifest.version);
  if (!cmd) return fail(usage);
  const { mode, rest, port } = cmd;
  if (mode === "setup") {
    if (process.platform !== "linux" || !existsSync(join(root, "linux-setup.mjs"))) {
      return fail(t("Use a Linux Host with bundled Computer.", "请使用内置 Computer 的 Linux Host。"));
    }
    const { setupLinux } = await import("./linux-setup.mjs");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^RAMULUS_/i.test(key) || ["RAMULUS_COMPUTER_BIN", "RAMULUS_BROWSER_BIN"].includes(key),
      ),
    );
    process.exitCode = setupLinux(root, rest, env, t);
    return;
  }
  const interactive = mode === "onboard" || mode === "connect";
  if (
    interactive &&
    (process.platform !== "linux" ||
      !existsSync(join(root, "linux-onboard.mjs")) ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY ||
      !process.stderr.isTTY ||
      process.getuid() === 0)
  ) {
    return fail(t("Use a regular user's private terminal on Linux.", "请在 Linux 上使用普通用户的私密终端。"));
  }
  let home;
  try {
    home = resolveProfile(
      homedir(),
      process.env.RAMULUS_HOME?.trim(),
      port,
      mode === "serve" || mode === "onboard",
      manifest.version,
    );
  } catch (error) {
    if (error.code === "ENOENT") return fail(t("Start this Host first.", "请先启动对应的 Host。"), 1);
    return fail(invalidProfile().message);
  }
  if (mode === "patches") return console.log(servicePatches(home, rest[0]) ? "on" : "off");
  const portable = existsSync(join(root, identity.bin));
  const bin = portable ? `./${identity.bin}` : identity.bin;
  let env = runtimeEnv(root, home, port, process.env, manifest.version, buildSha);
  if (interactive) {
    const { onboard } = await import("./linux-onboard.mjs");
    const cli = join(root, "cli/main.mjs");
    const request = (cmd, ...args) => query(cli, cmd, args, env);
    const verified = (state = request("status")) =>
      state?.connection === "connected" && state.home === home && state.baseUrl === env.RAMULUS_HOST_URL;
    const executable = portable ? join(root, identity.bin) : "ramulus-ai";
    const command = [executable, ...(identity.port === port ? [] : ["--port", port])].join(" ");
    try {
      process.exitCode = await onboard({
        root,
        mode,
        port,
        home,
        identity,
        env,
        request,
        verified,
        t,
        command,
        cloud: (cmd) => query(cli, cmd, ["--host", "local"], env, "cloud"),
        login: () =>
          spawnSync(process.execPath, [cli, "cloud", "login", "--host", "local"], {
            env,
            stdio: "inherit",
            timeout: 330000,
          }).status === 0,
        localPair: () => pairingLink(request("pair"), env.RAMULUS_HOST_URL),
      });
    } catch {
      return fail(
        t(
          "Setup interrupted. Check the Host and user service before retrying.",
          "配置中断。重试前请检查 Host 和用户服务。",
        ),
        1,
      );
    }
    return;
  }
  const virtual = mode === "serve" && rest[0] === "--virtual-desktop";
  const connectionEnv = env;
  if (virtual) {
    if (process.platform !== "linux" || !existsSync(join(root, "virtual-desktop.mjs"))) {
      return fail(t("Use a Linux Host with bundled Computer.", "请使用内置 Computer 的 Linux Host。"));
    }
    if (process.env.RAMULUS_COMPUTER_AUTOSTART === "0") {
      return fail(t("Unset RAMULUS_COMPUTER_AUTOSTART=0 first.", "请先取消 RAMULUS_COMPUTER_AUTOSTART=0。"));
    }
    const driver = process.env.RAMULUS_COMPUTER_BIN?.trim() || join(root, "bin", "ramulus-computer");
    if (!isAbsolute(driver) || spawnSync(driver, ["--version"], { env, timeout: 5000, stdio: "ignore" }).status !== 0) {
      return fail(
        t(
          "Run setup to check the Computer executable and Linux libraries.",
          "请运行 setup 检查 Computer 可执行文件及 Linux 依赖库。",
        ),
      );
    }
    const { virtualDesktop } = await import("./virtual-desktop.mjs");
    try {
      env = await virtualDesktop(env, t);
      env.RAMULUS_COMPUTER_AUTOSTART = "1";
    } catch (error) {
      return fail(error.message, 1);
    }
  }
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
  Object.assign(process.env, env);
  if (mode === "serve") {
    if (portable) process.env.RAMULUS_PORTABLE_HOST = "1";
    process.argv = [process.execPath, join(root, "host/main.mjs")];
    try {
      await import("./host/main.mjs");
    } catch (error) {
      if (error.code === "EADDRINUSE")
        return fail(t("Port in use. Choose another port with --port.", "端口已占用，请使用 --port 更换端口。"), 1);
      throw error;
    }
    if (process.platform === "linux" && existsSync(join(root, "linux-onboard.mjs"))) {
      console.log(
        t(
          "Sign in to your Ramulus account or pair a device in another private terminal",
          "要登录 Ramulus 账号或配对设备，请在另一个私密终端运行",
        ),
        bin,
        "--port",
        port,
        "connect",
      );
    }
    console.log(connectionHint(bin, port, connectionEnv, t));
    if (virtual) {
      console.error(
        t(
          "Virtual desktop started. In Computer, select the display to use the terminal and desktop apps.",
          "虚拟桌面已启动。请在 Computer 中选择显示器，操作终端和桌面应用。",
        ),
      );
    } else if (
      process.platform === "linux" &&
      env.RAMULUS_COMPUTER_AUTOSTART === "0" &&
      existsSync(join(root, "virtual-desktop.mjs"))
    ) {
      console.error(
        t(
          "Computer is off. Start in a local graphical session or use serve --virtual-desktop on a headless server.",
          "Computer 未启动。请在本地图形会话中启动，或在无头服务器上使用 serve --virtual-desktop。",
        ),
      );
    }
    return;
  }
  const cli = join(root, "cli/main.mjs");
  // Check the existing Host's nonce proof without sending the operator token to a foreign listener.
  const localOnly =
    rest[0] === "host" &&
    ["doctor", "status", "review", "apply", "restart", "recover", "original", "compact-db"].includes(rest[1]);
  if (!localOnly && !["version", "--help", "-h"].includes(rest[0])) {
    const status = query(cli, "status");
    if (status?.connection !== "connected" || status.baseUrl !== env.RAMULUS_HOST_URL) {
      return fail(
        t("Cannot verify this Host. Check the profile and port.", "无法验证 Host，请检查数据目录和端口。"),
        1,
      );
    }
  }
  if (mode === "cli") {
    process.argv = [process.execPath, cli, ...rest];
    await import("./cli/main.mjs");
    return;
  }
  const link = pairingLink(query(cli, "pair"), env.RAMULUS_HOST_URL);
  if (!link) return fail(t("Cannot pair. Check the Host and port.", "无法配对，请检查 Host 及端口。"), 1);
  console.error(t("Private one-time link. Open only in your own browser.", "一次性私密链接，仅限本人浏览器打开。"));
  console.log(link);
}

if (import.meta.main) await main();
