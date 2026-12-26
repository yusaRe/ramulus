# 发版与应用更新

[English](../../en/engineering/releases.md) · [文档](../index.md) · [验证](verification.md) · [Nightly 构建与更新](nightly-builds.md)

编码 Agent 使用 [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) 区分只读就绪检查、无签名排演、Draft 候选构建与需要人类拍板的正式公开操作。

## 统一发布架构

Ramulus 的全端交付收口为 **1 条核心版本列车**、**2 条持续 Web 轨** 与 **1 条异步商店轨**，并由唯一规范发布清单（`https://releases.ramulus.dev/channels.json`）串联：

| 轨道 | 覆盖产物 | 版本 / 标签 | 工作流 | 唯一公开开关 |
| --- | --- | --- | --- | --- |
| **核心版本列车** | Desktop（macOS/Windows/Linux）、5 平台独立 Host、2 平台便携 Linux Host、`ramulus-ai` 与 4 个 `@ramulus-ai/*` SDK | 统一 `vX.Y.Z` / `vX.Y.Z-beta.N`（`0.x` 阶段同号联发） | [Release](../../../.github/workflows/release.yml) → [Post-Release](../../../.github/workflows/post-release.yml) | 维护者审阅 GitHub **Draft Release** 后点击 **Publish release** |
| **托管 Web（`ramulus.app`）** | 远程 PWA 工作台 + `beta.ramulus.app` 预览环境 | 独立日期号 `YYYY.MM.DD.n` | [CI](../../../.github/workflows/ci.yml)（`web-candidate`）→ Cloudflare 部署 | 维护者在 `beta.ramulus.app` 真机验证后提升到 `ramulus.app` |
| **官网与文档（`ramulus.dev`）** | 官网、下载页、更新日志、10 语种 `docs/site/` | 持续独立部署（实时读取 `channels.json`） | Cloudflare Pages / Workers + deploy hook | 文档/官网随时独立发；核心发版后自动刷新 |
| **移动端（iOS / Android）** | Capacitor 原生 iOS（TestFlight / App Store）与 Android（APK / Play） | 对齐主线 `X.Y.Z`（废除 `mobile-v*` 标签） | [Release Mobile](../../../.github/workflows/release-mobile.yml) | 维护者批准 `mobile-store` 环境 |

### 安全底线与治理模型

- **零长期发布凭据。** PR 与 fork CI 全程只读、零密钥。5 个公开 npm 包全部在 GitHub Actions 内通过 **OIDC Trusted Publishing** 直接发布（`npm publish --provenance`），仓库内不存 `NPM_TOKEN`。
- **平台原生溯源与规则集。** 使用 GitHub Rulesets 保护 `main`（[main-ci.json](../../../.github/rulesets/main-ci.json)）、`release/*` 热修分支（[release-branches.json](../../../.github/rulesets/release-branches.json)）和 `v*` 标签（[release-tags.json](../../../.github/rulesets/release-tags.json)）。开启 GitHub **Immutable Releases** 与 **Secret Scanning + Push Protection**。[Release](../../../.github/workflows/release.yml) 通过 `actions/attest-build-provenance` 为所有安装包与压缩包签发 SLSA 构建来源证明。
- **精简后的 3 个 GitHub Environment：**
  - `release-signing`：存放 macOS 公证与可选 Windows/Mobile 签名密钥（仅限 `main` 与 `release/*`）。
  - `release`：仅限 `v*` 标签触发；绑定 `post-release.yml` 的 npm Trusted Publishing、Cloudflare KV 同步凭据（`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`、`CLOUDFLARE_API_TOKEN`）及可选 `SITE_DEPLOY_HOOK_URL`。维护者在 GitHub 点击 **Publish release** 即是唯一人工公开授权。
  - `mobile-store`：需人工复核；仅存放 App Store Connect 上传凭据。
- **支持 `release/*` 热修且不冻结 `main`。** [verifyReleaseCI](../../../scripts/ci/release.mjs) 校验目标提交在 `main` 或 `release/*` 上通过了 `CI gate`。macOS 公证期间 `main` 继续合入新 PR 不会导致候选作废，线上紧急修复可直接从 `release/0.x` 分支发布。

托管 macOS 资源不足时，可用[维护者 Mac 补跑](verification.md#维护者-mac-补跑)。发起前核对版本、提交和草稿状态。完整发版仍需两种架构的原生构建和 Apple 签名。

## 规划与准备发版

在干净的 `main` 或 `release/*` 检出中（使用项目钉死的 Node 与 pnpm）：

```sh
# 只读预览（不创建标签、Draft 或正式发布）
pnpm release plan beta
pnpm release plan stable
pnpm release plan stable --scope host-npm

# 触发 release.yml 构建 Draft Release（scope=full 会申请签名与公证）
pnpm release prepare beta "Improve reconnect after sleep"
pnpm release prepare stable "Unified release pipeline"
pnpm release prepare stable "Fix Host reconnect" --scope host-npm
```

显式传入未使用的 `v0.2.0` 或 `v0.2.0-beta.1` 可指定目标版本。摘要以 `[important] ` 开头时，应用内将立即展示重要更新提示。

### 发布范围（`scope`）

- **`scope=full`（标准全量发版）：**
  1. `preflight` 校验分支范围、执行全历史密钥扫描、确认目标提交已过 `CI gate`、选定版本号并校验签名配置。
  2. `shared-js` 一次性构建同源 Web 与桌面 JS，并预检 4 个纯 JS 开发者 npm 包（`@ramulus-ai/sdk`、`@ramulus-ai/relay`、`@ramulus-ai/plugin-sdk`、`@ramulus-ai/create-plugin`）能否干净打包（不把冗余 SDK 压缩包堆到 GitHub Releases）。
  3. `desktop`（macOS arm64/x64、Windows x64、Linux x64）与 `host`（macOS arm64/x64、Windows x64、Linux x64/arm64 及 2 个便携 Linux 包）并行构建，统一消费 [runtime-pins.json](../../../scripts/runtime-pins.json) 并复用同一份同源 Web 产物。
  4. `assemble-draft` 打包 `ramulus-ai`（动态注入本次 Desktop 与 Host 的精确 SHA-256，不再维护静态 `desktop-assets.json`）、清理逐文件 `.sha256` 碎片、生成 `latest*.yml` / `beta*.yml`、汇总 `channels.json` 与统一 `SHA256SUMS`、签发 SLSA 构建证明，并创建或更新 **GitHub Draft Release（`vX.Y.Z`）**（顶部附带直观下载表、明确签名与首次启动指引、变更记录，以及折叠的自动更新器/运行时内部文件说明）。
- **`scope=host-npm`（快速 Host + CLI + SDK 补丁）：**
  复用同一 `vX.Y.Z` 标签序列，跳过桌面端打包与苹果公证。构建 5 平台原生 Host、2 个便携 Linux 包和 `ramulus-ai`，在 `channels.json` 写入 `desktopHostProtocol`（`releases.ramulus.dev` 与经过 SHA-256 校验的 GitHub 回退路径均直接读取 `channels.json`，不再附带 `.desktop-v1.sha256` 碎片文件），并保留上一版 `desktop` 条目，使兼容的桌面端无需重装 250 MB 安装包即可直接热更新本机 Host。该通道须已有完整的桌面端发行。草稿会在确认原发行不可变并逐项核对 GitHub SHA-256 后，沿用三份更新清单、四个更新包、三个 blockmap 和配套的 Linux 驱动源码，使旧版 GitHubProvider 能继续解析相对链接。
- **`scope=rehearsal`（快速无签名排演）：**
  可在任意分支无密钥运行。使用轻量 Rust 优化（`opt-level=1`、关闭 LTO）和快速压缩，跑完原生冒烟验证且不创建 Draft Release。仅在专门测试证书时在 `main`/`release/*` 上开启 `sign_macos=true` 或 `require_signing=true`。

macOS 的 Stable、Beta、Nightly 和签名排演均在恢复 Rust 依赖缓存前设置 ThinLTO 和 8 个代码生成单元。两个架构分别从锁定的提交构建 Computer 驱动，确保内嵌的提交号准确。原生许可证审计会与驱动构建重叠执行，固定版本的 uv 与 ripgrep 也会并行进行各自的下载或源码构建。Desktop 任务摘要会列出编译耗时、签名前体积和缓存是否精确命中。Host 归档和最终发布包上传到 Actions 时跳过二次压缩。ZIP 与 DMG 归档检查现在使用独立的临时解压目录和挂载点并行执行，同时保留签名、公证、Gatekeeper 和 Finder 布局检查。安装包压缩方式和签名校验保持不变。

### 直装版前端补丁

[直装版前端补丁工作流](../../../.github/workflows/frontend-patch.yml)用于直接分发的桌面应用和 Android APK 中的工作台渲染界面。两端入口和产物各自独立，可以基于同一源码提交构建。可更新 HTML、JS 模块、CSS、字体、图片和 WebAssembly。原生插件、Electron 主进程和预加载脚本、Host 逻辑、新增系统权限、原生资源和数据迁移仍需走相应产品的正式发布流程。补丁写入的本地数据须兼容内置前端。

**先配置，再发行原生外壳。** 在 [frontend-keys.json](../../../infra/releases-worker/frontend-keys.json) 中为稳定版、测试版和 Nightly 分别固定 Base64 编码的 DER SPKI 格式 ECDSA P-256 公钥。空值禁用该通道的此项能力。部署 [Worker](../../../infra/releases-worker/README.zh-CN.md)，配置受保护的 GitHub 环境 `frontend-stable`、`frontend-beta` 和 `frontend-nightly`，仅允许上游 `main` 分支，要求人工批准。每个环境配置独立的 PEM 私钥 `FRONTEND_SIGNING_KEY` 和三个 Cloudflare KV 密钥。按代码签名凭据管理私钥，禁止复用设置策略的密钥。签名后的界面可调用原生外壳已有的特权桥接接口，必须评审源码、依赖以及与目标安装版本的兼容性。换公钥需要发布可信的新版外壳。

**先演练。** 使用通过 CI 门禁的上游 `main` 提交，发起工作流时关闭发布。选择 `desktop` 或 `android`、通道和完整的已安装版本号，保留预发布后缀，不带前导 `v`。每组目标、通道和已安装版本独立从序号 1 开始。每次扩大灰度、纠正或撤回都要递增序号。先选择较小的灰度比例，检查工作流摘要并在对应外壳上验证候选包。仅在明确要求发布时才由维护者批准环境。

本地预览可指定原安装包的前端目录作为基线。省略 `--base` 会生成完整快照。此命令不签名、不上传。

```sh
node scripts/frontend-patch.mjs plan --target desktop --channel stable --shell 1.2.3 \
  --sequence 1 --percent 5 --commit "$(git rev-parse HEAD)" \
  --dir apps/desktop/out/renderer --base /path/to/original/renderer
```

工作流的可选参数 `base` 填原生安装包对应的完整提交号。构建任务重建原版前端，仅复用路径和 SHA-256 相同的文件。编译器、平台或打包选项不同可能导致产物不一致，无法确认时请使用完整快照。补丁始终基于内置文件，用户可以跳过任意中间补丁。gzip 包含四字节大端索引长度、UTF-8 JSON 文件行数组（路径、字节数、SHA-256、复用标记）和按顺序排列的变更文件。上限为 2,048 个文件、1 MiB 索引、24 MiB 单文件或压缩包和 96 MiB 展开体积。签名任务核对评审过的候选内容，上传不可变归档并回读验证后才切换签名指针。

**恢复。** 客户端后台准备补丁并在下载后再次核对签名指针。冷启动时校验本地文件并试运行。工作台未能在 30 秒内挂载或进程在确认前退出时，客户端将回到内置界面，跳过该序号。已确认的补丁可离线使用。签名的七天有效期限制新下载和首次激活。要让后续安装继续收到补丁，请用更高序号续期。撤回时使用更高序号、开启 `restore` 并留空基线。客户端成功轮询后在下次冷启动生效。暂停设置策略或设备离线都无法撤回正在运行的代码。发布结果未知时，请先回读当前指针再决定是否重试。

### 签名发布策略

各端应用更新、受管 Host 补丁和指定工作台手势使用独立、可选的[策略文件](../../../infra/releases-worker/policy-v1.json)。旧客户端会忽略它。[结构定义和求值逻辑](../../../packages/core/src/release-policy.ts)只接受预定义设置。策略不能下发代码、网址、权限或命令参数。

**首次配置。** 发布工具、客户端和监督进程统一使用经过评审的 ECDSA P-256 公钥 `RELEASE_POLICY_PUBLIC_KEY`（Base64 编码的 DER SPKI）验签。发布依赖此公钥的版本前，先核验线上策略的签名和有效期，确认已安排续期。PEM 私钥仅保存在 GitHub 受保护的 `release-policy` 环境中，密钥名为 `RELEASE_POLICY_PRIVATE_KEY`。限制该环境只能用于已评审的 `main` 提交，要求维护者批准，并配置发布后分发所用的三个 Cloudflare KV 密钥。通过现有基础设施评审部署 [Worker 路由](../../../infra/releases-worker/README.zh-CN.md)。未内置公钥时客户端不轮询，桌面端隐藏下载开关。更换签名身份需发布新的可信客户端。切换密钥或不兼容的策略结构时，请启用新版本的端点和缓存键。

**检查与续期。** [发布策略工作流](../../../.github/workflows/release-policy.yml) 每六小时在上游 `main` 校验线上签名和有效期。可在本地运行 `node scripts/release-policy.mjs check` 或手动选择 `check` 获取只读报告。有效期七天的策略会在到期前 72 小时内申请续期审批。如果有效期的一半短于 72 小时，则使用这一半时间。对于续期窗口不足六小时的短期试验，请手动检查和续期。审批待处理时，定时任务跳过重复申请。请核对运行摘要中的到期时间，确认所有规则都应继续生效再批准。定时任务无法代替人工批准。

选择 `renew` 可以提前申请续期。签名前，受保护的任务会用 KV 中的签名策略核对审批所依据的原始内容。策略必须仍在有效期内，有效时长、规则顺序、灰度目标、暂停项和禁用项均须与评审内容一致。签名工具递增**线上**修订号，更新签发时间，保持 Git 中的文件不变。内容不符、策略过期或缺失时停止续期。恢复时请核对最近的线上修订号，通过评审后用更高修订号显式发布。紧急变更前请取消待审批的续期申请。

**发布变更。** 通过 PR 修改策略。首次发布使用修订号 1。变更或回退时，必须使用高于最近一次签名的修订号，续期后线上修订号可能领先 Git。运行 `node scripts/release-policy.mjs` 和 `node --test scripts/release-policy.test.mjs` 校验。合并后，由维护者从 `main` 手动选择 `publish`。发布和续期都需要通过同一环境的审批，只写入 `policy-v1.json`。工作流等待缓存传播后回读并验签，仅重试读取。若写入结果未知，请先核对 KV 和公开端点再重试。

规则按顺序执行。每条匹配规则只覆盖其中设置的字段。可选的 `platforms`、`channels`、已安装版本精确列表 `versions` 和整数百分比 `percent` 必须同时匹配。扩大灰度比例时本地分组保持稳定。最后的 `disabled` 列表优先于所有规则。以下规则在 iOS 稳定版上关闭详情页侧滑返回，再为 5% 的用户恢复该手势，并将触发距离设为屏幕宽度的 40%。

```json
{
  "schema": 1,
  "revision": 2,
  "ttlHours": 24,
  "rules": [
    { "platforms": ["ios"], "channels": ["stable"], "mobileSwipeBack": false },
    { "platforms": ["ios"], "channels": ["stable"], "percent": 5, "mobileSwipeBack": true, "swipeBackPercent": 40 }
  ],
  "disabled": []
}
```

- 工作台区分 `ios`（含 iPadOS）、`android` 和 `web`（官方托管网页）。客户端可见时每五分钟检查一次，回到前台或重新联网时检查，冷却时间为一分钟。最近一次通过验签的策略在离线期间可用至过期。新手势开始时读取策略。默认启用返回手势，距离阈值为 36%，可调范围为 25% 至 60%。
- 为已发布的稳定版或测试版 Host 修复设置 `hostPatch.version` 和 `hostPatch.sha256`。后者是当前 `channels.json` 中获准发布的平台归档摘要数组。按 `darwin`、`win32` 或 `linux`、正在运行的 Host 版本和通道筛选。只接受主次版本相同、同属稳定版或测试版且版本号更高的补丁。保留现有发布和签名检查。先在小范围验证，再扩大灰度比例。新安装默认开启自动下载，已有配置保留原选择。标记为 `[important]` 的版本需要用户确认。
- Nightly 使用上游 `main` 上通过[完整回归](nightly-builds.md)的提交。常规 Nightly 打包工作流需要启用 `NIGHTLY_STANDALONE=enabled` 并发布独立归档。在[当前清单](https://releases.ramulus.dev/nightly/manifest.json)中核对 `standalone`、`sha` 和 `desktopHostProtocol`。规则的 `channels` 必须为 `["nightly"]`，`hostPatch.version` 填入含 `-nightly.N` 的完整目标版本，`hostPatch.sha256` 只填获准发布的原生 Host `.tgz` 摘要。可用 `versions` 限定已安装的来源版本。目标主次版本必须相同，版本号和构建序号都必须更高。监督进程核对包内提交号，激活前再次确认发布状态。新版 Nightly 发布后，旧目标不再生效。此路径不会读取稳定版或测试版归档。
- 要停止自动分发，发布更高修订号并设置 `"disabled": ["hostPatch"]`。全局关闭手势使用 `mobileSwipeBack`。需预留轮询和 KV 传播时间。策略有效期为 1 至 720 小时。过期后手势恢复内置行为，停止授权新的自动补丁。用户仍可手动更新。停发不会撤销已完成的安装。可按 [Host 恢复流程](../architecture/host-continuity.md#单独更新-host)处理或发布更高版本的修复。

### 跨端发布修复

按改动位置选择原有构建流程。桌面端及其内置工作台走完整发版，托管服务和同源网页走 Host 归档，远程 PWA 走托管 Web 部署，原生应用走移动端构建与分发流程。共享工作台的改动需要为每个受影响的客户端构建。各端可以使用同一份源码提交，版本号可以不同。获批文件保持不可变。

从已审核的发布快照生成候选策略。以下命令将 JSON 输出到标准输出。请使用独立输出文件，与仓库中的策略比较，保留仍然需要的停发设置和人群限制。首次发布使用修订号 1，之后每次递增。

```sh
node scripts/release-policy.mjs plan --channel stable --manifest channels.json --web-worker sw.js --percent 10 --revision 1
node scripts/release-policy.mjs plan --channel nightly --manifest manifest.json --percent 10 --revision 2 --prefetch
```

每次生成都会读取仓库中的策略。先应用一份候选策略，再生成下一份。工具会选择该通道清单中的所有可用组件，包括沿用的历史版本。签名前检查组件版本并移除无意变更。稳定版和测试版可用 `--web-worker` 指定对应站点部署的 `sw.js`，纳入托管 Web 的独立日历版本和提交号。Nightly 从清单获取 Web 提交号和各平台归档。仅对直接分发的 Nightly APK 使用 `--prefetch`。

- 每条 `rollouts` 规则为一个组件和通道指定唯一目标版本，`percent` 为 0 至 100 的整数。可选的 `versions` 和 `platforms` 限制已安装的版本和平台。各安装实例或网页来源在本地独立分组。策略有效时，未指定规则的组件仍按原有方式更新。停发请将比例设为零或把组件加入 `paused`。删除规则会解除限制。
- 可用 `"paused": ["desktop", "web", "android", "ios", "cli", "host"]` 暂停所有已接入的更新路径。Host 规则的 `scope` 可选 `desktop`（默认）、`standalone` 或 `all`。停发会阻止新的更新提示或交接。已安装的版本、应用商店的分发和已缓存待浏览器关闭旧标签页后激活的版本，需要分别处理。
- 内置公钥的客户端检查和交接更新时需要重新获取并验证签名策略。先部署 Worker 和首份策略，再发布带公钥的客户端。到期前请续期。策略不可用、过期或无效时可能延迟更新。没有公钥的客户端沿用原有更新器。手动安装包、网页首次访问和直接访问软件仓库有各自的发布流程。
- 桌面端保留平台更新器，安装前再次核对归档。PWA 在缓存新应用外壳和主动刷新时执行校验。原生应用安装由商店和操作系统控制。Android Nightly 可预下载，不会主动打开安装器。全局 CLI 仍需运行 `ramulus-ai update --install`。
- SDK、Relay、插件 SDK 和插件生成器沿用 npm 发布流程。使用方通过自己的包管理器升级锁定的依赖，并通过自己的部署流程更新服务。客户端策略不能修改项目锁文件、替换正在运行的服务器或下发可执行脚本。

## 公开与校验（单一人工总开关）

1. 打开 `assemble-draft` 摘要中给出的 Draft Release 链接。
2. 审阅更新说明（公开前可直接润色）、各平台签名状态与附件列表，必要时下载签名包实机抽测。
3. 在 GitHub 页面点击 **Publish release**：
   - GitHub 自动将其锁定为**不可变 Release**并创建正式 `vX.Y.Z` 标签。
   - [Post-Release Distribution](../../../.github/workflows/post-release.yml) 自动在 `release` 环境下检出不可变标签 `refs/tags/vX.Y.Z` 并运行：
     1. 校验不可变 Release 与 `ramulus-ai-<ver>.tgz` 的 SHA-256，从不可变标签直接打包 4 个纯 JS 开发者 SDK，并通过 OIDC 批量发布全部 5 个公开 npm 包（`npm publish --provenance --tag latest|beta`，已发版本幂等跳过）。
     2. 跨标签串行分发。读取 Cloudflare KV 中的当前索引，只合并本次发布的通道。拒绝旧标签覆盖新标签，保留较新的组件和另一通道。Worker 从 `channels.json` 派生公开清单。各项 KV 写入和缓存传播需要时间。
     3. 并行核验 5 个 npm 包的版本、dist-tag 和来源证明，以及已配置的更新通道和下载链接。摘要分别列出两项结果，任一失败都会使分发任务失败。未配置 Cloudflare 时，摘要会标明跳过通道检查。

## Cloudflare 分发（`releases.ramulus.dev`）与官网（`ramulus.dev`）

- **`releases.ramulus.dev`** 运行 [infra/releases-worker/](../../../infra/releases-worker/README.md) 中的轻量 Worker：
  - `GET /channels.json`、`/stable.json`、`/beta.json` — 规范发布清单（60 秒边缘缓存、开启 CORS，主读 Cloudflare KV 并支持 GitHub Releases 自动回退）。
  - `GET /download/{stable|beta}/{target}` — `302` 跳转到当前版本精确文件（支持 `mac-arm64`、`mac-x64`、`win-x64`、`linux-appimage`、`linux-deb`、`linux-rpm`、`linux-driver-source`、`portable-linux-x64`、`portable-linux-arm64`、`android-apk`、`ios-testflight`）。
  - `GET /download/{stable|beta}/{target}.sha256` — 直接依据 `channels.json` 返回 `200 text/plain`（`<sha256>  <filename>`），无需在 GitHub Releases 堆砌逐文件 `.sha256`。
  - `GET /install.ps1[?channel=stable|beta]` — 返回可审计的 PowerShell 安装脚本，从 `channels.json` 下载 Windows 安装包并用 `Get-FileHash` 严格校验字节大小与 SHA-256 后启动用户级 NSIS 安装程序，避免浏览器 Mark-of-the-Web 触发的 SmartScreen 拦截。
  - `GET /v{version}/{filename}` — 当前 `302` 跳转到 GitHub Releases；未来只需绑定可选 `RELEASES_R2` 即可零改动切为 R2 零出口费直传。
- **`ramulus.dev`** 默认打开本地化稳定版下载页。测试版与 Nightly 各有独立页面。官网按组件各自验证过的版本固定下载链接。通道没有 APK 时，移动端区域提供网页版入口。十种语言的快速入门从 `docs/site/` 同步。
- 附加 APK 或 TestFlight 链接时，使用对应草稿的清单。仅修改 TestFlight 链接时也要重新生成 `channels.json` 和 `SHA256SUMS` 并签发证明。
- [公网下载巡检](../../../.github/workflows/release-health.yml)每八小时检查一次两个通道。分发后运行 `node scripts/release-probe.mjs <tag>` 验证发布通道。检查内容包括跳转、校验文本、平台更新清单，以及每个安装包的单字节范围请求。

## 桌面端更新器与代码签名

- **macOS（`beta` 与 `stable` 均强制正式签名）：** 每次 `scope=full` 发版均强制使用 Apple Developer ID 签名、通过苹果公证并为 `.zip`/`.dmg` 内的 `.app` 与 `.dmg` 本体装订公证票据，随后校验 Developer ID、团队标识、Gatekeeper（`spctl`）、`syspolicy_check distribution`、`/usr/lib/swift` 运行路径与 Finder 布局。同时发布 `.dmg`（人工安装）与 `.zip`+`.blockmap`（Squirrel.Mac 应用内增量自动更新的强制格式）。
- **Windows：** `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`、`WIN_SIGNER_SHA256` 全部留空时构建无签名安装包；三项配置齐全时自动启用签名并同时校验安装程序和 `win-unpacked/Ramulus.exe`。半配置会在预检阶段直接拦截。无签名场景下也通过多重设计把用户阻力降到最低：`requestedExecutionLevel: asInvoker` + `perMachine: false` 默认安装到 `%LOCALAPPDATA%\Programs\Ramulus` 无需管理员 UAC 弹窗；推荐 `irm https://releases.ramulus.dev/install.ps1 | iex`（或 `npx --yes --ignore-scripts ramulus-ai app`）自动校验 SHA-256 且无浏览器 Mark-of-the-Web SmartScreen 拦截；首次安装后所有应用内自动更新均由 `electron-updater` 静默完成。
- **更新清单与提醒策略：**

| 平台 | 正式版 | 测试版 | 应用内分发 |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | 一份清单覆盖两种架构的 ZIP；DMG 供手动安装 |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage；DEB 与 RPM 供包管理器安装 |

[桌面端更新器](../../../apps/desktop/src/main/updater.ts)按通道索引中的桌面端版本固定 GitHub 更新源，安装前核对两项摘要和平台签名策略。稳定版启动 30 秒后检查，随后每两小时一次。测试版启动 20 秒后检查，随后每小时一次。两者均在失败五分钟后重试。[Nightly](nightly-builds.md) 在启动 10 秒后首次检查，随后每 15 分钟检查一次。提醒模式发现新版本后立即提醒。手动检查与下载分开执行。[UpdateNotice.tsx](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) 保护未保存文件。无需重装桌面端即可单独更新本机 Host 的机制见[单独更新 Host](../architecture/host-continuity.md#单独更新-host)。

## 托管 Web

托管 PWA（`ramulus.app` 与 `beta.ramulus.app`）保持独立持续发布节奏（`YYYY.MM.DD.n`），与桌面端和 npm 标签解耦：

1. [CI](../../../.github/workflows/ci.yml) 以中性元数据构建远程 Web 包（`VITE_RAMULUS_WEB_MODE=remote`），并通过 [web.mjs](../../../scripts/ci/web.mjs) 校验 `apps/web/changes/*.json` 双语说明。仅上游 `main` 推送保留 `web-candidate-<attempt>`（CI 内零凭据）。
2. 私有 Cloudflare 部署线将 `main` 自动部署到 **`https://beta.ramulus.app`**（及 PR 预览链接），方便直接在真机手机、平板和桌面浏览器中验证配对、双标签升级与离线冷启。
3. 提升至 **`https://ramulus.app`** 时分配当日 UTC 日期号（`YYYY.MM.DD.n`）、把累积说明写入 `index.html` 与 `sw.js`，保留旧哈希 `/assets/*` 至少 7 天，再原子切换 `index.html` 与 `sw.js`。异常时可秒级切回上一份冻结入口。

### 编写 Web 更新说明

面向用户的 `ramulus.app` 可见改动需在 `apps/web/changes/<slug>.json` 新增一条双语记录（`level` 为 `"quiet" | "feature" | "important"`，`en` 与 `zh-CN` 各限单行 160 个 UTF-16 码元）。未发布条目会在多次 `main` 推送间累积并取最高级别，上线后清理。

## 移动端（iOS 与 Android）

[Release Mobile](../../../.github/workflows/release-mobile.yml) 作为异步商店轨道，在 `main` 或 `release/*` 上通过 `workflow_dispatch` 触发，并传入与主线一致的 `version`（如 `0.2.0` 或 `0.2.0-beta.1`，不再使用 `mobile-v*` 标签）。
- Android 签名构建从 `version` 写入 `ANDROID_VERSION_NAME` 并校验 APK/AAB 内嵌开源声明。
- iOS 签名构建从 `version` 的数字前缀写入 `MARKETING_VERSION`，仅当勾选 `upload_testflight=true` 且人工批准 `mobile-store` 环境后才上传 IPA 到 App Store Connect。详见 [apps/mobile/README.zh-CN.md](../../../apps/mobile/README.zh-CN.md)。

## 分发声明与钉死运行时

运行 `pnpm check:licenses`、`pnpm computer:check-licenses` 和 `node --test scripts/distribution-notices.test.mjs`。
- 5 平台 `uv` 与 `ripgrep` 版本及 SHA-256 统一维护在唯一文件 [scripts/runtime-pins.json](../../../scripts/runtime-pins.json)，由 [stage-release-runtimes.sh](../../../scripts/stage-release-runtimes.sh) 与 [distribution-notices.mjs](../../../scripts/distribution-notices.mjs) 共同读取。升级版本时同步更新 `runtime-pins.json` 与 `scripts/licenses/` 下的许可证原文。
- 每个镜像站点的 Linux 安装包旁须同时保留 `Ramulus-computer-source.tar.gz`，保障用户按 LGPL 2.1 重建替换 `wayland-protocols-plasma` 并通过 `RAMULUS_COMPUTER_BIN` 加载。

## 故障恢复与旧版平滑迁移

在 `main` 或 `release/*` 上手动发起 Release 失败后，[Mac 运行器不足恢复流程](../../../.github/workflows/release-recovery.yml) 会检查原始预检、确切尝试次数和该分支的最新请求。只有所有失败都来自原生 Mac 打包任务，且 GitHub 明确报告未能分配运行器时，才会在原运行中重试失败任务。任务必须没有运行器、未执行任何步骤，草稿组装也必须已跳过。含首次运行在内最多尝试四次，沿用原请求中已完成的包、签名检查和环境审批。

Release Mobile 仅在首个任务确认没有请求 TestFlight 上传或草稿附件更新时，才对 iOS 构建应用相同限制。签名错误、混合故障、原因不明的取消和重试耗尽须人工排查。恢复流程无法对外发布草稿、重试发布后分发或批准商店上传。

- **Draft 阶段发现问题：** 直接在分支修复后重跑 `release.yml`，自动覆盖尚未公开的 Draft，不浪费版本号。
- **`post-release.yml` 中途失败：** 先检查两个通道及各自的组件版本。选择已包含通道合并逻辑的受保护发行分支或标签，以 `tag` 参数传入待恢复的已公开标签。若发行环境允许 `main`，可执行 `gh workflow run post-release.yml --ref main -f tag=vX.Y.Z`。打包源码仍固定在已公开标签。重跑历史工作流可能覆盖整个索引。
- **已公开版本存在缺陷：** 严禁删除或移动 `v*` 标签；从 `main` 或 `release/*` 热修分支发布更高补丁号（若仅需修 Host/CLI/SDK 可直接走 `scope=host-npm`）。
- **旧版过渡（`0.1.0-beta.4` npm 与 `0.1.0` 桌面端）：** 已装 `0.1.0` 桌面端通过 GitHub Release 附带的 `latest*.yml` 直接升级；已装 `0.1.0-beta.4` npm 用户执行一次 `npx --yes --ignore-scripts ramulus-ai` 或 `npm i -g --ignore-scripts ramulus-ai@latest` 后，即全面切换到 `channels.json` 与统一 `v*` 发行线。
