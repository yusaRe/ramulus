# 验证

[English](../../en/engineering/verification.md) · [文档](../index.md) · [Nightly 构建与更新](nightly-builds.md)

编码 Agent 在本地分层开发时使用 [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md)，产品验收时使用 [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md)，提交、推送与跟进线上正式 CI 时使用 [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md)。

## 本地聚焦分层 vs 线上正式验证

日常在本机运行 `pnpm verify:local`，用 `pnpm verify:remote plan` 查看影响范围。尽早创建草稿 PR，让 Actions 执行依赖检查、包测试和构建，采集可重复的验收证据。合并前核对 PR 门禁，审查证据，并在对应平台补齐缺失的场景。

### 远程检查与本机复现

| 需求 | 入口 |
| --- | --- |
| 检查未提交文件 | `pnpm verify:local` 检查 Git 空白错误，对最多 80 个符合条件的文件运行快速 Biome 并列出超限文件。加 `--test apps/host/src/config.test.ts` 指定单个测试。另行审查暂存内容。 |
| 离线预览 | `pnpm verify:remote plan --json` 汇总相对本地 `origin/main` 的分支差异和已跟踪、未跟踪的改动。请先更新基线。预览不能证明未提交代码已通过检查。 |
| 检查已推送版本 | 优先使用现有 PR CI。获授权的上游写入者可用已登录的 GitHub CLI 执行 `pnpm verify:remote run --scope auto`。命令核对版本，不提交或推送，任务启动后即返回。 |
| 补充检查 | 可把 `auto` 换成 `host`、`ui`、`rust`、`desktop`、`mobile`、`platform`、`acceptance` 或 `visual`。用 `--scope visual --scenario library` 单独查看资源库，`shell` 查看工作台，`all` 同时查看两者。指定范围仅证明相应部分。 |
| 查询已有运行 | `pnpm verify:remote status <id> --wait 120` 查看各任务耗时和失败步骤，最多等待 3600 秒。退出码 2 表示仍在等待，1 表示失败或证据不可用。可按编号继续查询。 |
| 收集证据 | `pnpm verify:remote collect <id> --media` 将回执和选定产物放到新的私有临时目录。加 `--baseline <reviewed-visual-directory>` 可在本机生成同场景变化图片的 HTML 并排对比。成功时省略 `--media` 可减少下载。用 `pnpm --silent` 获取机器可读输出。将下载内容当作不受信任的数据。 |

[开发验证工作流](../../../.github/workflows/dev-verify.yml) 进入默认分支后才可调度。使用干净的上游任务分支，确保远端提交和主干基线一致。自动模式优先使用匹配的 PR CI。没有 PR 时使用[影响范围计算脚本](../../../scripts/ci/plan.mjs)。指定范围时单独调度。外部贡献者使用普通 PR CI。离线或无权限时记录待验项，按需局部复现。不要为使用 CI 上传私人工作。

同一分支、提交、主干版本、范围和场景可复用开发运行。新版本只替换同一分支同一范围和场景的开发任务。本机请求标记防止关联工作树重复提交。响应不明时先查询 Actions 历史，再重做同一查询。确认没有对应运行后，才清理该请求的标记。失败时查看具体步骤，在安全的情况下重跑同一提交的受影响任务。部分重跑仍需最新的门禁回执。仅当 GitHub 在同一运行中保留了同一成功任务，且提交、执行机器及起止时间均一致时，才可复用之前的 H5 产物。回执列出来源产物名称。无法核实证据时完整重跑。过期、取消或缺失的证据不可复用。

回执记录仓库、事件、提交、受测版本、计划、结果、运行及尝试编号。区分 PR 提交、实际测试的合并版本和主干推送版本。开发运行不能作为合并或发布资格。回执保留七天，视觉与脱敏验收报告保留三天。请在 PR 中保留审查结论和必要的脱敏媒体。H5 截图覆盖桌面、平板和手机，分别使用英文浅色与中文深色。检查实际画面，包括失败截图。若生成 `navigation.mp4`，它按原始节奏回放菜单交互采样帧。可在 `visual.json` 中查看采集状态和累计 API 请求数。补齐其他状态、动效、语言、原生交互和真实集成。截图成功后仍需视觉审查。

用 `pnpm verify:budget` 查看本机正在使用的验证名额。默认每个用户在同一 Git 仓库的关联工作树中共享一个名额。验证脚本、根目录构建、测试和类型检查命令、Rust 构建及测试、指定的本机测试参与协调。`pnpm accept:env` 与 `pnpm accept:mobile boot|build` 独立于这套协调器，因此即使验证名额已占用，也可以启动验收环境。验收环境仍遵循自己的隔离目录、TTL 清理、构建并发、模拟器生命周期和退出清理规则。绕过这些入口的命令和已在运行的模拟器独立运行。下文的 Vite 构建控制仍然生效。

各工作进程应统一设置 `RAMULUS_VERIFY_SLOTS` 和 `RAMULUS_VERIFY_WAIT_MS`（默认 30000）。多个克隆可将 `RAMULUS_VERIFY_DIR` 指向相同的私有绝对路径。本机重型验证初始限制为一个 Turbo 任务（`RAMULUS_VERIFY_TURBO`）、两个 Vitest 工作进程（`VITEST_MAX_WORKERS`）、两个 Cargo 编译任务（`CARGO_BUILD_JOBS`）。超时会报告占用者。不要删除协调文件来释放活跃名额。下一次申请会检查进程及隔离环境状态。GitHub 任务独立运行。

### PR 视觉证据

用 `pnpm verify:remote plan` 中的 `plan.visualReview` 查找可能受影响的界面，并核对实际差异。截图待补时可先用草稿启动 CI。请求评审或合并前，在摘要后的 `## Visual changes` 中展示改动对应的状态。一般改动放一两张代表图，视觉修复放同一场景的前后对比，交互流程放短视频。录制失败时说明原因并提供关键帧。图注注明平台、视口、主题以及模拟数据、裁剪或采样情况。完整矩阵和临时 Actions 链接保留在验证部分。

先检查已收集的素材。通用导航截图无法展示编辑冲突或更新恢复。缺失状态用隔离工作区和虚构数据补拍。检查最终画面、元数据和音轨中的隐私信息。隐私或采集问题未解决时，在草稿中注明阻塞原因。

可使用 GitHub 编辑器，或在可信检出中运行工具。将变量替换为 PR 编号、实际拍摄版本和文件路径。只有 `publish` 会写入 GitHub，执行前需已获该 PR 的更新授权。

```sh
pnpm pr:visual prepare --pr "$PR" --capture "$HEAD_SHA" \
  --media "$SHOT" --caption "H5 草稿恢复，390 × 844，深色，模拟冲突"
pnpm pr:visual publish --pr "$PR" --dir "$DIRECTORY" --reviewed "$REVIEW_DIGEST"
pnpm pr:visual check --pr "$PR"
```

- 按展示顺序重复 `--media` 和 `--caption`，支持 PNG、JPEG、GIF 和 MP4。对比时再用 `--before "$OLD_SHOT" --baseline "$OLD_SHA"` 标明旧图及其版本。提交编号使用完整 SHA。`--capture` 声明本地拍摄版本，须与当前 PR 提交一致。
- 使用 PR CI 素材时传入 `--collection "$DIRECTORY_FROM_COLLECT"`，从该目录的视觉产物中逐个选取文件。当前素材全部来自该集合时可省略 `--capture`。开发验证仅作补充。
- `prepare` 返回 `directory`、`reviewDigest` 和 `gaps`。只选择 CI 素材且仍有界面未覆盖时，须先补拍再发布。在该私有目录中对比 `original.md` 和 `body.md`，检查 `selection.json` 和**每个选中的文件**，再把目录和摘要传给 `publish`。摘要将审查结果与预览及文件内容绑定。将下载的素材视为不可信数据，禁止用上传凭据运行 PR 代码。
- 工具只管理 `<!-- ramulus-visual:start -->` 和 `<!-- ramulus-visual:end -->` 之间的区域。在执行 `gh pr edit --attach` 前检查正文和版本，完成后回读结果。上传期间避免并发修改。遇到失败或结果不明时，先核实线上正文并重新准备。工具会复用内容相同的已管理附件。提交更新后重新检查受影响的状态。
- 无 CLI 附件权限时使用 GitHub 编辑器。嵌入带描述性替代文字的图片，或为视频添加说明并把附件地址单独成段。检查画面后另起一行写 ``Reviewed at `<完整 PR 提交 SHA>` ``。误报时可用 `No visible change — <具体原因>` 说明免附理由，并保留版本审查行。无关改动可省略整个区域。

独立的只读工作流 `PR visual evidence` 在编辑 PR、推送和切换草稿状态时给出提示。本地 `check` 在缺失、待补或过期时返回非零退出码。工具仅检查结构与版本，相关性、隐私和视觉质量仍需评审者检查。现有 `CI gate` 和发布规则保持不变。

## 日常流程

1. **首次或换环境先体检。** 运行 `pnpm doctor:dev` 检查钉死的 Node/pnpm 与可选工具链（Rust、Chrome、Android SDK、Xcode simctl），再按[本地开发指南](../../../README.zh-CN.md#本地开发)启动项目。
2. 本地运行 `pnpm verify:local`，通过 `pnpm verify:remote plan` 核对涉及的场景。
3. 标记需由 PR CI、专项开发任务和本机补验的项目。合并前审查证据。
4. **检查提交内容。** 先看 `git status --short`，只暂存本次改动，再运行 `git diff --cached` 和 `git diff --cached --check`。不要提交本地会话、日志和凭据。
5. **推送短期任务分支，向 `main`（热修向 `release/*`）提交 PR。** 创建或更新 PR 时会启动 [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml)。记录运行链接、待验收项，并在适用时附带脱敏的视觉证据（见 [UI 验证](#ui-验证)：涉及动画、复杂交互、多步交互流程或动态视觉效果时最好附短视频；涉及前端或样式改动时最好附截图或前后对比；图片有助于理解时也建议配图）。同时按尽力而为原则填写 `AI disclosure` 小节，列出本次 PR 涉及的已知 Agent/运行时、模型与思考强度（`thinking effort`）——包括可能用到的编排图（graph）、工作流（workflow）、子 Agent 或中途切换（涉及多 Agent 编排时优先附 Mermaid 流程图，其次用表格；简写或省略也可，但若 AI 有实质参与则不建议，且无需穷尽每一次细小或临时调用；见 [CONTRIBUTING.md](../../../CONTRIBUTING.md#ai-disclosure)）。合并后，确认目标提交已通过 `CI gate`，再按[发版指南](releases.md)操作。

### CI 覆盖范围

每个任务使用独立分支，每位并发写入者使用独立工作树。仅推送功能分支不会自动启动 CI。

| 触发时机 | 执行内容与证据 |
| --- | --- |
| [向 `main` 或 `release/*` 提交 PR](../../../.github/workflows/ci.yml) | 先运行无需 `pnpm install` 的轻量 `plan` 任务，随后并行展开策略校验（`check`：PR 增量 gitleaks 密钥扫描、Biome 类型感知 lint、架构边界、Knip 依赖审计、许可证、CI/发布/本地验证/运行时钉死契约和双语链接）、受影响包验证（只读恢复 Turbo 缓存）、Host（×3）与 Workbench（×4）分片测试（输出 GitHub Actions 注解并在失败时上传 JUnit 报告）、受影响的 Linux 产物构建与体积报告、Linux Xvfb Electron 启动与 preload 冒烟（触及桌面端时）、隔离 Host/H5 恢复 + 无头浏览器挂载 + 独立 CDP 平板几何巡检 + 多 Host/Relay 冒烟（保留脱敏结果和所选 H5 截图）、自动发现 15 crate 的 Rust `cargo-nextest` 检查、命中的移动原生专项检查；当改动触及 Host 存储/启动、CLI、Desktop 主进程/打包、`host-service`、npm launcher 或锁文件时自动触发 [Windows 运行时与迁移防线](../../../.github/workflows/ci-platform.yml)（为 PR 贴 `test-cross-platform` 标签可按需同时启用 Windows 与 macOS）。新版本取代上次 PR 检查。 |
| 推送 `main` 或 `release/*` | 执行全历史密钥扫描、全工作区回归（并回写共享 Turbo 缓存）、三端构建与体积门禁 + Linux Xvfb Electron 冒烟、完整 Host/H5/平板/多 Host 冒烟以及适用的 Rust/移动原生检查。凡在 `main` 或 `release/*` 上通过 `CI gate` 的提交均可供 `release.yml` 发版，不受后续新提交打断。 |
| [独立 Nightly](../../../.github/workflows/nightly.yml) 每日新加坡时间 03:23、11:23、19:23 开始的时段各运行一次，也可手动触发 | 源码未变时，`scripts/ci/nightly-plan.mjs` 通常仅选择 npm 与 RustSec/OSV 依赖审计。主线有新提交、确认漏触发打包或指定 `force=true` 时执行完整回归。覆盖冷缓存工作区测试、三端构建与体积预算、Linux Xvfb Electron 启动、隔离 Dev-H5、**Prod-H5 `/pair#<code>` 配对 Cookie 与刷新持久化**、平板 CDP、多 Host/Relay 冒烟、媒体性能基准、Linux/macOS/Windows `cargo-nextest`、[Windows 与 macOS 运行时、SQLite 迁移与 Desktop 打包预检](../../../.github/workflows/ci-platform.yml)和 Android。macOS 运行时检查与 Rust 检查并行。手动回归在客户端构建成功后启动 iOS 检查，通过后才有打包资格。定时完整回归通过后，[Nightly iOS](../../../.github/workflows/nightly-ios.yml) 与打包并行。[Nightly 告警](../../../.github/workflows/ci-nightly-alert.yml)跟踪 `main` 上的回归和打包结果，并独立检查交付期限。每周 [CodeQL](../../../.github/workflows/codeql.yml) 与 [Dependabot](../../../.github/dependabot.yml)（7 天冷静期）覆盖静态分析与分组依赖更新。 |

向 `main` 提交 PR 时，`CI gate` 无需等待 `PR advisory`。该任务检查格式、导入排序、未使用的文件与导出，并按计划采集 H5 外壳和资源库的画面。Biome 的 lint 警告和构建产物体积超限也只作提示。lint 错误、依赖问题、构建失败和平板布局回归仍会阻止合并。需要的视觉证据须单独审查，缺少截图时视觉验收仍待完成。向 `release/*` 提交的 PR、受保护分支推送、手动 CI 和 Nightly 保持严格检查，未解决的警告仍可能影响发版资格。

[验证范围计算脚本](../../../scripts/ci/plan.mjs)无需安装依赖即可对 PR 使用基准 SHA、对主干推送使用推送前的提交，同时检查文件重命名的新旧路径，并直接基于 `package.json` 清单解析受影响包及传递依赖方（与 Turbo 的 `transit` 测试/README 边界保持一致）。共享 Core、包清单、测试夹具、内置资源或未分类的根目录输入变化时，扩大到整个工作区。无法确定差异时运行全部检查。只改文档或 CI/本地验证规则测试时，仅运行范围计算、基础检查和最终门禁。只改 Web 时执行 Web 测试、Web 构建和 Host/H5 + 平板 CDP 冒烟；修改 Workbench 还会构建其他消费端并跑 Electron Xvfb 启动冒烟；改动 Relay 或 `relay-transport` 自动触发多 Host/Relay 冒烟。可运行 `pnpm verify:changed --dry=json` 查看本地任务选择。

[Host/H5 冒烟](../../../scripts/accept-env.ts)使用临时数据目录，验证 WebSocket 来源、离线与恢复、重启后工作区数据保留，并通过 `--browser-smoke` 启动系统无头 Chromium 验证首屏挂载、零未捕获异常与零控制台错误，按需叠加独立 CDP 平板几何巡检（`--tablet-cdp`）、多 Host + 回环 Relay 重启恢复（`--multi-host`）以及构建态 Prod-H5 `/pair#<code>` Cookie 持久化（`--prod-h5`）。[Electron 冒烟](../../../scripts/ci/smoke-electron.mjs)在无头 Xvfb 下启动构建出的桌面端二进制连接隔离 Host，断言 `window.ramulusDesktop` preload 桥暴露、`#root` 挂载且零控制台/未捕获异常。[Rust CI](../../../.github/workflows/ci-rust.yml)跨 Linux、macOS 和 Windows 强制检查许可证、格式化（`cargo fmt --check`）、Clippy（`-D warnings`）、守护进程编译、Linux 驱动源码归档，并通过 `node scripts/computer-test.mjs --ci --locked --runner nextest --profile ci` 自动发现并运行全部 15 个工作区 crate 中与当前 OS 兼容的测试（涵盖 `ramulus-computer`、`ramulus-computer-linux`、`ramulus-computer-runtime`、`ramulus-media-*` 与 `ramulus-relay-core`）。

平台专属改动分别触发 [iOS 模拟器启动](../../../.github/workflows/ci-ios.yml)或 [Android 调试 APK 检查](../../../.github/workflows/ci-android.yml)。共享移动端工具或 Capacitor 配置变化时，两端使用同一份移动端资源包并行验证。iOS 模拟器冷启动最多等待六分钟，安装、启动和关闭都使用启动时返回的同一设备标识。PR 检查不接入签名密钥、个人运行器或真实模型凭据。界面渲染、平台交互手感、外部 Agent、升级与持久化恢复仍按[验收分级](#验收分级)在本地另行验证。

[运行器选择任务](../../../.github/workflows/ci-macos-runner.yml)通常使用 Apple 芯片（`macos-15`）。Nightly 默认将运行时检查分配到 Intel（`macos-15-intel`），与 Rust 并行。首次手动运行 Nightly 时，如果本轮只有一个资源池存在等待至少一分钟的任务，iOS 会选择另一个池。其余情况下，选择任务会从最近十次失败记录中筛选本仓库的 CI、Nightly 回归、iOS 和打包任务，以及手动触发的正式发布和移动端发布任务。Nightly 打包只看 `main`，发布工作流只看 `main` 或 `release/*`。同一分支回看两小时，其他分支回看一小时。如果 macOS 任务被取消、没有分配运行器且没执行任何步骤，下次检查会改用另一个池。重试时查询上一次尝试。查询失败时使用 Apple 芯片。Intel 检查只覆盖 x86_64，打包仍覆盖两种架构。

Nightly 将 Linux 构建的同源 Web 和 Desktop 前端交给 Windows 和 macOS 做打包预检。各平台先核对提交、Web 模式和文件摘要，再在本机准备原生资源。缺少产物时在本机构建，校验失败则终止任务。iOS 任务在编译期间启动模拟器，等两者都成功后再安装应用。

如果本次检查也未分配到机器，重跑对应的 **Select macOS runner** 任务及其下游任务。选择任务会读取上一次尝试的记录。单独重跑失败的 macOS 任务会沿用之前的选择。

### 维护者 Mac 补跑

如果托管资源仍不可用，先核对上次运行结果和已预留的版本，再用 `macos_fallback` **手动发起新运行**。原运行保留原结果。PR、定时运行和重试继续使用 GitHub 托管运行器。托管 Linux 任务会核对上游仓库、受保护分支、工作流，以及发起人当前是否具有 **Maintain** 或 **Admin** 角色。默认选项为 `hosted`。

| 工作流 | 选项 | 范围 |
| --- | --- | --- |
| Nightly | `ios`、`runtime`、`rust` 或 `all` | 在 `main` 完整回归中选择由维护者 Mac 执行的检查 |
| Nightly iOS | `ios` | 在 `main` 指定完整 Nightly 的运行编号和成功的尝试次数，复查原移动端产物 |
| Nightly Build 或 Release | `arm64` 或 `x64` | 仅接管对应原生架构的 Desktop 和 Host 任务。Release 也支持受保护的 `release/*` 分支 |

例如，独立模拟器检查使用的产物保留一天。在产物有效时，将 `RUN_ID` 和 `ATTEMPT` 设为**上游 Nightly** 的运行编号和尝试次数，执行以下命令。

```sh
gh workflow run nightly-ios.yml --repo ramulus-ai/ramulus --ref main \
  -f regression_id="$RUN_ID" -f attempt="$ATTEMPT" -f macos_fallback=ios
```

1. 在新运行的 **Maintainer Mac** 摘要中核对发起人、工作流提交和源码提交，等对应任务进入队列。产物过期时重新发起完整 Nightly。
2. 每个排队任务使用可信硬件上的全新一次性 macOS 虚拟机，安装 Xcode 及对应的 SDK 或模拟器运行时。虚拟机不接入个人账户、共享目录或内网。阅读 [GitHub 对公开仓库的安全建议](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners)。仅使用受信任且适合构建相应产物的机器。
3. 在虚拟机中解压官方 GitHub Actions 运行器。从已审核的工作流提交复制[启动脚本](../../../scripts/ci/run-maintainer-mac.sh)，放到运行器目录之外。在运行器目录执行摘要中的命令，将路径替换为脚本的实际位置。由仓库管理员在提示时提供[短期注册令牌](https://docs.github.com/en/rest/actions/self-hosted-runners#create-a-registration-token-for-a-repository)。凭据不得写入日志或工作流输入。遇到替换已有运行器的提示时拒绝。
4. 脚本注册只执行一个任务的临时运行器，只添加本次运行对应的目标标签。[任务前置脚本](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts)在检出前核对任务身份。标签公开，其他工作流可能占用本次名额。到 Actions 查看结果，无论成败都销毁虚拟机，并清理本目标残留的运行器注册。中断后先检查哪些任务已经完成，再发起新运行。

签名打包还要求仓库变量 `MAINTAINER_MACOS_SIGNING=enabled` 和现有签名环境。仅为获准签名的机器开启，恢复后删除变量。原有打包、签名、公证和发布检查全部保留。

### 合并规则与故障恢复

[主干规则集](../../../.github/rulesets/main-ci.json)与[热修分支规则集](../../../.github/rulesets/release-branches.json)要求通过 PR 合并，分支须同步最新目标分支、解决审查对话并通过唯一必需的 GitHub Actions 检查 `CI gate`；[发布标签规则集](../../../.github/rulesets/release-tags.json)防止删除或篡改已公开的 `v*` 标签。该检查逐项对照计划与必需任务的结果。必需任务缺少结果、取消、失败或意外跳过都会阻止合并。默认无需人工批准。授权、存储迁移、工作流和发布相关变更请熟悉该领域的维护者复核。首次贡献者的 fork PR 可能需要维护者先核对工作流和构建脚本，才能运行只读 CI。签名和发布另走[发版指南](releases.md)。

按[生效的主干规则](https://github.com/ramulus-ai/ramulus/rules/29388277)核对 PR 提交和必需检查。如果主干前进，在 GitHub 更新分支或在本地合并最新主干并重新推送。重新审核新提交并等待检查通过。获准压缩合并后，将 `PR` 设为编号，`SHA` 设为审核过的完整分支提交。

```sh
gh pr checks "$PR" --required --watch &&
  gh pr merge "$PR" --squash --match-head-commit "$SHA"
```

确认 PR 状态为 `MERGED` 后，按最终主干 SHA 查找推送触发的 CI。如果检查一直待定，核对 PR 最新提交、工作流审批、合并冲突和 PR 触发器。基础设施故障可在同一提交重跑。日常合并不使用管理员绕过。

首次启用规则前，先让工作流在主干上运行成功。管理员在干净的主干提交上用 `node scripts/ci/protect-main.mjs` 预览，首次启用时运行 `node scripts/ci/protect-main.mjs --apply`。脚本对已有规则集只做展示。修改已有规则时，在 GitHub 审查变更，用 `gh api repos/{owner}/{repo}/rules/branches/main` 核对生效规则。触发器损坏且阻塞所有修复时，管理员可暂时仅停用 **Require tested integration on main**，修复工作流、确认主干通过后重新启用。保留原有历史与发布标签保护。

| 本地专项检查 | 命令 |
| --- | --- |
| 开发环境体检 | `pnpm doctor:dev` |
| Web 测试 | `pnpm --filter @ramulus/web test` |
| Host 快单测 vs 重集成测试 | `pnpm --filter @ramulus/host test:unit` / `test:integration` |
| Workbench 快单测 vs 重性能/审计测试 | `pnpm --filter @ramulus/workbench-ui test:unit` / `test:heavy` |
| Relay Rust↔TS 黄金向量对齐 | `pnpm --filter @ramulus/relay-transport test` |
| 文档双语一致 | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` |
| CI、本地验证规划与分发契约 | `pnpm exec node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` |
| 传输、重启、无头挂载、平板 CDP 与多 Host | `pnpm accept:env smoke --skip-screenshots --browser-smoke --tablet-cdp --multi-host --json` |
| Electron 桌面端无头启动与 preload 冒烟 | `node scripts/ci/smoke-electron.mjs --json`（无头 Linux 前置 `xvfb-run -a`） |

失败时先看相应任务的 JUnit、`acceptance-<run>-<attempt>` 或 Electron 日志，再定向复现，并记录修复后的新提交及结果。

## 代码检查

| 检查 | 层级 | 命令 |
| --- | --- | --- |
| 日常编辑 | 默认 | `pnpm verify:local` |
| 相关测试或整包测试 | 离线或复现 | `pnpm verify:fast`、`pnpm verify:changed`（`--direct` 仍会执行入选包的全套测试） |
| 全工作区检查，不含构建（本地罕用，线上 CI 负责全量） | 全量兜底 | `pnpm verify` |
| 改动文件快 Biome + 架构边界 | L0/L1 | `pnpm check:fast` |
| 全仓零警告类型感知 Biome、架构边界与 Knip 死代码 | CI / `--full-check` | `pnpm check` |
| 工作区检查加许可证和集成图标检查 | CI `check` | `pnpm check:ci` |
| 类型检查 | L0 | `pnpm typecheck`，或 `pnpm --filter @ramulus/<name> typecheck` |
| 单元 / 集成 / 相关文件测试 | L0 | `pnpm --filter @ramulus/<name> test <file>`、`test:unit`、`test:related` 或 `pnpm test` |
| 仅检查 lint 规则 | L0 | `pnpm lint` |
| 跨文件死代码与未使用依赖 | CI / `--with-deadcode` | `pnpm lint:deadcode` |

`pnpm verify:fast` 对比未提交与未跟踪改动相对 `HEAD` 的差异（工作树干净时自动回退对比 `origin/main` / `main` 的 merge-base），仅对改动文件跑 `biome.fast.json`（约 0.3s，把两条全仓项目图 nursery 规则留给 CI）、只对直接改动包跑 `typecheck`、用 `vitest related --run` 只跑与改动文件有依赖关系的测试，并自动按需补跑 `docs-i18n`、CI 契约、许可证或直接改动 Rust crate 测试。

`pnpm verify:changed` 将工作树与 `origin/main`（或本地 `main`，可用 `--base <ref>`、`--staged` 或 `TURBO_SCM_BASE` 覆盖）的合并基点比较。默认采用快速 Biome + `lint:arch`，当包清单/配置/删除文件变动时自动加跑 Knip（改动根目录 lint/TS 配置或显式传 `--full-check` 时升级全仓 `pnpm check`），再通过 Turbo 执行受影响包 `typecheck` + `test`（传 `--direct` 可在本地跳过传递消费方扩散），并自动补跑命中的专项检查。追加 `--dry-run` 或 `--dry=json` 可预览任务选择。

Turbo 按包缓存成功的检查结果，并把传递依赖的工作区源码纳入任务输入。共享契约变化时，相关依赖包的结果会重新验证。用 `pnpm verify --force` 强制重新执行已缓存的任务，或用 `--concurrency=2` 在资源有限的设备上降低并行度。

多个工作树共用一台机器时，可在 `~/.config/ramulus-build/serialize` 中写入正整数，设置同一用户的 Workbench 前端构建并发上限。例如，写入 `2` 允许两份构建并行，第三份等待；空文件表示一个名额。使用项目 Vite 配置的 Web（含 fixtures）、移动端和桌面渲染进程构建跨工作树共享名额。构建完成或进程退出时会释放名额。开发服务器和预览独立运行。删除该文件即可对后续构建关闭限制。

在 macOS 上，可在 `serialize` 旁创建空文件 `memory-pressure`，按系统内存压力自动调整并发。压力正常时使用配置的上限；出现警告时，已有前端构建全部结束后才启动下一份；压力严重时暂停启动。无法读取压力时按一个名额处理。等待中的构建每两秒复查一次，已运行的构建继续执行。

有测试套件的包均声明 `test` 脚本（`@ramulus/host` 另提供 `test:unit`、`test:integration`、`test:related`；`@ramulus/workbench-ui` 另提供 `test:unit`、`test:heavy`、`test:related`）。单文件验证可用 `pnpm --filter @ramulus/host test src/host.test.ts`。已安装 Agent 的握手检查需要显式开启，用 `RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts` 在 Turbo 缓存之外运行。

### Rust 原生驱动（`native/computer/`）

Rust 优先使用 PR CI 或 `pnpm verify:remote run --scope rust`。下表的本地命令仅用于复现或补充验收。

| 改动范围 | 可选本地检查 / 构建 | 日常本地避免执行 | 线上 CI（`ci-rust.yml`） |
| --- | --- | --- | --- |
| 仅改 TS 层 Computer 代码（`apps/host/src/computer/`、`apps/desktop/src/main/computer.ts`、`packages/client/`、`packages/workbench-ui/`，未改动 `native/computer/`） | `pnpm verify:local` 与对应 TS `computer*.test.ts(x)`；如需 T2/T3 联调直接复用已有二进制（`RAMULUS_COMPUTER_BIN` / `--skip-cargo`） | `pnpm computer:build`、`pnpm computer:test`、`pnpm computer:check-licenses`、`cargo test` | 完全跳过 `ci-rust.yml` |
| 仅改 Rust 纯逻辑 / 契约 / 媒体 / 中继 / 渲染（`ramulus-computer-contract`、`core`、`motion`、`overlay`、`ramulus-media-*`、`ramulus-relay-core` 或 `uia` 策略库） | `pnpm computer:test --changed --direct`（或 `pnpm computer:test -p <crate> -- <filter>`，会自动附带 `cargo check -p ramulus-computer`） | 不带 `-p` 的 `cargo test` / `--workspace`、`cargo build --release`、重型 T3 串流实测 | 三端运行 `computer-test.mjs --ci --locked --runner nextest` 全覆盖本平台兼容 crate |
| 改动 Rust 依赖或清单（`native/computer/Cargo.toml`、`crates/*/Cargo.toml`、`Cargo.lock`、`deny.toml`） | `pnpm computer:check-licenses` + `pnpm computer:test --changed` | 在纯 TS 改动时跑许可扫描，或无故触发 `--release` | 强制 `check-licenses.mjs`、`cargo fmt`、`clippy -D warnings` 与全平台 `nextest` |
| 改动 daemon 入口、IPC/媒体通道、运行时或平台后端（`ramulus-computer`、`ramulus-computer-runtime`、`ramulus-computer-macos`/`windows`/`linux`、`helpers/`） | 本机 OS 下跑 `pnpm computer:test --changed` → debug 版 `pnpm computer:build` → T3 实机验证（仅按需加跑命中的 `-- --ignored <name>` 硬件用例） | 跑其他 OS crate 测试、全量 `cargo test --workspace`、`cargo build --release` | 平台专属 crate 仅触发对应 OS runner，共享改动触发三端 |
| 跨 crate 重构、Rust 工具链/工作区共享依赖升级或发版打包 | `pnpm computer:test --ci`（本机平台）与/或 `cargo build --release`、`prepare:bundle`、发版多平台矩阵 | 普通功能或缺陷修复验收 | 三端完整 `ci-rust.yml` + `release.yml` 签名构建 |

## 验收分级

代码检查只是底线，不等于产品验收。验收深度按改动触及的边界分级，**各级别可叠加组合**：

| 级别 | 改动范围 | 最低验收要求 |
| --- | --- | --- |
| **T0 · 纯逻辑与契约** | 纯规则、Schema、模型、`i18n`、`native/computer/` 纯逻辑 crate | `pnpm verify:local`、受影响的 CI 检查和定向回归测试。 |
| **T1 · 前端样式与 UI** | Workbench CSS、Token、主题、组件、布局、动效 | T0 + 真实渲染的多状态/多视口/多主题截图，逐张视觉核验，发现问题修复后复截（涉及动画、复杂交互、多步交互流程或动态视觉效果时建议补录短视频）。 |
| **T2 · 全链路功能** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0（涉及 UI 时叠加 T1）+ 隔离真机实例端到端实测：真实入口操作、核验 UI/CLI 反馈与 Host 落盘/回执/SSE、刷新/重启持久化，以及至少一条负向或恢复路径。 |
| **T3 · 原生壳边界** | Electron main/preload/毛玻璃/`<webview>`/本地服务管控、`native/computer` daemon/IPC/平台后端、Capacitor 插件 | 仅在改动确实触及原生壳边界时升级；必须在目标原生运行时实测（隔离 `--mode desktop` 优先由外层 `ramulus computer` 在已确认的测试窗口中操作，必要时回退 Cua；改动 `native/computer/` 时重编 debug 版 `ramulus-computer` 实测，仅改 TS 层则复用已有二进制；Mobile 使用项目内置 `pnpm accept:mobile` 驱动 Android 模拟器 / iOS 模拟器）；浏览器不能替代。 |
| **T4 · 外部 Agent 与真实回合** | Agent 适配器、流式回合、权限/提问转发、Fork、Skill+CLI、Worktree、编排、Native Sync | 确定性协议夹具、改动探测/目录时跑 `RAMULUS_LIVE_AGENTS=1` 握手，且在环境具备授权运行时与模型时跑通至少一次受控真实隔离回合。 |
| **T5 · 恢复、多 Host 与 Relay** | SQLite 事务、命令回执、崩溃恢复、Worktree 围栏、设备配对/撤权、Relay/弱网 | 真实存储/进程切点中断恢复实测；仅在触及多 Host 配对/撤权、路由切换、跨 Host 调度或 Relay 故障恢复时升级使用 `--mode multi-host [--peers N] [--relay]`。 |

## 全链路实测

当改动跨越进程、存储、网络或外部运行时边界时，必须在真实隔离实例上跑通闭环，不能仅依赖 Mock 或合成夹具：

- **本地补验环境（`pnpm accept:env`）**：未覆盖的 T1/T2/T4/T5 场景通过 `pnpm accept:env up --name <task> --root <temp-root> --json` 一键拉起独立测试端口 Host + 开发态 H5（Vite HMR、回环鉴权 HTTP/SSE/WebSocket 代理、`/fixtures.html`、仅开发态生效的 `?skipOnboarding=1&appearance=...&locale=...` 验收直达参数、实时弱网/断流故障注入 `pnpm accept:env fault`、一键端到端巡检 `pnpm accept:env smoke` [可选 `--browser-smoke`、`--tablet-cdp`、`--prod-h5`、`--multi-host`]、预置临时 Git 工作区、`<envDir>/bin/inner-ramulus` CLI 封装与自动超时清理看门狗）。**只有非常有必要时**（改动确实触及 Web 生产构建/配对 Cookie、Electron 主进程/毛玻璃/`<webview>`/服务管控、多 Host 路由/Relay 转发或 Capacitor 原生桥）才升级到 `--mode prod-h5 --build`、`--mode desktop`、`--mode multi-host [--peers N] [--relay]` 或项目内置 `pnpm accept:mobile` 模拟器验收（含 Android 调试 WebView CDP `webview-eval`/`webview-console` 与 iOS 模拟器 `ramulus computer` 交互桥接）。
- **外层驱动与内层被测严格分离**：在 Ramulus 会话（`RAMULUS_AGENT_TOKEN`）中验收时，外层 `"$RAMULUS_CLI_BIN"` 仅用于驱动自动化工具（`browser`、`computer`、`genui`）；所有针对被测 Host 的查询与变更都通过 `<envDir>/bin/inner-ramulus`（或 `pnpm accept:env cli --name <task> -- ...`）执行，避免外层绑定凭据误连主 Host。
- **确认源码一致性**：确保启动的 Host、CLI、Web/Desktop 构建产物或 `ramulus-computer` 二进制与当前改动源码及独享端口一致。测试刚用 `pnpm computer:build` 编出的 debug 版 `ramulus-computer` 时，需显式传入 `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"`（或设置 `RAMULUS_COMPUTER_BIN`），因为默认查找顺序优先命中 `target/release`。
- **彻底隔离状态**：使用任务独享的 `RAMULUS_HOME`（会自动将个人空间、Companion 与托管 Worktree 隔离在 `<RAMULUS_HOME>/spaces` 下；按需可用 `RAMULUS_SPACES_DIR` / `RAMULUS_PERSONAL_DIR` 覆盖）、非默认 `--port`（严禁 `4317`），以及放在仓库之外的临时工作区或隔离原生 Agent 配置目录（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`）。不得触碰用户真实的 `~/.ramulus`、`~/Ramulus`、常驻托管 Host 或真实工作区。
- **双向核验与持久化**：从真实用户入口触发流程，同时核验前端/CLI 表现与 Host 权威状态（`inner-ramulus ... --json`、回执、SQLite/文件/Git、SSE/WebSocket 推送），并通过刷新页面或执行 `pnpm accept:env restart-host --name <task> --json` 确认持久化正确且无重复副作用。
- **覆盖负向边界与运行期卫生**：至少验证一条相关的校验失败、越权拒绝、取消中断或原 `commandId` 回执恢复路径；确认无未捕获 Console 报错、异常失败请求/SSE 重连死循环、未处理 Host 异常或残留子进程，完成后通过 `pnpm accept:env down --name <task> --json` 清理。

各表面的隔离启动与清理配方见 [e2e-recipes.md](../../../.agents/skills/ramulus-acceptance/references/e2e-recipes.md)。

## UI 验证

| 目标 | 在 Ramulus 内首选（自举验收） | 回退方案（非 Ramulus 会话、CI 或外层驱动不可用/自测时） |
| --- | --- | --- |
| 开发态/生产态 H5（`pnpm accept:env`）、`fixtures.html`、DOM/CSS/布局 | 外层 `"$RAMULUS_CLI_BIN" browser`（`ramulus-browser`） | `agent-browser` 或独立 CDP（`pnpm accept:tablet --driver cdp`、`smoke --browser-smoke`） |
| 隔离 Electron 桌面端（`--mode desktop`，仅 T3 必要时）：毛玻璃、`<webview>`、原生焦点/IME/弹窗 | 外层 `"$RAMULUS_CLI_BIN" computer` 在指定的测试窗口中后台操作（`ramulus-computer`） | Cua（`cua-driver`，后台优先）；无头启动/preload 冒烟用 `scripts/ci/smoke-electron.mjs` |
| Capacitor 原生移动能力（`apps/mobile`，仅 T3 必要时） | 项目内置 `pnpm accept:mobile`（Android 模拟器 `adb`/`emulator` 与 iOS 模拟器 `xcrun simctl`，直连 `pnpm accept:env`） | 直接 `adb` / `xcrun simctl` / 真机 |

当外观、布局、响应式、主题或交互体验属于结论的一部分时，必须实际查看渲染截图或实时画面，不能只凭 DOM 或无障碍树断言下结论：

- **覆盖真实改动状态**：进入受影响的页面、向导步骤、弹窗、浮层、抽屉或 Inspector，按需覆盖正常有数据、空态、加载/流式态、长文案/多条滚动溢出态、错误/恢复态、焦点/按压态，以及打开/关闭/中断过渡。
- **覆盖受影响视口**：局部改动至少覆盖受影响的桌面（`1440 × 900`）、手机（`390 × 844`）及相关的横屏平板；涉及 Shell、导航栏、顶栏、侧栏、Composer、浮层或多栏布局时，需覆盖 Ramulus 全部四档布局并**同时覆盖横屏与竖屏平板**（`wide`：桌面 `1440 × 900` 与横屏平板 PWA `1180 × 820` / `1024 × 768`；`medium-dock`：横屏平板 H5 `1024 × 640` / `860 × 640`；`medium-sheet`：竖屏平板 `820 × 1180`；`mobile`：手机 `390 × 844`），必要时补测宽屏内窄分屏（`≤ 600px`）与手机短横屏（`≤ 900 × ≤ 500`）。横屏平板 H5/PWA 须重点核查粗指针热区（`≥ 44 × 44px`）、受限竖向高度（`600–768px`）下左下角菜单与浮层的完整呈现，以及 `rail=off` / `rail=on` 双态表现——CI 中由 `tablet-landscape-audit.test.tsx` 与 `pnpm accept:tablet --driver cdp` 自动守门，实机可对任意隔离 `accept:env` 一键运行 `pnpm accept:tablet --env <name> --json` 自动断言并截图复核。
- **覆盖主题、材质与双语**：同时核查浅色与深色模式；修改配色或玻璃 Token 时抽检非默认色板与 `--tl: 0` / `prefers-reduced-transparency` 降级表现；涉及文案、顶栏或固定 `54px` 导航栏时检查 `zh-CN` 与 `en` 下的排版溢出。
- **区分合成数据与真实页面**：`fixtures.html`（`pnpm --filter @ramulus/web build:fixtures`）适合高效覆盖多状态视觉矩阵，但只要涉及真实数据接线或 Electron 外观，仍须在真实 Host + Web/H5 或 Desktop 上复核。
- **看图、修复、复截闭环**：对照 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md) 与 [visual-checklist.md](../../../.agents/skills/ramulus-acceptance/references/visual-checklist.md) 逐张细看截图；发现视觉瑕疵立即修复并重新截图确认。
- **直接附带视觉证据（验收与 PR）**：按改动性质选择合适的视觉载体，不要只给文字结论，并确保内容已脱敏：
  - **动画、复杂交互、多步交互流程或动态视觉效果**：最好录制并附带短视频或交互回放（实录或带标注的采帧回放；先正常倍速，必要时补慢放；若环境无法录制则说明原因并改附关键帧截图）。
  - **前端、布局、主题或样式改动（静态视觉）**：最好附带关键最终截图（修复视觉缺陷时附修复前后对比）。
  - **有助于增进理解的场景**：即使不限于纯样式改动，只要截图、标注图或示意图能帮助审阅者或用户更快理解流程、问题复现或方案差异，也建议顺手附图。
  - 在 Ramulus 会话内优先使用 `ramulus-genui`（`data-rm-video` / `data-rm-showcase` / `data-rm-compare` / `data-rm-img`，传入精确绝对路径）展示视频与多图；若其他对话环境明确支持内联 HTML 渲染，按其规范直接内联发出；否则在支持直接展示媒体的环境中直接贴出，仅在纯文本环境中退回提供可读的仓库外文件路径（且不要在汇报前删除被引用的媒体文件）。

### 移动端原生 T3 验收矩阵（`apps/mobile`）

当改动涉及移动端壳布局、主题配色、浮层毛玻璃、系统栏、软键盘、边缘手势或 Capacitor 插件时，除检查 PR CI 的移动端测试（含 `mobile-parity-audit.test.ts` 与 `native-contract.test.ts`）外，还需基于当前工作树重新打包并在 Android 模拟器/真机或 iOS 模拟器上完成以下 8 项核验：

1. **冷启动与启动屏**：浅色与深色系统模式下启动无白屏闪屏、无首屏安全区跳变。
2. **系统栏与边到边沉浸**：切换全部 6 套色板与浅/深外观时，顶部状态栏和底部导航/手势条的图标极性与底层画布颜色同步一致。
3. **系统字体抗变形**：系统字体放大至 130% 时，WebView 控件不发生双重放大，顶栏、底栏与胶囊不截断不变形。
4. **软键盘同构手感**：在 Composer、BottomSheet 与搜索框弹出和收起输入法时，无双重顶起、无 `100dvh` 重排抖动。
5. **边缘手势不冲突**：详情页与设置页左滑返回不与 Android 系统边缘返回手势撞车。
6. **视觉质感拉齐**：单 Host 正常连接时卡片、工作区选择与详情顶栏保持清爽（仅多 Host 或连接异常时展示 Host 徽章），浮层毛玻璃质感正常且尊重 `prefers-reduced-transparency`。
7. **原生桥实测可用**：触感点按（selection）、语音录音、多图相册选择、文件导出分享表与外链 OAuth（`Browser.open`）端到端可用。
8. **产物版本确认**：**设置 › 关于**中显示的构建 SHA 与当前源码一致。

## 证据边界

不得拿弱证据冒充强结论：

- `typecheck`、`lint` 和单元/`happy-dom` 测试不能证明视觉无误或真实端到端可用。
- DOM 或无障碍树查询不能证明视觉对齐、同心圆角、对比度、玻璃层次或无裁切。
- `fixtures.html` 合成数据不能证明真实 Host API、鉴权、SQLite 持久化或 SSE 传输正常。
- Web/H5 浏览器验证不能证明 Electron 原生壳（`preload`、毛玻璃、`<webview>`、本地服务管控）或 Capacitor 原生插件可用。
- Fake Agent 适配器与 `RAMULUS_LIVE_AGENTS=1` 握手（不发送 prompt）不能证明真实 Agent 对话执行、流式输出、权限转发或取消生效。
- Rust 的 `cargo check` 与 `pnpm computer:test -p <crate>` 不能证明真实 `ramulus-computer` daemon 的 IPC/媒体串流、系统权限、后台输入投递或 Host/Desktop 集成正常。
- 在非目标 OS 上编译或测试平台 crate（如在 macOS 上编测 `ramulus-computer-linux` 或 `ramulus-computer-windows`）只验证了 stub，不能代表对应操作系统的原生验收。

## 报告

报告需包含改动面与命中的验收级别、被测源码与隔离环境、本地和远程 分别执行的命令与结果、全链路实测观测、视觉覆盖矩阵（表面 × 视口 × 主题 × 状态）、看图结论与关键视觉证据——涉及动画、复杂交互、多步交互流程或动态视觉效果时附交互短视频，涉及前端与样式改动时附关键最终截图或前后对比，图片有助于理解时也建议配图（在 Ramulus 内优先通过 `ramulus-genui` 展示，其他环境明确支持内联 HTML 渲染时按其规范内联发出，支持直接发图/视频时直接贴出，否则给出可读的仓库外文件路径）——以及所有未运行或受阻项。合成夹具、仅浏览器、桌面原生、移动原生与真实 Agent 的证据必须严格分开说明。
