# @ramulus/i18n

[English](README.md)

[受信设备管理](../../docs/zh-CN/architecture/remote-device-access.md) — 受信管理使用 `management.*` 消息键。简体中文维护独立文案，其他语言可逐项覆盖 `device-messages.ts` 中的英文默认文案。

面向 Ramulus 10 种全球主流语言（`zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`es`、`fr`、`de`、`pt-BR`、`ru`）的语言协商、懒加载词库运行时、ICU MessageFormat 格式化、本地化纯格式化辅助函数以及静态国际化治理套件。基于 `i18next`、`i18next-icu` 与 `intl-messageformat` 构建。

跨 Workbench、Desktop、Mobile、Web/H5、Host、Companion 与 CLI 的端到端国际化约定、语言选择器 UI/UX 规范、分文字 CJK 排版以及 10 语种核心产品词表，请参见 [国际化架构](../../docs/zh-CN/engineering/i18n.md)。

## 入口划分：`@ramulus/i18n/runtime` 与 `@ramulus/i18n`

- **`@ramulus/i18n/runtime`（`src/runtime.ts`）**：面向生产壳层（Desktop、Mobile、Web/H5、Workbench、Host、CLI）的零静态词库运行时入口。通过 `loadCatalog(locale)` 动态按需加载当前激活语言的词库分块，冷启动期间绝不解析未使用的语言词库。
- **`@ramulus/i18n`（`src/index.ts`）**：轻量测试与类型入口，仅静态注册核心测试词库 `zh-CN` 与 `en`，提供同步 `createI18n()`、`catalogs` 及懒初始化的默认 `i18n` 代理，避免 Vitest 工作进程重复编译全部 10 份词库。
- **`@ramulus/i18n/all`（`src/all.ts`）**：全量 10 语种同步入口，导出 `allCatalogs`，仅供全语种治理测试（`catalogs.test.ts`）与构建审计工具使用。

### Vite 懒加载分块与零闪屏（zero-FOUC）启动

由于 `@ramulus/i18n/runtime` 动态导入 `./catalogs/<locale>.ts`，Vite 会将全部 10 份词库拆分为独立的懒加载分块（`i18n-<locale>-*.js`）。启动阶段，`resolveSavedLocale()` 同步读取持久化的 Workbench 偏好（`ramulus.workbench.v1` / `ramulus.workbench.remote.v1`，同时兼容 Zustand 的 `{ state: { prefs: { locale } } }` 包装、旧版 `{ prefs }` 结构以及 `"system"` 系统协商），确保首帧绘制前 `<html lang>` 与 `<link rel="modulepreload">` 预加载分块完全一致；Web/PWA Service Worker 通过 `ramulus:prewarm` 预热当前激活语种并按需缓存已切换语种的分块，保证离线启动与离线切换语言均可用。

## 语言协商、元数据与偏好模型

- **受支持语言（`LOCALES` / `Locale`）**：`"zh-CN"`、`"zh-TW"`、`"en"`、`"ja"`、`"ko"`、`"es"`、`"fr"`、`"de"`、`"pt-BR"` 与 `"ru"`（未受支持系统语言默认回退 `DEFAULT_LOCALE = "en"`）。
- **单一语言元数据真源（`LOCALE_META` / `LOCALE_META_LIST` / `getLocaleMeta`）**：统一维护各语种的母语自称（autonym）、英文外称、紧凑触发器标签、书写方向（`dir: "ltr"`）、CJK 标记（`isCjkLocale`）、本地化名称键（`nameKey`）、跨语种搜索别名（及聚合后的 `LANGUAGE_SEARCH_KEYWORDS`）与逐语种回退链（繁体中文为 `["zh-TW", "zh-CN", "en"]`，其余语种回退至 `"en"`）。
- **用户偏好（`LOCALE_PREFERENCES` / `LocalePreference`）**：`"system" | Locale`，默认为 `"system"`（`DEFAULT_LOCALE_PREFERENCE`）。
- **标签规范化与系统探测**：`normalizeLanguageTag()` 规范化 BCP-47 与 POSIX 标签（如 `zh_Hant_TW.UTF-8`、`zh_CN.UTF-8`、`en_US@euro`，忽略 `C`/`POSIX`）；`matchLocaleTag()` 区分繁体中文（`zh-TW`/`zh-HK`/`zh-MO`/`zh-Hant` → `"zh-TW"`）与简体中文（`zh-CN`/`zh-SG`/`zh-Hans`/`zh` → `"zh-CN"`），并将 `pt`/`pt-PT` 映射至 `"pt-BR"`。`getSystemLanguages()` 在浏览器/WebView 读取 `navigator.languages` / `navigator.language`，在 Node 环境读取 `RAMULUS_LOCALE`、`LC_ALL`、`LC_MESSAGES`、`LANG`。
- **解析辅助函数**：
  - `negotiateLocale(preferred, fallback)` 将有序语言标签列表映射为具体的 `Locale`（未匹配时默认回退 `"en"`）。
  - `parseLocalePreferenceInput(raw)` 解析宽松的 URL / CLI / 用户输入（`"auto"`、`"system"`、`"zh-hant"`、`"pt"`、`"JA_JP.UTF-8"`）。
  - `resolveLocalePreference(pref, preferred, fallback)` 将 `LocalePreference` 解析为具体的 `Locale`。
  - `resolveSavedLocale(storageKey, preferred)` 在不加载任何词库的前提下同步解析持久化的 Workbench 语言偏好。
  - `negotiateAcceptLanguage(header, fallback)` 解析遵循 `q=` 权重的 HTTP `Accept-Language` 请求头，服务于 Host 面向用户的 HTTP 页面与推送文案。
- **懒加载词库生命周期**：`loadCatalog(locale)`（带缓存与单飞去重）、`hasLoadedCatalog()`、`registerCatalog()`、`getLoadedCatalog()`、`createLazyI18n()`（带单调 `switchSeq` 竞态保护与逐语种 `fallbackChain`）、`createI18nAsync()`、`translate()` 与 `translateLoaded()`。

## 纯格式化辅助函数与 ICU 复数

请始终使用 `@ramulus/i18n/runtime` 导出的共享纯函数，切勿硬编码语言专属标点或在不传入显式已解析 `Locale` 的情况下调用 `.toLocaleString()`：

| 辅助函数 | 用途 |
| --- | --- |
| `formatList(items, locale, options)` | 带缓存的 `Intl.ListFormat` 列表拼接，附带 10 语种显式回退 |
| `joinLocalizedClauses(parts, locale, separator)` | 面向正文与 ARIA 标签的本地化逗号或分号子句拼接（简繁全角、日文顿号、拉丁/西里尔 `, ` / `; `） |
| `formatDateTime` / `formatDate` / `formatTime` | 显式语言的日期与时间格式化（支持 `Date` 或毫秒时间戳，安全处理无效日期） |
| `formatNumber(value, locale, options)` | 显式语言的数字分组与小数点格式化 |
| `formatRelativeShort(ts, locale, now)` | 10 语种紧凑相对时间（刚刚、分钟、小时、天） |
| `formatCountdown(ms, locale)` | 10 语种限流与重试提示倒计时时长 |
| `compareLocale(a, b, locale, options)` | 面向用户可见列表排序的本地化字符串比较 |

- **ICU MessageFormat 与复数**：词库采用扁平键映射（`keySeparator: false`、`nsSeparator: false`）。`translate()` 对纯字符串与简单 `{var}` 占位符走快速路径，将复数/选择等复杂消息（英语与欧洲语言 `one`/`other`、俄语斯拉夫四态 `one`/`few`/`many`/`other`）交由 `i18next-icu` + `intl-messageformat` 渲染。拉丁语系正文中的缩略撇号统一使用排版弯撇号（`’`，U+2019），避免触发 ICU 单引号转义陷阱。

## 静态治理测试

`src/` 下的自动化测试套件在仓库范围内强制守卫国际化与文档不变量：

- **`src/catalogs.test.ts`**：校验全部 10 份词库精确键对齐、零重复键、跨 10 语种 ICU 语法与 `{placeholder}` 占位符完全一致、俄语四态复数与欧洲语言复数完整覆盖、非 CJK 词库零汉字泄露、`zh-CN` 核心词表合规、10 语种协商与纯格式化函数，以及全部 10 语种固定 `54px` 导航栏宽度预算。
- **`src/no-hardcoded-han.test.ts`**：扫描 `@ramulus/workbench-ui`、`@ramulus/agents`、`@ramulus/engine` 与 `@ramulus/client` 的生产源码，禁止在注释与显式多语搜索关键词表之外出现硬编码汉字。
- **`src/docs-i18n.test.ts`**：校验仓库文档的双语对齐（`en` + `zh-CN`）、双向跨语言链接、同语言内链、相对文件与锚点有效性，以及英文文档中无残留中文正文。
- **`src/i18n.test.ts`**：覆盖功能级词库键与 ICU 模板格式化。

- 入口：`src/index.ts`（`@ramulus/i18n`）、`src/runtime.ts`（`@ramulus/i18n/runtime`）
- Workspace 依赖：无

[国际化](../../docs/zh-CN/engineering/i18n.md) · [源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
