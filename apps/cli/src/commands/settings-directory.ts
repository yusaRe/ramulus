import { agentPreferenceOperation, type PreferenceOperation, preferenceIndex } from "@ramulus/core";

// Page-only entries never imply a writable CLI option. Keep this index in sync with SETTING_ITEMS.
const pages: Record<string, string[]> = {
  general: ["general.fullscreen", "general.installWebApp", "general.desktop", "general.worktreeDiscovery"],
  permissions: [
    "general.composerMemory",
    "general.defaultExec",
    "perm.presetSection",
    "perm.defaultMode",
    "perm.projectScope",
    "perm.autoDispatchPeers",
    "perm.fullConfirm",
    "perm.memoryMode",
    "perm.rememberFull",
    "perm.rememberConv",
    "perm.rememberedWorkspaces",
    "perm.plansDefault",
    "perm.companionDefault",
    "perm.executorsTitle",
    "host.autoResume",
  ],
  notifications: ["general.notifyQuietHours", "notifications.mobilePush", "notifications.cloudPush"],
  account: ["account.ramulus", "account.linkedProviders", "account.sessions"],
  data: [
    "data.cloudSync",
    "data.encryptedShares",
    "data.settingsControl",
    "general.sync",
    "general.backupExport",
    "general.backupImport",
    "general.resetAll",
    "general.importChats",
    "general.encryptedBackup",
    "system.backupSchedule",
  ],
  voice: ["voice.stt", "voice.terms", "voice.models", "voice.tts"],
  usage: ["usage.quotas", "usage.daily", "usage.breakdown", "usage.budget"],
  appearance: ["appearance.customThemes"],
  typography: ["typo.presets"],
  editor: [
    "browser.searchEngine",
    "browser.defaultZoom",
    "browser.defaultAppearance",
    "browser.discoverLocal",
    "browser.autoCopyOnGrab",
    "browser.profileData",
  ],
  keys: ["keys.preset", "keys.terminal"],
  providers: ["providers.native", "providers.vault", "providers.profiles", "providers.accounts"],
  host: ["host.service", "host.connections"],
  computer: [
    "host.computer",
    "host.computer.isolation",
    "host.computer.streaming",
    "host.computer.mobile",
    "host.computer.safety",
    "host.computer.blocklist",
    "host.computer.live",
    "host.computer.cursor",
    "host.computer.advanced",
  ],
  system: [
    "host.diagCmd",
    "system.cli",
    "system.checks",
    "system.runtimes",
    "system.mirror",
    "system.env",
    "system.diagnostics",
  ],
  systemPermissions: [
    "sysPerm.microphone",
    "sysPerm.camera",
    "sysPerm.screen_recording",
    "sysPerm.accessibility",
    "sysPerm.full_disk_access",
    "sysPerm.automation",
    "sysPerm.local_network",
    "sysPerm.notifications",
  ],
  peers: ["peers.cmd"],
  about: [
    "about.version",
    "about.updates",
    "about.changelog",
    "about.website",
    "about.docs",
    "about.cloud",
    "about.webApp",
    "about.source",
    "about.legal",
  ],
};
const routes: Record<string, string> = {
  "account.linkedProviders": `settings manage --input '{"kind":"identities"}'`,
  "account.sessions": `settings manage --input '{"kind":"sessions"}'`,
  "notifications.cloudPush": `settings manage --input '{"kind":"subscriptions"}'`,
  "general.installWebApp": `settings manage --input '{"kind":"install-web"}'`,
  "data.encryptedShares": `settings manage --input '{"kind":"shares"}'`,
  "data.cloudSync": `settings manage --input '{"kind":"cloud-sync"}'`,
  "notifications.mobilePush": "settings mobile-push",
  "browser.profileData": `settings manage --input '{"kind":"client-status"}'`,
  "general.fullscreen": `settings manage --input '{"kind":"client-status"}'`,
  "account.ramulus": `settings manage --input '{"kind":"account-status"}'`,
  "general.backupExport": `settings manage --input '{"kind":"export-preferences"}'`,
  "general.backupImport": "settings manage --input <import-preferences.json>",
  "general.resetAll": `settings manage --input '{"kind":"reset-preferences"}'`,
  "general.sync": `settings manage --input '{"kind":"sync"}'`,
  "appearance.customThemes": `settings manage --input '{"kind":"themes"}'`,
  "typo.presets": "settings actions --search typography",
  "general.desktop": "settings list --group desktop",
  "general.notifyQuietHours": "settings list --group notifications",
  "system.checks": "settings doctor",
  "system.runtimes": "settings doctor",
  "system.env": "settings doctor",
  "system.diagnostics": "settings doctor",
  "system.mirror": "settings runtime install --help",
  "about.updates": `settings manage --input '{"kind":"updates","action":"status"}'`,
  "general.importChats": "settings import-chats --help",
  "general.encryptedBackup": "settings backup export --help",
  "system.backupSchedule": "settings backup schedule",
  "general.worktreeDiscovery": "worktree discovery-config",
  "general.composerMemory": "agent defaults",
  "general.defaultExec": "agent defaults",
  "host.autoResume": "settings auto-resume",
  "host.service": "host status",
  "host.connections": "host list",
  "host.diagCmd": "host doctor",
  "providers.native": "executors accounts",
  "providers.vault": "vault list",
  "providers.profiles": "executors profiles",
  "providers.accounts": "executors pools",
  "voice.terms": "voice terms",
  "usage.budget": "usage budget",
  "system.cli": "host cli",
  "peers.cmd": "host peer list",
  "about.version": "version",
  "about.website": "settings about",
  "about.docs": "settings about",
  "about.cloud": "settings about",
  "about.source": "settings about",
  "about.webApp": "settings about",
  "about.legal": "settings about",
  "about.changelog": "settings about",
};
export const relatedActions: Partial<Record<string, PreferenceOperation["kind"][]>> = {
  "appearance.rail": ["rail"],
  "general.sidebarGroup": ["sidebar"],
  "browser.profileData": ["client-status", "clear-history"],
  "general.fullscreen": ["client-status", "fullscreen"],
  "general.installWebApp": ["client-status", "install-web"],
  "account.ramulus": ["account-status", "sign-in"],
  "account.linkedProviders": ["identities", "link", "unlink"],
  "account.sessions": ["sessions", "revoke-session"],
  "notifications.cloudPush": ["subscriptions", "push-enable", "push-test", "unsubscribe", "email"],
  "data.cloudSync": ["cloud-sync", "cloud-run", "cloud-resolve"],
  "data.encryptedShares": ["shares", "delete-share"],
  "data.settingsControl": ["open"],
  "general.sync": ["sync", "sync-now"],
  "general.backupExport": ["export-preferences"],
  "general.backupImport": ["import-preferences"],
  "general.resetAll": ["reset-preferences"],
  "appearance.customThemes": [
    "themes",
    "activate",
    "theme-create",
    "theme-replace",
    "theme-export",
    "import",
    "rename",
    "remove",
  ],
  "typo.presets": ["typography"],
  "keys.preset": ["shortcuts", "bind"],
  "keys.terminal": ["terminal-keys"],
  "about.updates": ["updates"],
};
const terms: Record<string, string> = {
  general: "通用",
  permissions: "权限 模型 默认值",
  account: "账号 账户 登录",
  notifications: "提醒 通知",
  data: "数据 备份 同步",
  about: "关于 更新",
  host: "主机 连接",
  computer: "电脑 控制 隔离 安全",
  providers: "账号 凭据 绑定",
  keys: "快捷键",
  editor: "浏览器",
  systemPermissions: "系统权限",
  system: "环境 诊断",
  appearance: "外观 主题",
  voice: "语音",
  usage: "用量 预算",
  peers: "对等",
  typography: "排版",
};
const itemTerms: Record<string, string> = {
  "general.desktop": "桌面 托盘 后台 开机启动 tray background startup",
  "host.autoResume": "后台 断线 自动恢复 auto resume recovery",
  "general.worktreeDiscovery": "工作树 自动发现 worktree discovery",
  "notifications.cloudPush":
    "订阅 推送 测试通知 测试推送 邮件 浏览器通知 网页推送 web push browser notifications subscriptions email alerts",
  "notifications.mobilePush": "移动推送 推送网关 手机推送 mobile push gateway APNs FCM",
  "providers.accounts": "账号池 账户池 成员 冷却 account pools",
  "providers.profiles": "隔离档案 隔离账号 isolated profiles",
  "account.ramulus": "登录状态 登录窗口 sign in account status",
  "account.sessions": "登录设备 撤销登录 active sessions sign out",
  "account.linkedProviders": "关联身份 第三方登录 linked accounts",
  "general.composerMemory": "默认模型 模型记忆 推理档位 default model model defaults reasoning effort",
  "general.defaultExec": "默认执行器 default executor",
  "general.importChats": "对话导入 导入聊天 import chats",
  "data.settingsControl": "授权窗口 CLI 访问权限 window access",
};
const commandTerms: Record<string, string> = {
  "agent config": "会话配置 推理强度 推理档位 当前模型 实际模型 reasoning effort fast",
  "agent configure": "修改会话 推理强度 推理档位 reasoning effort fast",
  "agent resolve": "启动 来源 默认模型 默认执行器 default model",
  "agent defaults": "默认模型 默认执行器 模型记忆 推理档位 default model model defaults reasoning effort",
  "agent account": "账号池 账户池 切换成员 会话换号 租约 pool member",
  "agent identity": "身份继承 账号池 账户池 当前账号 租约 identity lease",
  "library consumers": "使用者 消费者 采用记录 仍在使用 adopted consumers",
  "library effective": "生效 差异 采用修订 effective adoption",
  "library mcp tools": "禁用工具 工具清单 可用工具 disabled tools",
  "library settings": "原生规则 路由 内置技能 native rules routing",
  "library assets": "原生规则 原生命令 环境变量 native rules commands environment",
  "library asset": "原生规则 原生命令 环境变量 native rules commands environment",
};
const families: Record<string, string> = {
  library: "资源库",
  skills: "技能 技能包",
  profile: "角色 角色包",
  suite: "团队 编排套件",
  agent: "会话 智能体",
  executors: "执行器",
  vault: "凭据 保险库",
};
const topics: Record<string, string> = {
  pools: "账号池 账户池 健康 冷却 成员 account pool",
  bindings: "账号绑定 身份继承 作用域 binding scope",
  login: "登录 授权 设备码 取消登录 sign in device code",
  profiles: "账号档案 隔离账号 isolated profile",
  models: "模型目录 推理强度 推理档位 reasoning effort",
  connector: "连接器 第三方登录 取消授权 connector oauth",
  plugin: "插件 插件市场 marketplace",
  skill: "技能 技能包",
  mcp: "工具 服务 路由",
  target: "分配 启用范围",
  queue: "队列 排队",
  permissions: "权限 模式",
};
export function commandKeywords(family: string, command: string) {
  const topic = command.split(" ")[1]?.split("-")[0] ?? "";
  return [families[family], topics[topic], commandTerms[command]].filter(Boolean).join(" ");
}

export const settingLinks = Object.entries(pages).flatMap(([page, keys]) =>
  keys
    .filter((key) => !preferenceIndex.has(key))
    .map((key) => {
      const command =
        routes[key] ??
        (page === "systemPermissions"
          ? `settings manage --input '{"kind":"permissions"}'`
          : page === "computer"
            ? key === "host.computer"
              ? "settings computer"
              : `settings computer --group ${key === "host.computer.blocklist" ? "safety" : key.slice("host.computer.".length)}`
            : key.startsWith("perm.")
              ? "agent permissions"
              : page === "usage"
                ? "usage summary"
                : page === "voice"
                  ? "voice config"
                  : null);
      const operations: PreferenceOperation["kind"][] | undefined =
        page === "systemPermissions" ? ["permissions", "permission"] : relatedActions[key];
      const keywords = [terms[page], itemTerms[key], ...(operations ?? [])].filter(Boolean).join(" ");
      return {
        key,
        item: key,
        domain: "settings",
        page,
        command: command ?? `settings manage --input '{"kind":"open","item":"${key}"}'`,
        ...(operations ? { operations } : {}),
        ...(page === "systemPermissions" ? { permissionId: key.slice(8) } : {}),
        support:
          command === "settings about" || command === "version" ? "information" : command ? "dedicated" : "workbench",
        operatorOnly:
          command !== "settings about" && key !== "about.version" && !operations?.some(agentPreferenceOperation),
        keywords,
      };
    }),
);
