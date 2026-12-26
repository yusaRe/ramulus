// Explicit scalar contract. A setting ID is never interpreted as an arbitrary preference path.
import { z } from "zod";

type Scope = "window" | "device" | "portable";
export type SettingValue = string | boolean | number;
export interface PreferenceField {
  key: string;
  item: string;
  path: string;
  scope: Scope;
  values?: readonly SettingValue[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  operator?: boolean;
  wide?: boolean;
  touch?: boolean;
  keywords: string;
}
const palettes = ["neutral", "ramulus", "paper", "rose", "iris", "slate"] as const;
const bool = [true, false];
const percent = { min: 0, max: 100, unit: "%" };
const device = "device",
  win = "window",
  sync = "portable";
function field(
  key: string,
  path: string,
  scope: Scope,
  rule: Partial<PreferenceField> | SettingValue[],
  keywords: string,
  item = key,
): PreferenceField {
  return { key, path, scope, keywords, item, ...(Array.isArray(rule) ? { values: rule } : rule) };
}
export const preferenceFields: readonly PreferenceField[] = [
  field(
    "desktop.quickEntryShortcut",
    "quickEntryShortcut",
    device,
    { operator: true },
    "Quick Entry 全局快捷键 快捷入口",
    "general.desktop",
  ),
  field(
    "desktop.updateChannel",
    "updateChannel",
    device,
    { operator: true, values: ["stable", "beta"] },
    "更新通道",
    "about.updates",
  ),
  field(
    "desktop.silentHostPatches",
    "silentHostPatches",
    device,
    { operator: true, values: bool },
    "自动下载 后台补丁",
    "about.updates",
  ),
  field(
    "desktop.closeToTray",
    "closeToTray",
    device,
    { values: bool, operator: true },
    "后台 托盘 tray",
    "general.desktop",
  ),
  field(
    "desktop.launchAtLogin",
    "launchAtLogin",
    device,
    { values: bool, operator: true },
    "开机启动 登录启动",
    "general.desktop",
  ),
  field(
    "desktop.keepAwakeMode",
    "keepAwakeMode",
    device,
    { values: ["off", "prevent_sleep", "prevent_lock"], operator: true },
    "后台 防止休眠",
    "general.desktop",
  ),
  field(
    "desktop.autoUpgradeLocalHost",
    "autoUpgradeLocalHost",
    device,
    { values: bool, operator: true },
    "后台 自动更新",
    "general.desktop",
  ),
  field(
    "desktop.updateMode",
    "updateMode",
    device,
    { values: ["auto", "notify", "manual"], operator: true },
    "自动更新",
    "about.updates",
  ),
  field(
    "browser.searchEngine",
    "searchEngine",
    device,
    { values: ["google", "bing", "baidu", "duckduckgo"], operator: true },
    "搜索引擎",
  ),
  field("browser.discoverLocal", "discoverLocalServers", device, { values: bool, operator: true }, "本地服务"),
  field("browser.autoCopyOnGrab", "autoCopyOnGrab", device, { values: bool, operator: true }, "自动复制"),
  field(
    "browser.devToolsDock",
    "devToolsDock",
    device,
    { values: ["bottom", "right", "detach"], operator: true },
    "开发者工具 停靠",
    "browser.profileData",
  ),
  field(
    "browser.devToolsSize",
    "devToolsSize",
    device,
    { min: 20, max: 72, step: 0.1, unit: "%", operator: true },
    "开发者工具 大小",
    "browser.profileData",
  ),
  field("browser.defaultZoom", "defaultZoom", device, { min: 50, max: 200, unit: "%" }, "浏览器 缩放"),
  field("browser.defaultAppearance", "defaultAppearance", device, ["light", "dark", "system"], "浏览器 外观"),
  field(
    "keys.preset",
    "shortcuts.preset",
    device,
    { values: ["ramulus", "web-safe", "vscode"], operator: true },
    "快捷键 预设",
  ),
  field(
    "keys.terminal",
    "shortcuts.terminalPolicy",
    device,
    { values: ["app", "term"], operator: true },
    "快捷键 终端",
  ),
  ...["start", "end"].map((k) =>
    field(
      `notifications.quietHours.${k}`,
      `notifications.quietHours.${k}`,
      device,
      { unit: "HH:mm", operator: true },
      "免打扰 时段",
      "general.notifyQuietHours",
    ),
  ),
  ...["enabled", "allowUrgent"].map((k) =>
    field(
      `notifications.quietHours.${k}`,
      `notifications.quietHours.${k}`,
      device,
      { values: bool, operator: true },
      "免打扰 时段",
      "general.notifyQuietHours",
    ),
  ),
  field("appearance.mode", "appearance", device, ["system", "light", "dark"], "深浅 外观 跟随系统 dark light"),
  field("appearance.theme", "theme", sync, [...palettes], "主题 浅色 配色 palette"),
  field(
    "appearance.darkTheme",
    "darkTheme",
    sync,
    [...palettes, "follow"],
    "主题 深色 配色 palette",
    "appearance.dualPalette",
  ),
  field("appearance.accent", "accentColor", sync, { unit: "#RRGGBB | default" }, "强调色 accent"),
  field(
    "appearance.backdrop",
    "backdrop",
    device,
    ["none", "palette", "aurora", "dusk", "botanical", "linen", "custom", "mica"],
    "背景 壁纸 照片 植物 极光 background wallpaper",
  ),
  field(
    "appearance.backdropOpacity",
    "backdropOpacity",
    device,
    { ...percent, values: ["auto"] },
    "背景 照片 不透明度 wallpaper",
    "appearance.backdrop",
  ),
  field(
    "appearance.backdropBlur",
    "backdropBlur",
    device,
    { min: 0, max: 40, unit: "px" },
    "背景 照片 模糊 wallpaper",
    "appearance.backdrop",
  ),
  ...(["light", "dark"] as const).flatMap((slot) => [
    field(
      `appearance.glass.${slot}`,
      slot === "dark" ? "darkGlass" : "glass",
      win,
      percent,
      `玻璃 透明度 ${slot}`,
      "appearance.glass",
    ),
    field(
      `appearance.stageGlass.${slot}`,
      slot === "dark" ? "darkStageGlass" : "stageGlass",
      win,
      { ...percent, wide: true, values: ["follow"] },
      `内容区 透明度 ${slot}`,
      "appearance.stageGlass",
    ),
  ]),
  field("appearance.zoom", "zoom", win, { min: 50, max: 250, unit: "%" }, "缩放"),
  field("appearance.stageScale", "stageScale", win, { min: 75, max: 150, unit: "%", wide: true }, "内容区 缩放"),
  field("appearance.rail.visible", "rail.visible", win, { values: bool, wide: true }, "导航栏", "appearance.rail"),
  field(
    "appearance.rail.showGuide",
    "rail.showGuide",
    win,
    { values: bool, wide: true },
    "导航栏 引导",
    "appearance.rail",
  ),
  field(
    "appearance.rail.showCompanion",
    "rail.showCompanion",
    sync,
    { values: bool, wide: true },
    "导航栏 伙伴",
    "appearance.rail",
  ),
  field(
    "general.locale",
    "locale",
    device,
    ["system", "zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"],
    "语言 中文 language",
    "general.language",
  ),
  field(
    "general.sidebarGroup",
    "sbGroupMode",
    device,
    { values: ["host", "project"], operator: true },
    "侧栏 分组",
    "general.openMode",
  ),
  field(
    "general.sessionsGroup",
    "sessionsGroupBy",
    device,
    { values: ["agent", "kind"], operator: true },
    "会话 分组",
    "general.openMode",
  ),
  field(
    "general.connectionTips",
    "showConnectionTips",
    device,
    { values: bool, operator: true },
    "连接 提示",
    "host.connections",
  ),
  field(
    "general.lowBandwidth",
    "lowBandwidthMode",
    device,
    { values: ["auto", "on", "off"], operator: true },
    "低带宽 连接",
    "host.connections",
  ),
  field("general.sendKey", "sendKey", device, ["enter", "mod-enter"], "发送键"),
  field("general.openMode", "openMode", win, ["split", "tab"], "打开方式 分屏"),
  field("general.tabRows", "tabRows", win, [1, 2, 3], "标签行数"),
  field("general.sendBusy", "sendBusy", sync, ["steer", "queue"], "忙时 发送", "general.busy"),
  field("general.closeTabsOnArchive", "closeTabsOnArchive", sync, bool, "归档 关闭"),
  field("general.webLinks", "webLinks", win, { values: ["auto", "internal", "external"], operator: true }, "链接"),
  field("general.haptics", "hapticsEnabled", device, { values: bool, touch: true }, "触感"),
  field("general.scrollDismissKb", "scrollDismissKeyboard", device, { values: bool, touch: true }, "键盘"),
  field("general.cornerFit", "cornerFit", win, { values: ["auto", "standard", "large", "off"], touch: true }, "圆角"),
  field(
    "typography.textScale",
    "textScale",
    win,
    ["compact", "standard", "comfortable", "large", "xlarge"],
    "字号 大小",
    "typo.textScale",
  ),
  field("typography.smoothing", "fontSmoothing", win, ["auto", "antialiased"], "字体平滑", "typo.smoothing"),
  field(
    "typography.uiFont",
    "typography.uiFont",
    sync,
    ["system", "inter", "rounded", "humanist", "serif"],
    "界面 字体",
    "typo.uiFont",
  ),
  field(
    "typography.proseFont",
    "typography.proseFont",
    sync,
    ["follow-ui", "system", "inter", "editorial-serif", "book-kaiti"],
    "正文 字体",
    "typo.proseFont",
  ),
  field(
    "typography.codeFont",
    "typography.codeFont",
    sync,
    ["system-mono", "jetbrains-mono", "fira-code", "maple-mono"],
    "代码 字体",
    "typo.codeFont",
  ),
  field(
    "typography.terminalFont",
    "typography.terminalFont",
    sync,
    ["follow-code", "system-mono", "jetbrains-mono", "fira-code", "maple-mono"],
    "终端 字体",
    "typo.terminalFont",
  ),
  field(
    "typography.terminalNerdFallback",
    "typography.terminalNerdFallback",
    device,
    { values: bool, operator: true },
    "终端 字体 回退",
    "typo.terminalFont",
  ),
  field("typography.ligatures", "typography.codeLigatures", sync, bool, "连字", "typo.ligatures"),
  field(
    "typography.proseSize",
    "typography.proseSize",
    device,
    { min: 13, max: 22, unit: "px" },
    "正文字号",
    "typo.proseSize",
  ),
  field(
    "typography.proseLineHeight",
    "typography.proseLineHeight",
    device,
    { min: 1.45, max: 1.95, step: 0.01 },
    "行高",
    "typo.proseLineHeight",
  ),
  field(
    "typography.monoSize",
    "typography.monoSize",
    device,
    { min: 11, max: 18, unit: "px" },
    "代码字号",
    "typo.monoSize",
  ),
  field("typography.syncCodeSizes", "typography.syncCodeSizes", device, bool, "字号 联动", "typo.syncCodeSizes"),
  field(
    "typography.density",
    "typography.density",
    device,
    ["compact", "standard", "comfortable"],
    "密度",
    "typo.density",
  ),
  field(
    "typography.readingWidth",
    "typography.readingWidth",
    device,
    ["narrow", "standard", "wide", "full"],
    "阅读宽度",
    "typo.readingWidth",
  ),
  field("editor.indent", "editor.indent", sync, [2, 4, "tab"], "缩进"),
  field("editor.wordWrap", "editor.wordWrap", sync, bool, "换行"),
  field("editor.lineNumbers", "editor.lineNumbers", sync, bool, "行号"),
  field("editor.showWhitespace", "editor.showWhitespace", sync, bool, "空白符", "editor.whitespace"),
  field("editor.diffLayout", "editor.diffLayout", device, ["split", "unified"], "对比"),
  field("editor.fontSize", "editor.fontSize", device, { min: 11, max: 22, unit: "px" }, "编辑器 字号", "typo.monoSize"),
  field(
    "editor.lineHeight",
    "editor.lineHeight",
    device,
    { min: 1.3, max: 2, step: 0.01 },
    "编辑器 行高",
    "typo.editorLineHeight",
  ),
  field(
    "terminal.fontSize",
    "terminal.fontSize",
    device,
    { min: 10, max: 22, unit: "px" },
    "终端 字号",
    "typo.monoSize",
  ),
  field(
    "terminal.lineHeight",
    "terminal.lineHeight",
    device,
    { min: 1, max: 1.8, step: 0.01 },
    "终端 行高",
    "typo.editorLineHeight",
  ),
  field(
    "terminal.cursorStyle",
    "terminal.cursorStyle",
    sync,
    ["block", "bar", "underline"],
    "终端 光标",
    "term.cursorStyle",
  ),
  field("terminal.cursorBlink", "terminal.cursorBlink", sync, bool, "终端 闪烁", "term.cursorBlink"),
  field(
    "terminal.scrollback",
    "terminal.scrollback",
    device,
    { min: 1000, max: 50000, operator: true },
    "终端 历史",
    "term.scrollback",
  ),
  ...["macOptionIsMeta", "copyOnSelect", "confirmClose"].map((k) =>
    field(`terminal.${k}`, `terminal.${k}`, device, { values: bool, operator: true }, "终端", `term.${k}`),
  ),
  field("notifications.sound", "notifications.sound", device, bool, "通知 提示音", "general.notifySound"),
  field(
    "notifications.badgeMode",
    "notifications.badgeMode",
    device,
    ["attention", "all", "off"],
    "通知 角标",
    "general.notifyBadge",
  ),
  field(
    "notifications.dndUntil",
    "notifications.dndUntil",
    device,
    { min: 1, max: 8640000000000000, values: ["off", "always"], operator: true, unit: "ms" },
    "通知 免打扰",
    "general.notifyDnd",
  ),
  ...["enabled", "onAttention", "onCompleted", "onFailed", "onCompanion", "onPlanFailed", "onHostAlert"].map((k) =>
    field(
      `notifications.${k}`,
      `notifications.${k}`,
      device,
      { values: bool, operator: true },
      "通知",
      "general.notify",
    ),
  ),
];
export const preferenceIndex = new Map(preferenceFields.map((f) => [f.key, f]));
export function parsePreference(field: PreferenceField, raw: string): SettingValue | undefined {
  if (field.key === "desktop.quickEntryShortcut")
    return raw.length <= 40 &&
      /^(?:(?:commandorcontrol|cmdorctrl|command|cmd|super|meta|control|ctrl|option|alt|shift)\+)+(?:[a-z0-9]|f(?:[1-9]|1\d|2[0-4])|Space|Enter|Return|Tab|Escape|Backspace|Delete|Up|Left|Down|Right)$/i.test(
        raw,
      ) &&
      new Set(raw.toLowerCase().split("+")).size === raw.split("+").length
      ? raw
      : undefined;
  if (field.unit === "HH:mm") return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : undefined;
  if (field.key === "appearance.accent")
    return raw === "default" || /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : undefined;
  const choice = field.values?.find((v) => String(v) === raw);
  if (choice !== undefined) return choice;
  if (field.min === undefined || field.max === undefined || !/^\d+(?:\.\d{1,2})?$/.test(raw)) return;
  const n = Number(raw);
  if (n < field.min || n > field.max) return;
  if (field.step) {
    const units = (n - field.min) / field.step;
    return Math.abs(units - Math.round(units)) < 1e-7 ? n : undefined;
  }
  return Number.isSafeInteger(n) ? n : undefined;
}
export const SettingsRoutes = {
  list: "/api/settings/targets",
  stream: "/api/settings/stream",
  reply: "/api/settings/reply",
  authorize: "/api/settings/authorize",
  query: "/api/settings/query",
  photo: "/api/settings/photo",
};
export const SettingsTarget = z.strictObject({
  id: z.string().min(1).max(100),
  platform: z.enum(["desktop", "web", "mobile"]),
  window: z.string().max(60),
  remote: z.boolean().optional(),
});
export type SettingsTarget = z.infer<typeof SettingsTarget>;
const scalar = z.union([z.string().max(128), z.boolean(), z.number(), z.null()]);
const permissionId = z.enum([
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
  "automation",
  "local_network",
  "notifications",
]);
const opName = z.string().trim().min(1).max(80);
export const ClientSettingOperation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("permission"), id: permissionId, action: z.enum(["open", "request"]) }),
  z.strictObject({ kind: z.literal("install-web") }),
  z.strictObject({ kind: z.literal("updates"), action: z.enum(["status", "check", "download", "install"]) }),
  z.strictObject({ kind: z.literal("sync"), hostId: opName.optional(), enabled: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("sessions") }),
  z.strictObject({ kind: z.literal("subscriptions") }),
  z.strictObject({ kind: z.literal("account-status") }),
  z.strictObject({ kind: z.literal("sign-in") }),
  z.strictObject({ kind: z.literal("push-enable") }),
  z.strictObject({ kind: z.literal("push-test") }),
  z.strictObject({ kind: z.literal("shares") }),
  z.strictObject({
    kind: z.literal("cloud-sync"),
    mode: z.enum(["paused", "pull", "twoWay"]).optional(),
    categories: z
      .array(z.enum(["preferences", "host_aliases", "library", "companion_personas", "workspace_blueprints"]))
      .max(5)
      .optional(),
  }),
  z.strictObject({ kind: z.literal("cloud-run") }),
  z.strictObject({ kind: z.literal("cloud-resolve"), id: opName, resolution: z.enum(["local", "remote", "defer"]) }),
  z.strictObject({ kind: z.literal("identities") }),
  z.strictObject({ kind: z.literal("revoke-session"), id: opName }),
  z.strictObject({ kind: z.literal("unsubscribe"), id: opName }),
  z.strictObject({ kind: z.literal("delete-share"), id: opName }),
  z.strictObject({ kind: z.literal("link"), provider: z.enum(["github", "google"]) }),
  z.strictObject({ kind: z.literal("unlink"), provider: z.enum(["github", "google"]) }),
  z.strictObject({ kind: z.literal("email"), security: z.boolean().optional(), digest: z.boolean().optional() }),
]);
export type ClientSettingOperation = z.infer<typeof ClientSettingOperation>;
export const PreferenceOperation = z.discriminatedUnion("kind", [
  ...ClientSettingOperation.options,
  z.strictObject({ kind: z.literal("client-status") }),
  z.strictObject({ kind: z.literal("theme-create"), name: opName, palette: z.enum(palettes) }),
  z.strictObject({ kind: z.literal("theme-replace"), id: opName, code: z.string().min(1).max(16000) }),
  z.strictObject({ kind: z.literal("theme-export"), id: opName }),
  z.strictObject({ kind: z.literal("permissions") }),
  z.strictObject({ kind: z.literal("clear-history"), profileId: opName }),
  z.strictObject({ kind: z.literal("fullscreen"), active: z.boolean() }),
  z.strictObject({ kind: z.literal("open"), item: opName }),
  z.strictObject({ kind: z.literal("export-preferences") }),
  z.strictObject({ kind: z.literal("import-preferences"), bundle: z.string().min(2).max(120000) }),
  z.strictObject({ kind: z.literal("reset-preferences") }),
  z.strictObject({ kind: z.literal("sync-now") }),
  z.strictObject({
    kind: z.literal("rail"),
    order: z.array(opName).max(16).optional(),
    hidden: z.array(opName).max(16).optional(),
  }),
  z.strictObject({ kind: z.literal("themes") }),
  z.strictObject({ kind: z.literal("import"), code: z.string().min(1).max(16000) }),
  z.strictObject({ kind: z.literal("activate"), id: opName, slot: z.enum(["light", "dark"]) }),
  z.strictObject({ kind: z.literal("rename"), id: opName, name: opName }),
  z.strictObject({ kind: z.literal("remove"), id: opName }),
  z.strictObject({ kind: z.literal("terminal-keys"), allow: z.array(opName).max(128).nullable().optional() }),
  z.strictObject({
    kind: z.literal("sidebar"),
    collection: z.enum(["projects", "workspaces", "agents"]),
    parent: opName.optional(),
    order: z.array(opName).max(256).optional(),
  }),
  z.strictObject({ kind: z.literal("shortcuts") }),
  z.strictObject({ kind: z.literal("bind"), id: opName, chords: z.array(opName).max(2).nullable() }),
  z.strictObject({
    kind: z.literal("typography"),
    preset: z.enum(["balanced", "modern", "editorial", "engineering", "comfort"]),
  }),
]);
export type PreferenceOperation = z.infer<typeof PreferenceOperation>;
/** Eligibility only. The Host still enforces the turn, target and read-only policy. */
export function agentPreferenceOperation(kind: PreferenceOperation["kind"]) {
  return kind === "themes" || kind === "activate" || kind === "typography";
}
export const SettingsQuery = z
  .strictObject({
    target: z.string().min(1).max(100),
    action: z.enum(["get", "set", "reset", "undo", "photo", "clear", "manage"]),
    operation: PreferenceOperation.optional(),
    items: z
      .array(z.strictObject({ key: z.string().min(1).max(80), value: z.string().min(1).max(128).optional() }))
      .max(128),
    version: z.string().min(1).max(128).optional(),
    allowSync: z.boolean().optional(),
    catalog: z.literal(true).optional(),
    ref: z.string().min(1).max(128).optional(),
  })
  .superRefine((q, ctx) => {
    const bad = () => ctx.addIssue({ code: "custom", message: "Invalid setting or value" });
    if (q.catalog && q.action !== "get") bad();
    if ((q.action === "manage") !== !!q.operation) bad();
    if ((q.action === "undo" || q.action === "photo") !== !!q.ref) bad();
    if (["set", "reset", "get"].includes(q.action) !== q.items.length > 0) bad();
    if (new Set(q.items.map((i) => i.key)).size !== q.items.length) bad();
    for (const { key, value } of q.items) {
      const f = preferenceIndex.get(key);
      if (
        !f ||
        (q.action === "set" ? value === undefined || parsePreference(f, value) === undefined : value !== undefined)
      )
        bad();
    }
  });
export type SettingsQuery = z.infer<typeof SettingsQuery>;
/** A paired Host may only address ordinary preferences and explicitly reviewed photo actions. */
export function pairedSetting(key: string) {
  const field = preferenceIndex.get(key);
  return !!field && !field.operator && !key.startsWith("browser.");
}
export const SettingsMessage = z.strictObject({
  requestId: z.string(),
  actor: z.string(),
  agent: z.boolean(),
  expires: z.number(),
  query: SettingsQuery,
  commandId: z.string().optional(),
});
export type SettingsMessage = z.infer<typeof SettingsMessage>;
export const SettingsReply = z.strictObject({
  result: z.enum([
    "read",
    "preview",
    "applied",
    "unchanged",
    "temporary",
    "unsupported",
    "command_conflict",
    "invalid_setting",
    "human_only",
    "cancelled",
    "outcome_unknown",
  ]),
  version: z.string().max(128).optional(),
  resources: z
    .array(
      z.strictObject({
        id: z.string().max(128),
        label: z.string().max(256),
        value: z.string().max(256).optional(),
        default: z.string().max(256).optional(),
        conflicts: z.array(z.string().max(128)).max(64).optional(),
        overridden: z.boolean().optional(),
        available: z.boolean().optional(),
      }),
    )
    .max(256)
    .optional(),
  persistence: z.enum(["saved", "unchanged", "handoff"]).optional(),
  followUp: z.string().max(80).optional(),
  exportCode: z.string().max(16000).optional(),
  sync: z.enum(["local_only", "pending", "confirmation_required", "paused", "active", "review"]).optional(),
  changes: z
    .array(
      z.strictObject({
        key: z.string().max(80),
        scope: z.string().max(30),
        before: scalar,
        stored: scalar,
        effective: scalar,
        default: scalar,
        reason: z.string().max(100).optional(),
        choices: z.array(scalar).max(40).optional(),
      }),
    )
    .max(128)
    .optional(),
});
export type SettingsReply = z.infer<typeof SettingsReply>;
