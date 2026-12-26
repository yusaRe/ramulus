// The portable installer owns presentation and process startup. The local
// operator CLI remains the only path to Relay setup and device grants.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as wait } from "node:timers/promises";
import { parseCloudHostRoutes } from "../../../packages/core/src/cloud-account.ts";
import { RAMULUS_URLS } from "../../../packages/core/src/official-urls.ts";
import { encodeQrMatrix } from "../../../packages/workbench-ui/src/ui/qr-matrix.ts";
import { checkLinux, installPackages, installPlan } from "./linux-setup.mjs";

async function ask(question) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await input.question(question)).trim().toLowerCase();
  } finally {
    input.close();
  }
}

export function terminalQr(value, columns, rows) {
  if (!columns || !rows) return null;
  const { size, modules } = encodeQrMatrix(value);
  const width = size + 8;
  if (columns <= width || rows < Math.ceil(width / 2) + 2) return null;
  // When space permits, use only background colors. Even bitmap terminals
  // without Unicode block glyphs can render two columns per square module.
  if (columns > 2 * width && rows >= width + 2) {
    const lines = [];
    for (let y = -4; y < size + 4; y++) {
      let row = "\x1b[107m";
      let dark = false;
      for (let x = -4; x < size + 4; x++) {
        const next = !!modules[y]?.[x];
        if (next !== dark) row += next ? "\x1b[40m" : "\x1b[107m";
        row += "  ";
        dark = next;
      }
      lines.push(`${row}\x1b[0m`);
    }
    return lines.join("\n");
  }
  // Full block glyphs can leave thin gaps at line boundaries. A space
  // with a black background fills the complete cell even with font leading.
  const cells = [" ", "▀", "▄", "\x1b[40m \x1b[107m"];
  const lines = [];
  for (let y = -4; y < size + 4; y += 2) {
    let row = "";
    for (let x = -4; x < size + 4; x++) {
      row += cells[Number(!!modules[y]?.[x]) + 2 * Number(!!modules[y + 1]?.[x])];
    }
    lines.push(`\x1b[30;107m${row}\x1b[0m`);
  }
  return lines.join("\n");
}

async function connectedRelay(request, pause) {
  let state = request("relay")?.data;
  if (!state) return null;
  // Never replace a configured self-hosted endpoint. A lost response is
  // reconciled by reading state, never by replaying the write.
  if (state.relayMode === "off" && !state.relayConfigured && !state.relayUrl) {
    state = request("relay", "--provision", "--mode", "official")?.data ?? request("relay")?.data;
  }
  if (!state?.relayConfigured) return null;
  for (let attempt = 0; !state?.relay?.connected && attempt < 10; attempt++) {
    await pause(750);
    state = request("relay")?.data;
  }
  if (!state?.relay?.connected) return null;
  return state;
}

export async function deviceInvitation(request, role, pause = wait) {
  const roles = {
    owner: ["read", "operate", "computer", "admin", "dispatch"],
    coding: ["read", "operate", "dispatch"],
  };
  if (!Object.hasOwn(roles, role)) return null;
  const state = await connectedRelay(request, pause);
  if (!state) return null;
  const invite = request(
    "invite",
    role === "owner" ? "--full-access" : "--all-workspaces",
    ...roles[role].flatMap((capability) => ["--capability", capability]),
    "--relay",
  )?.data;
  if (!invite?.routes?.some((route) => route.kind === "relay") || !/^ramulus-invite:[\w-]+$/.test(invite.invitation))
    return null;
  const payload = invite.invitation.slice("ramulus-invite:".length);
  let link = `ramulus://invite#${payload}`;
  if (
    state.relayMode === "official" &&
    invite.routes.some((route) => route.kind === "relay" && route.origin === RAMULUS_URLS.cloudRelay)
  ) {
    const nightly = `${RAMULUS_URLS.webInviteNightly}#${payload}`;
    link = invite.webInviteUrl === nightly ? nightly : `${RAMULUS_URLS.webInvite}#${payload}`;
  } else if (invite.webInviteUrl && URL.canParse(invite.webInviteUrl)) {
    const web = new URL(invite.webInviteUrl);
    if (
      web.protocol === "https:" &&
      web.pathname.endsWith("/invite") &&
      !web.search &&
      web.hash === `#${payload}` &&
      !web.username &&
      !web.password
    )
      link = web.href;
  }
  return { link, fingerprint: invite.fingerprint, expiresAt: invite.expiresAt };
}

// The operator signs in on a private terminal. Keep the device code inside the CLI
// and verify the same local Host before offering any change to network access.
export async function connectAccount({ cloud, login, request, verified, t, command }, prompt = ask, pause = wait) {
  const initial = cloud("status");
  if (!initial?.data?.enabled || !initial.hostId) {
    console.error(t("Account access is unavailable. Check", "账号服务不可用，请检查"), command, "cli cloud status");
    return false;
  }
  if (!initial.data.bound) {
    console.log(
      t(
        "Open the link on your phone or computer. Sign in, compare the codes and approve the request. Keep this terminal open.",
        "请在手机或电脑上打开下面的链接，登录后核对两边的登录码并允许登录。请保持本终端开启。",
      ),
    );
    if (!login()) {
      console.error(
        t("Sign-in was not confirmed. To try again, run", "尚未确认登录成功。要重试请运行"),
        command,
        "connect",
      );
      return false;
    }
  }
  const bound = initial.data.bound ? initial : cloud("status");
  const sameAccount = (result) =>
    result?.hostId === initial.hostId &&
    result.data?.bound &&
    result.data.user?.id &&
    result.data.user.id === bound?.data?.user?.id;
  if (!sameAccount(bound) || !verified()) {
    console.error(t("Check the account on this computer with", "请检查这台电脑的账号"), command, "cli cloud status");
    return false;
  }
  const current = request("relay")?.data;
  const canEnable = current?.relayMode === "off" && !current.relayConfigured && !current.relayUrl;
  let wantsRelay = false;
  if (canEnable) {
    const answer = await prompt(
      t(
        "Allow access across networks via the official encrypted Relay? A free allowance applies. [y/N] ",
        "是否允许通过官方加密中继跨网络访问？含免费额度。[y/N] ",
      ),
    );
    wantsRelay = answer === "y" || answer === "yes";
    if (wantsRelay) {
      if (!sameAccount(cloud("status")) || !verified()) {
        console.error(t("The account or Host changed. Check", "账号或主机已变更，请检查"), command, "cli cloud status");
        return false;
      }
      console.log(t("Connecting to Relay…", "正在连接中继…"));
      if (!(await connectedRelay(request, pause))) {
        console.error(
          t("Signed in. Check Relay before connecting.", "已登录。中继尚未连通，请检查。"),
          command,
          "cli host relay",
        );
        return false;
      }
    }
  }
  const sync = cloud("sync");
  if (!sameAccount(sync) || sync.data.heartbeatFailure) {
    console.error(
      t("Signed in. Could not update the Host list. Retry with", "已登录，主机列表更新失败。请重试"),
      command,
      "cli cloud sync",
    );
    return false;
  }
  // Publication can lag behind a successful sync. Only retry the directory read.
  const expectRelay = wantsRelay || current?.relayConfigured;
  let entry;
  let routes = [];
  for (const delay of [0, 1200, 2500]) {
    if (delay) await pause(delay);
    const directory = cloud("hosts");
    if (directory?.hostId !== bound.hostId) {
      entry = null;
      break;
    }
    entry = directory.data?.hosts?.find((h) => h.hostId === bound.hostId);
    routes = parseCloudHostRoutes(entry?.routes ?? []);
    if (entry?.online && (!expectRelay || routes.some((route) => route.kind === "relay"))) break;
  }
  if (!entry?.online) {
    console.error(
      t("Signed in. This computer is not confirmed online. Check", "已登录，尚未确认这台电脑在线。请检查"),
      command,
      "cli cloud hosts",
    );
    return false;
  }
  const relay = routes.some((route) => route.kind === "relay") && (wantsRelay || current?.relay?.connected);
  const direct = routes.some((route) => route.kind !== "relay");
  if (!relay && (wantsRelay || (!direct && (expectRelay || !canEnable || entry.routes?.length)))) {
    console.error(
      t("Signed in. Remote access is not confirmed. Check", "已登录，尚未确认远程访问可用，请检查"),
      command,
      "cli host relay",
    );
    return false;
  }
  if (!routes.length) {
    console.log(
      t("Signed in for local use. For remote access, run", "已登录，目前仅限本机使用。需要远程连接时运行"),
      command,
      "connect",
    );
    return true;
  }
  console.log(
    t(
      "On your phone or tablet, sign in to the same Ramulus account. Open My Hosts and select Connect on this Linux computer.",
      "在手机或平板上登录同一 Ramulus 账号，打开「我的 Host」，在这台 Linux 电脑旁选择「连接」。",
    ),
  );
  if (!relay) console.log(t("Use the same LAN or configured private network.", "请使用同一局域网或已配置的私有网络。"));
  return true;
}

async function connect(options) {
  const { request, verified, t, command, port, localPair } = options;
  console.log(
    t(
      "\nChoose how to connect. Options 1 and 2 use the configured encrypted Relay or enable the official Relay. Both allow running commands as this user.",
      "\n选择连接方式。选 1 或 2 将使用已配置的加密中继，未配置时启用官方中继。两者均可用当前账户执行命令。",
    ),
  );
  console.log(
    t(
      "1  Personal device · all files, workspaces, Computer, Agent dispatch and administration",
      "1  本人设备 · 全部文件和工作区、Computer 控制、Agent 调度与管理权限",
    ),
  );
  console.log(
    t(
      "2  Coding · all current and future workspaces, operations and Agent dispatch",
      "2  开发设备 · 全部现有及未来工作区、操作和 Agent 调度",
    ),
  );
  console.log(
    t(
      "3  Local browser via SSH · local operator access, no new Relay registration",
      "3  通过 SSH 连接本地浏览器 · 本机操作员权限，不注册新中继",
    ),
  );
  console.log(
    t(
      "4  My Ramulus account · connect personal devices with the same account and full access",
      "4  我的 Ramulus 账号 · 在自己的设备上登录同一账号，获得完整访问权限",
    ),
  );
  const choice = await ask(t("Choose 1–4, or press Enter to skip > ", "选择 1–4，回车跳过 > "));
  if (!["1", "2", "3", "4"].includes(choice)) return null;
  if (!verified()) return false;
  if (choice === "4") return connectAccount(options);
  if (choice === "3") {
    const link = localPair();
    if (!link) return false;
    console.log(
      t(
        "Run on your client computer, then open the private one-time link.",
        "在自己的电脑上运行隧道命令，再打开一次性私密链接。",
      ),
    );
    console.log(`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:${port} user@server`);
    console.log(link);
    return true;
  }
  const invitation = await deviceInvitation(request, choice === "1" ? "owner" : "coding");
  if (!invitation) {
    console.error(
      t(
        "No confirmed Relay invitation. Check Relay status or choose SSH.",
        "未确认中继邀请。请检查中继状态，或选择 SSH。",
      ),
      command,
      "cli host relay",
    );
    return false;
  }
  console.log(
    t(
      "Private, single-use invitation. Verify the fingerprint before confirming.",
      "仅供本人使用的一次性邀请，请在确认配对前核对指纹。",
    ),
  );
  console.log(
    invitation.fingerprint,
    "·",
    t("Expires", "到期时间"),
    new Date(invitation.expiresAt).toLocaleString(t("en", "zh-CN")),
  );
  console.log(
    t(
      "Paste into Pair a computer on Desktop or Mobile, or open an HTTPS link in your browser.",
      "粘贴到桌面端或手机端的「配对电脑」，也可用浏览器打开 HTTPS 链接。",
    ),
  );
  console.log(invitation.link);
  try {
    const qr = terminalQr(invitation.link, process.stdout.columns, process.stdout.rows);
    if (qr) console.log(qr);
  } catch {
    // Long multi-route invitations can exceed the QR capacity. The link still works.
  }
  return true;
}

function systemctl(...args) {
  const result = spawnSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8", timeout: 15000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function serviceUnit(template, bin, desktop) {
  const start = `ExecStart=%h/.local/opt/${bin}/${bin} serve`;
  if (!template.includes(`\n${start}\n`)) throw new Error("Unexpected service template");
  return template.replace(
    start,
    desktop ? `${start} --virtual-desktop` : `Environment=RAMULUS_COMPUTER_AUTOSTART=0\n${start}`,
  );
}

async function enableService({ root, identity, home, port, t }, desktop) {
  const name = `${identity.bin}.service`;
  const config = join(homedir(), ".config", "systemd", "user");
  const file = join(config, name);
  if (
    root !== join(homedir(), ".local", "opt", identity.bin) ||
    port !== identity.port ||
    home !== join(homedir(), identity.profile, port) ||
    process.env.XDG_CONFIG_HOME ||
    existsSync(file) ||
    systemctl("is-active", "default.target") !== "active" ||
    systemctl("show", name, "--property=LoadState", "--value") !== "not-found"
  )
    return false;
  const answer = await ask(
    t("Start at login with your systemd user service? [y/N] ", "启用 systemd 用户服务，登录时自动启动？[y/N] "),
  );
  if (answer !== "y" && answer !== "yes") return false;
  mkdirSync(config, { recursive: true, mode: 0o700 });
  writeFileSync(file, serviceUnit(readFileSync(join(root, name), "utf8"), identity.bin, desktop), {
    flag: "wx",
    mode: 0o600,
  });
  if (systemctl("daemon-reload") === null || systemctl("enable", "--now", name) === null) {
    console.error(`systemctl --user status ${name}`);
    throw new Error("Service setup failed");
  }
  console.log(
    t(
      "User service enabled. Running after logout depends on the server's linger policy.",
      "用户服务已启用。退出登录后能否继续运行取决于服务器的 linger 策略。",
    ),
  );
  return true;
}

// This is a recommendation for machines with little headroom, not a launch limit.
export function defaultProfile(availableBytes) {
  return availableBytes < 1024 ** 3 ? "2" : "1";
}

async function prepare({ root, env, t }) {
  const preferred = defaultProfile(process.availableMemory());
  if (preferred === "2") {
    console.log(
      t(
        "Less than 1 GiB of memory is available. We recommend the development server.",
        "当前可用内存不足 1 GiB，推荐使用开发服务器。",
      ),
    );
  }
  console.log(
    t(
      "\n1  Workstation · virtual desktop, Browser, FFmpeg and Chinese fonts",
      "\n1  完整工作站 · 虚拟桌面、浏览器、FFmpeg 和中文字体",
    ),
  );
  console.log(
    t(
      "2  Development server · projects, terminal and Agents, no desktop packages",
      "2  开发服务器 · 项目、终端和 Agent，无需桌面组件",
    ),
  );
  console.log(
    t(
      "On Debian and Ubuntu, setup requests missing packages through apt. Run the Host as your regular user.",
      "Debian 和 Ubuntu 将通过 apt 请求安装缺少的依赖。请使用普通用户运行 Host。",
    ),
  );
  const answer = await ask(t(`Choose 1 or 2 [${preferred}], q to quit > `, `选择 1 或 2 [${preferred}]，q 退出 > `));
  if (!["", "1", "2"].includes(answer)) return null;
  const desktop = (answer || preferred) === "1";
  const inspect = () => checkLinux(root, env, desktop);
  let state = inspect();
  const packages = installPlan({ ...state, target: desktop ? "workstation" : "server" }, desktop);
  if (packages.length) {
    console.log("apt-get install --no-install-recommends", ...packages);
    installPackages(packages, env, t);
    // A package manager can succeed for some components before a later package fails.
    state = inspect();
  }
  if (!state.git) console.error(t("Install Git to use repositories.", "请安装 Git 以使用代码仓库。"));
  if (!desktop) return false;
  if (!state.virtualDesktop) {
    console.error(t("Desktop unavailable. Run setup for details.", "桌面未就绪，请运行 setup 查看缺少的依赖。"));
    return (await ask(t("Continue as a development server? [y/N] ", "继续以开发服务器模式运行？[y/N] "))) === "y"
      ? false
      : null;
  }
  if (!state.browser && state.distro === "ubuntu" && existsSync("/usr/bin/snap") && existsSync("/run/snapd.socket")) {
    if (
      (await ask(
        t(
          "Install Chromium using sudo snap install chromium? [y/N] ",
          "运行 sudo snap install chromium 安装 Chromium？[y/N] ",
        ),
      )) === "y"
    ) {
      spawnSync("/usr/bin/sudo", ["/usr/bin/snap", "install", "chromium"], { stdio: "inherit" });
      state = inspect();
    }
  }
  if (!state.chineseFonts)
    console.error(
      t(
        "No Chinese font detected. Install a font such as Noto Sans CJK for Chinese text.",
        "未检测到中文字体。请安装 Noto Sans CJK 等字体以显示中文。",
      ),
    );
  if (!state.ffmpeg)
    console.error(
      t(
        "FFmpeg is missing. Browser video will use the fallback stream.",
        "未找到 FFmpeg，浏览器视频将使用备用传输方式。",
      ),
    );
  if (!state.browser)
    console.error(
      t(
        "Browser needs Chrome or Chromium. Install it and run cli browser status.",
        "Browser 需要 Chrome 或 Chromium。安装后请运行 cli browser status。",
      ),
    );
  return desktop;
}

export async function onboard(options) {
  const { root, mode, request, t, command, port, verified } = options;
  let child;
  let stopped;
  const stop = () => child?.kill("SIGTERM");
  try {
    const status = request("status");
    if (!verified(status)) {
      if (
        mode === "connect" ||
        !["absent", "closed"].includes(status?.state) ||
        status.connection !== "unreachable" ||
        status.startup === "suppressed" ||
        status.operation
      ) {
        console.error(t("Check the Host and port first.", "请先检查 Host 和端口。"), command, "doctor");
        return 1;
      }
      const desktop = await prepare(options);
      if (desktop === null) return 1;
      if (!(await enableService(options, desktop))) {
        console.log(
          t(
            "Running in the foreground. Keep this terminal open. Stop with Ctrl+C.",
            "前台运行中，请保留此终端。按 Ctrl+C 停止。",
          ),
        );
        child = spawn(
          process.execPath,
          [join(root, "start.mjs"), "--port", port, "serve", ...(desktop ? ["--virtual-desktop"] : [])],
          {
            stdio: ["ignore", "ignore", "inherit"],
            env: desktop ? process.env : { ...process.env, RAMULUS_COMPUTER_AUTOSTART: "0" },
          },
        );
        stopped = new Promise((done, reject) => {
          child.once("exit", (code, signal) => done(code ?? (signal === "SIGINT" ? 130 : 1)));
          child.once("error", reject);
        });
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      }
      const deadline = Date.now() + 60000;
      while (!verified()) {
        if (Date.now() >= deadline || child?.exitCode != null || child?.signalCode) {
          console.error(t("Host startup could not be confirmed.", "无法确认 Host 启动成功。"), command, "doctor");
          return 1;
        }
        await wait(400);
      }
    }
    console.log(t("Host ready", "Host 已就绪"), `http://127.0.0.1:${port}`);
    let paired;
    do {
      paired = await connect(options);
    } while (
      paired !== null &&
      (await ask(
        paired
          ? t("Choose another connection method? [y/N] ", "继续选择其他连接方式？[y/N] ")
          : t("Choose a connection method again? [y/N] ", "重新选择连接方式？[y/N] "),
      )) === "y"
    );
    console.log(t("Connection options", "连接选项"), command, "connect");
    return stopped ? await stopped : paired === false ? 1 : 0;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    if (child?.exitCode === null && !child.signalCode) stop();
  }
}
