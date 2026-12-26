# Ramulus Nightly 构建与更新

[English](../../en/engineering/nightly-builds.md) · [文档](../index.md) · [验证](verification.md) · [发版与应用更新](releases.md)

**默认只做内部排演。** [Nightly](../../../.github/workflows/nightly.yml) 运行回归矩阵。[Nightly Build](../../../.github/workflows/nightly-build.yml) 核验具体提交后，调用与 [Release](../../../.github/workflows/release.yml) 共用的[打包工作流](../../../.github/workflows/package.yml)。公开下载需要单独批准分发目标。正式版原有的发布权限和人工审批流程保持不变。

目标是让用户每天都能试用通过完整回归的 `main` 新提交。用户可以同时打开 Ramulus 和 Ramulus Nightly，试用后直接回到原来的应用和数据。即使当天构建失败，上一份可用安装包也仍可下载。

## 从回归到安装包

保留一个定时入口，把回归和打包分成两个可独立重试的工作流。Nightly 与正式发版共用平台打包步骤，各自决定版本、应用身份和分发去向。这样，签名服务超时只需重试打包，回归任务也无需获得签名或分发权限。

```mermaid
flowchart TD
    A["nightly.yml · 每 8 小时或手动"] --> B{"本次通过完整回归？"}
    B -->|否| C["保留上次可用版本"]
    B -->|是| D["nightly-build.yml · 核验提交和构建记录"]
    D -->|新提交| E["package.yml · 共用打包与校验"]
    F["release.yml · 维护者发起"] --> E
    E -->|Nightly| G["下载、更新源和托管 Web"]
    E -->|Stable / Beta| H["发版草稿与人工发布"]
```

### 新加坡时间排期

每 8 小时检查一次，时段从新加坡时间 **03:23、11:23、19:23** 开始。GitHub Actions 保留原有 UTC 排期 `23 3,11,19 * * *`，增加 `7 6,14,22 * * *` 和 `47 0,8,16 * * *` 两次触发机会来应对延迟。每个时段只有最先创建的定时运行可以选择任务。以该次运行的上游提交为准，构建记录使用 UTC。

[GitHub Actions 定时任务](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)可能延迟或漏跑。最近 14 天的报告按时段分别跟踪调度延迟、回归耗时、打包耗时和公网检查，以新加坡时间 08:00、16:00 和次日 00:00 统计是否准时。[监控任务](nightly-recovery.md#定时检查)分别在 12:53、20:53 和次日 04:53 检查是否缺少结果。

### 完整回归每天跑几次

每轮定时任务都可在完整回归通过后触发打包。[PR 检查](../../../scripts/ci/plan.mjs)按改动影响范围选择任务。[每次向 `main` 推送](../../../.github/workflows/ci.yml)都会触发工作区测试、三端构建和集成冒烟。Nightly 完整矩阵还会在冷缓存下运行类型检查和测试，验证生产版 H5 配对、Windows 和 macOS 上的运行与迁移，以及移动端原生功能。即使当天没有新提交，也保留依赖审计。

主线没有变化时，通常只执行依赖审计。如果打包历史确认上次定时回归没有触发打包，下一个时段会重新执行完整回归。已有打包任务沿用原有恢复流程。无法读取打包历史时，不据此重复分发。

定时完整回归通过时，门禁记录 `Record independent Nightly iOS verification`。[Nightly iOS 工作流](../../../.github/workflows/nightly-ios.yml) 与打包并行，复用同一提交和移动端构建产物。自动检查在申请模拟器运行器前，最多给同一次回归的 Apple 芯片桌面打包任务预留四分钟。桌面任务拿到运行器、任务结束或队列不可读时立即继续。手动检查不等待。该工作流只有只读权限，不接触签名凭据。Nightly 不分发 iOS 安装包，模拟器故障保留在独立工作流中。手动回归仍需在原工作流中通过 iOS 检查才有打包资格。

两个托管 Mac 资源池都不可用时，可用[维护者 Mac 补跑](verification.md#维护者-mac-补跑)。独立 Nightly iOS 可在产物有效期内复用符合条件的回归，不能替代失败的内联检查，也不授予打包资格。

[12 月 16 日](https://github.com/ramulus-ai/ramulus/actions/runs/49758488594)和 [12 月 17 日](https://github.com/ramulus-ai/ramulus/actions/runs/49946343014)的定时回归都未通过依赖审计，对应提交的主线 CI 均已通过。16 日的生产版 H5 检查也失败了。[PR #127](https://github.com/ramulus-ai/ramulus/pull/127) 修正了当次的审计阈值判断和浏览器导航时序问题。统计时分别记录可复现的产品回归、审计结果、重跑即通过的测试失败和运行器不可用。

- 涉及高风险迁移或桌面运行环境的改动，可在下一次 PR 检查前加上 `test-cross-platform` 标签，覆盖 Windows 和 macOS。生产版配对流程或依赖锁文件变更时，可将对应的冒烟测试或审计加入 CI。阻断试用的问题修复合入后立即复测。
- 定时检查以 [Nightly 基线](../../../scripts/ci/nightly-plan.mjs)决定回归范围。[告警工作流](../../../.github/workflows/ci-nightly-alert.yml)独立检查各轮结果。

### 哪些提交可以打包

[现有计划](../../../scripts/ci/nightly-plan.mjs)可在主线没有变化时仅做依赖审计。手动运行即使选择了 `full`，也可以跳过跨平台或 iOS 检查。[Nightly gate](../../../scripts/ci/nightly-gate.mjs) 只要求选中的任务成功。因此，打包前还要核对本次实际执行的检查。

| 回归结果 | 打包行为 |
| --- | --- |
| 上游仓库的 `main` 定时回归，完整矩阵通过，提交尚未分发 | 为该提交创建一次构建 |
| 补测、`audit-only`、手动裁剪矩阵、检查失败或取消、来源不明 | 跳过打包，记录原因，保留现有下载 |
| 手动完整回归通过 | 可指定该次运行补打，沿用相同校验 |
| 同一提交已分发，或较新的提交已取代它 | 跳过重复事件，禁止旧任务覆盖新版本 |

1. **核验上游运行。** 新增的 `nightly-build.yml` 监听 `workflow_run` 的 `completed` 事件。确认运行及源码提交均来自 `ramulus-ai/ramulus`，再通过 GitHub 核对工作流标识、分支、事件、运行 ID、尝试次数和最终结论。用受信任的完整计划核对每个必需任务，包括全部客户端、测试分片、跨平台和移动检查。证据缺失时停止。只有定时回归或明确选作打包依据的手动回归完整通过后，才能更新基线，供下次判断是否需要完整回归。
2. **锁定源码。** 读取上游 `head_sha`，确认它属于上游 `main` 历史。所有打包任务按此 SHA 检出并复核。若回归期间 `main` 从 A 前进到 B，本次只能打 A，B 留给下一次回归。下游工作流的默认 `GITHUB_SHA` 可能已指向 B。
3. **复用打包。** 把平台构建、原生冒烟、签名校验和校验和生成抽到仅供 `workflow_call` 调用的 `package.yml`。调用方传入已核验的提交、版本、应用身份、目标矩阵和签名策略。从锁定源码重建，避免在有签名权限的任务中执行回归上传的文件。按任务授予所需权限。分发和创建草稿由各自调用方负责。
4. **独立重试。** 分开记录回归与打包的运行链接、提交和失败阶段。打包失败后可引用原回归运行重试，主线没有新提交时也能补打。若原始证据已过期，重新跑完整回归。打包失败不改变回归结论，也不阻塞正式发版。

自动触发的 Nightly 打包会在预留版本号前检查排队中和运行中的全量、仅 Host 和移动端发版工作流，确认是否有任务仍在等待托管 macOS 运行器。如果有，每 20 秒复查一次，最多等待两分钟。排队结束、等待期满或无法读取队列时继续打包。手动触发的构建直接预留版本号。该检查不会取消任何运行。只有分发和公开访问检查都成功后，才会自动清理旧构建。构建期间主线有了新提交时，失败告警会标明新提交并解释旧版本无法自动重试的原因。

Nightly 和 [Stable、Beta](releases.md#发布范围scope) 使用相同的 macOS Computer 驱动编译配置。比较构建结果时，请按 arm64 和 x64 分别查看任务摘要中的构建耗时、签名前体积和 Rust 缓存命中情况。

## 版本与正式版的关系

沿用[正式版本选择规则](../../../scripts/release-version.mjs)推导目标 `X.Y.Z`。已有 Beta 系列时沿用它的目标版本，否则取下一补丁版本。Nightly 使用 `X.Y.Z-nightly.N`，`N` 是跨目标版本持续递增的构建序号。构建日期和提交 SHA 单独展示。

| 事件 | 安装包版本 | 结果 |
| --- | --- | --- |
| 已发布 Stable | `0.1.1` | 下一个默认目标为 `0.1.2` |
| 两次通过回归的提交 | `0.1.2-nightly.137` → `0.1.2-nightly.138` | 仅 Nightly 用户收到更新 |
| 维护者选择同一提交制作 Beta | `0.1.2-beta.1` | 为 Beta 重新构建并按其签名策略处理 |
| 发布 Stable | `0.1.2` | 原有 Stable 和 Beta 更新规则继续生效 |
| 之后的下一份 Nightly | `0.1.3-nightly.139` | 目标版本前进，序号继续递增 |

- 首次构建时为所有平台一次性分配版本。Desktop、内置 Host、CLI 和随包 Web 使用同一版本和 SHA。重试分发复用已校验的原文件。需要重新生成文件时分配新序号，允许跳号，已分发的版本永不覆盖。原生平台的构建号还需满足各自的长度、取值和递增约束。
- **先限定渠道，再比较版本。** SemVer 将 `0.1.2-nightly.138` 排在 `0.1.2-beta.1` 之后。跨渠道直接取最大值可能把 Nightly 推给 Beta 用户。保留正式标签解析器的范围，单独识别 Nightly，并在 Desktop 和 Host 使用一致的比较规则。
- 只有 [ramulus-ai/nightly](https://github.com/ramulus-ai/nightly/releases) 创建 `vX.Y.Z-nightly.N` 标签和预发行。主仓的正式标签、Latest、npm 版本及审批规则保持不变。

## 托管 Web 和随包 Web

各[托管 Web 入口](releases.md#托管-web)和随包客户端都使用同一个工作台。按要复现的版本选站点。Nightly 需要先启用受保护的分发流程和独立域名。

| 入口 | 交付内容 | 更新边界 |
| --- | --- | --- |
| `ramulus.app` | 经维护者确认的生产 PWA，保留 UTC 日期版本 `YYYY.MM.DD.n` | 沿用现有上线和回退流程。Nightly 完成不会更新生产站 |
| `beta.ramulus.app` | 跟随 `main` 的滚动预览，可能领先或落后于当天的 Nightly | 展示实际 Web 版本和 SHA，不能把它标成某个已通过回归的安装包 |
| `nightly.ramulus.app` | 与同轮安装包使用相同的已验证提交、版本、构建时间和更新摘要的远程 PWA | 与下载入口一起按 Nightly 索引发布和撤回，可独立安装 |
| Nightly Host 同源 Web | 与 Host 来自同一提交，使用同一 Nightly 版本 | 随该 Host 更新，适合核对特定版本的行为 |

[Web 客户端](../../../apps/web/README.zh-CN.md)与连接的 Host 可以来自不同渠道。在“关于与更新”区分当前 Web 构建和所选 Host 版本。按 Host 声明的能力显示功能，不兼容时说明需要更新哪一端。刷新 PWA 不会替换 Host。配对、缓存、草稿与 Service Worker 按来源隔离，跨站访问需要独立授权。Nightly 发出的官方邀请进入 Nightly 站点。正式版邀请和自定义中继入口保持原有去向。

独立的 [Web Worker](../../../infra/releases-worker/nightly-web.mjs) 按校验过的[资源索引](../../../scripts/release-nightly-web.mjs)提供当前版 HTML、Service Worker、清单与图标。旧标签页还能加载保留版本中带内容哈希的资源。撤回会改变下一次联网请求的结果。离线安装的客户端继续保留本地界面和草稿，直到重新联网并应用刷新。开放前需验证双标签页、中断恢复和离线启动。

## 并行安装与数据边界

Stable 和 Beta 沿用同一个 Ramulus 安装。Nightly 使用独立图标和名称，安装、启动、更新或卸载时都要保留另一份应用及其注册项。

| 身份或资源 | Ramulus（Stable / Beta） | Ramulus Nightly |
| --- | --- | --- |
| 桌面应用标识 | `dev.ramulus.desktop` | `dev.ramulus.desktop.nightly` |
| 默认数据目录 | `~/.ramulus` | `~/.ramulus-nightly` |
| 默认用户空间 | `~/Ramulus` | `~/.ramulus-nightly/spaces` |
| 系统深链接与命令 | `ramulus://`、`ramulus` | `ramulus-nightly://`、`ramulus-nightly` |
| 本地托管 Host | 原有服务和端口 | 独立服务、控制端点和监听端口 |

应用启动时先确定发行身份，再解析[数据路径](../../../packages/host-service/src/paths.ts)、申请单实例锁和注册协议。隔离安装目录、卸载标识、系统权限、Electron 配置与更新缓存、Host 服务、配对记录和 `host.db`。检测到环境变量、符号链接或端口冲突时应提示用户修正，禁止接管另一份服务或写入其数据目录。

Nightly 桌面版的托管 Host 默认使用端口 `24784`。独立 Host 使用 `ramulus-host-nightly`、端口 `24317` 及私有目录 `~/.ramulus-host-nightly/<port>`。Linux 便携包提供单独的服务单元。详见[独立 Host 安装](../../../scripts/npm/host/README.zh-CN.md)。

Desktop 和 Host 首次启动时在 `<RAMULUS_HOME>/.ramulus-distribution` 写入 `official` 或 `nightly`。Stable 与 Beta 共用正式版配置。Nightly 会拒绝使用已有 Host 数据库或 Electron 状态的无标记目录。自定义目录冲突时，选择空目录并保留原配置。端口冲突时可改用空闲端口。只有同一系统用户、同一应用且身份已核实的监督进程才允许通过 `takeover_port` 停止。原生账号回调使用发起应用的协议。Android 上的 `ramulus.app/pair` 和 `ramulus.app/invite` 仅由正式版接收。

### Nightly 图标

沿用双叶轮廓和桌面图标的留白，在两片叶子上方加入一弯暖金色月牙。靛蓝底在浅色和深色外观下保持一致。月牙提供颜色以外的识别线索。小尺寸仍需配合完整应用名称，避免把渠道标识误当作通知角标。

| Ramulus 浅色 | Ramulus 深色 | Ramulus Nightly |
| :---: | :---: | :---: |
| ![浅色图标](../../../design/assets/brand/ramulus-app-alabaster.png) | ![深色图标](../../../design/assets/brand/ramulus-app-obsidian.png) | ![Nightly 图标](../../../design/assets/brand/ramulus-app-nightly.png) |

在 macOS 上运行 `pnpm --filter @ramulus/mobile generate:icons`，重新生成 PNG、ICNS、ICO 和 Android 资源。月牙与双叶共用同一套坐标。桌面图标保留留白，Apple 触控图标和 PWA 可遮罩图标铺满画布，由系统裁切外形。PWA 还需要独立的透明背景图标和单色图标。

[浏览器 SVG 图标](../../../design/assets/brand/ramulus-app-nightly.svg) · [1024 像素 PNG](../../../design/assets/brand/ramulus-app-nightly.png)。桌面端还使用 [macOS 图标](../../../design/assets/brand/ramulus-nightly.icns)和 [Windows 图标](../../../design/assets/brand/ramulus-nightly.ico)。

### 迁移与同步

[首次启动](../../assets/nightly/first-run.gif)时，可以使用全新配置、一次性导入偏好或连接已有 Host。持续同步需要另行选择数据类别和目标。登录账号不会自动授权上传。

| 用户目标 | 推荐路径 | 需要明确的边界 |
| --- | --- | --- |
| 沿用主题、排版、编辑器等偏好 | 复用[同步与数据](../../../packages/workbench-ui/src/settings/DataPage.tsx)的导出和导入，按[现有格式](../../../packages/workbench-ui/src/state/ui-store.ts)预览差异，勾选后应用 | 只接收支持的字段。保留原配置供撤销，跳过并列出未知字段。设备权限、更新渠道和登录状态留在原端 |
| 继续已有项目和对话 | 明确配对原 Host，确认工作区和读写范围。由原 Host 提供历史并执行操作 | 两个客户端访问同一份真实数据。文件修改、消息和命令都会生效。新建于独立 Nightly Host 的会话仍归该 Host |
| 长期共享可携带配置 | 优先复用[加密云同步](../../../packages/workbench-ui/src/model/use-cloud-e2ee-sync.ts)的偏好、Host 别名、资料库条目、伙伴人设和工作区蓝图。按类别选择，首次写入前展示方向和冲突 | 人设不含私有记忆，蓝图不含项目文件。云端接管偏好时暂停同类 Host 同步。两端都改过的字段需确认，断开共享后保留本地副本 |
| 试验 Host 迁移或新功能 | 使用独立 Nightly Host 和单独的工作副本。将来若支持迁入历史，优先做可预览、可重复导入的只读归档 | 不直接复制或双向合并运行中的 `host.db`、服务身份、凭据、配对授权或原生 Agent 会话。导入的自动化默认停用，避免两端重复执行 |

同一账号的 Nightly 桌面、Android 和 Web 通过 `/v1/nightly/sync` 同步到独立加密库。Stable 和 Beta 继续使用 `/v1/sync`。两库共享账号额度和主动登记的 Host 目录，分别管理密钥、授权、记录、游标、删除标记、重置代次和一次性设备交接。清空或重置 Nightly 同步库只影响该库。删除账号会同时清除两个库。应先完成云端增量迁移并切换写入服务。旧服务器不支持时暂停同步。早期试验写入共享库的内容留在原处，需要时主动导入可携带设置。

Nightly 的[加密云同步](../../../packages/client/src/e2ee-sync.ts)默认暂停且不勾选任何类别。先确认下载，再单独授权上传。新增类别后需要重新确认这两步。未选中的类别不拉取、不上传，也不传播删除操作。Nightly 按账号隔离可携带资料缓存。暂停、锁定加密库、切换账号或更改类别后，进行中的任务会在下一次写入前停止。暂停时保留本地和共享记录。锁定加密库后，偏好仍由云端管理，直到暂停云同步或取消勾选偏好。

![平板上的 Nightly 仅拉取状态和手机上单独的上传确认](../../assets/nightly/sync-consent.jpg)

同步接口支持六类数据。两个渠道的工作台均开放五类已有实际来源和恢复流程的数据。提示词模板保留在协议中，待编辑器具备恢复能力后再开放。只读冲突会保留加密的云端版本和本地摘要，重启后仍可审阅。保留本地不会授予上传权限。采用云端时需核对双方版本仍与审阅时一致。只有通过认证的删除标记才可删除本地记录。

Nightly 的 [Host 偏好同步](../../../packages/workbench-ui/src/model/use-prefs-sync.ts)可固定本地或已配对的 Host，断连时保留该选择。先预览拉取结果、选择分组并核对跳过的字段。文件和 Host 导入均可在当前会话撤销一次，保留导入后手动修改的字段。双向同步要求 Host 协议兼容、声明 `preferences-v1`、具备操作权限并单独确认已审阅的版本。条件 PATCH 携带 `baseRevision`。Host 返回 `409 preferences_changed` 时，同步暂停并等待重新审阅。旧 Host 仅支持一次性导入兼容字段。

[VS Code](https://code.visualstudio.com/docs/configure/settings-sync) 默认分开 Stable 和 Insiders 的同步服务，允许 Insiders 用户主动选择 Stable 服务。[Firefox](https://github.com/mozilla-firefox/firefox/blob/main/toolkit/profile/docs/changes.md#profile-per-install) 为每份安装分配独立配置，以应对旧版读取新版配置的风险。Ramulus 还要考虑运行中的 Agent 和定时任务。需要连续工作的用户直接连接原 Host 即可，测试数据库迁移时则应保持完全隔离。

## 下载与更新

### 用户能看到什么

- **Ramulus** 保留 Stable / Beta 选择器，在“关于与更新”提供单独安装 Nightly 的入口。现有安装、更新偏好和待安装文件保持原样。
- **Ramulus Nightly** 固定显示 Nightly 渠道、版本、构建日期、短 SHA 和变更记录，并提供正式版下载入口。安装版桌面端的新配置默认自动下载、退出时安装。已有配置保持不变。桌面端启动 10 秒后首次检查，随后每 15 分钟检查一次。用户主动检查时只展示结果。稍后提醒、暂停和重启前保护未保存编辑的行为保持不变。
- **内置 Host** 随 Nightly Desktop 交付。[签名发布策略](releases.md#签名发布策略)可以单独批准从当前 Nightly 清单获取同一主次版本的补丁。未配置这类规则时，内置 Host 继续跟随桌面端更新。空闲时按现有服务流程切换，尊重用户主动停止。切换前检查协议兼容性和数据库，保留迁移备份。启动失败时仅在旧程序能只读验证当前数据库的情况下恢复旧程序。数据库已升级且不兼容时保留数据，提示安装修复版。详见 [Host 恢复规则](../architecture/host-continuity.md#数据库迁移与故障恢复)。

### 更新源和文件

安装前，桌面端重新核验发行状态、所选安装包及其摘要，再将本次安装记录写入本地私有目录。写入失败时保留当前运行版本。重启后逐项核对版本、提交、渠道和架构，即使两个安装包来自同一提交也能区分。Host 健康状态单独记录。仍为旧版、目标不符或结果无法核实时，需先审阅再恢复自动安装。

[桌面更新器](../../../apps/desktop/src/main/updater.ts)使用平台更新清单，[Host 更新器](../../../packages/host-service/src/maintenance-feed.ts)另行选择兼容归档。两处都要绑定安装身份。Ramulus 继续使用现有 GitHub 更新源和 `channels.json`。Stable 只接受更高版本的 Stable，Beta 除了更新到新版 Beta，也能升级到更高版本的 Stable。Ramulus Nightly 只接受独立 HTTPS 更新源中更高版本的 Nightly。更新源缺失或损坏时保留当前版本并允许重试，禁止改用正式更新源或自动降级。

下载服务在 `releases.ramulus.dev/nightly/` 下提供以下路径。

| 路径 | 用途 |
| --- | --- |
| `manifest.json` | 固定下载入口读取当前构建。记录渠道、版本、完整 SHA、回归和打包运行 ID、构建时间、变更摘要，以及每个目标的地址、大小、SHA-256 和签名状态 |
| `nightly-mac.yml` | macOS arm64 / x64 的 ZIP 和差分文件，DMG 用于首次安装。公开包沿用 Developer ID 签名、公证和装订校验 |
| `nightly.yml` | Windows x64 的 NSIS 安装包与差分文件，沿用签名策略并明确展示签名状态 |
| `nightly-linux.yml` | Linux x64 的 AppImage 应用内更新。DEB 和 RPM 由包管理器处理，使用独立包名 |
| `builds/<version>/` | 每个版本独立保存安装包、平台清单、校验和、构建来源和所需的许可材料 |

复用[平台清单生成逻辑](../../../apps/desktop/scripts/release-metadata.mjs)，保留更新器要求的 SHA-512。所有下载地址都指向不可变的版本路径。校验来源、应用标识、平台、架构、版本、大小、摘要和适用的代码签名后才可安装。已下载的旧更新在重启前也要复核渠道和撤回状态。

### 分发失败与撤回

旧版 macOS 客户端可能在下载到 100% 并完成验签后，因 Electron 清理解压出的 `app.asar` 时出现 `ENOTEMPTY` 而更新失败。若因此无法升级，请退出 Nightly，从官方渠道下载适用于这台 Mac 的新版签名 Nightly DMG，仅替换 `Ramulus Nightly.app`。保留 Nightly 用户配置，在「关于与更新」中确认实际运行的版本。

1. 优先处理大文件，最多同时上传和回读三个文件。每个文件的摘要都校验通过后，最后上传 `manifest.json`。所有目标通过后，发布端按提交先后和版本顺序有条件地切换唯一的当前版本指针。固定下载地址和平台清单从同一指针解析。缓存仍指向旧版时，其清单也只能引用该版文件。
2. 若有平台失败、签名不完整或上传中断，保持指针不变。切换结果未知时先核对当前版本和摘要，再决定是否重试。记录失败的平台、版本、SHA 和运行链接，单独告警。
3. 发现坏包时撤回更新，下载入口恢复到上一份验证通过的版本。已升级用户等待更高序号的修复包。保留最近 7 天的构建，并始终保护当前可用版本、上一个可恢复版本和仍被有效清单引用的文件。

## 实施顺序与验收

扩大分发前，验证带未知字段的单次导入、两端修改冲突和停止共享后本地数据保留，确认配对 Host 不会重复创建定时任务。生产、Beta 和 Nightly 三个托管站点分别连接当前和上一版 Host，覆盖能力不匹配、离线启动和双标签页更新，分别记录 Web 与 Host 的 SHA。

| 阶段 | 改动与验收条件 |
| --- | --- |
| 1 · 共用打包 | 提取可复用工作流，先做无签名排演。对照现有 Stable / Beta 文件名、版本、平台清单和校验和格式，确认 `host-npm` 仍跳过 Desktop，排演不会创建草稿 |
| 2 · 内部试装 | 用通过完整回归的 SHA 生成隔离安装包。验证仅审计、裁剪矩阵、重复事件和过期证据不会触发分发。在 macOS、Windows、Linux 上双开、重启、升级、卸载，检查深链接、CLI、端口和数据库互不干扰 |
| 3 · 更新演练 | 在隔离更新源连续安装两个版本。覆盖已有 Stable / Beta 客户端、暂停后恢复、断网重试、摘要错误、旧任务晚到、撤回、Host 忙碌和迁移后旧版无法打开数据库。确认正式发布、npm 和商店均无副作用 |
| 4 · 扩展分发 | 维护者批准目标范围和分发权限后启用对应入口。独立 Host 仅从 Nightly 清单选择匹配平台和架构的归档。桌面端托管的 Nightly Host 独立更新还要匹配 `desktopHostProtocol`、归档摘要和源码提交。Android 使用独立应用 ID、持久签名密钥和递增的 `versionCode`，验证覆盖升级。验证 `nightly.ramulus.app` 在发布和撤回时均跟随 Nightly 清单。生产和 Beta 站点保留原部署流程，iOS 沿用 TestFlight，npm 与 SDK 维持原发布节奏 |

## 操作与恢复

定时检查和失败任务的处置方法见[恢复手册](nightly-recovery.md)。分别记录主线最新提交、完整回归、安装包验证、分发、最近一次公网探测通过情况，以及各设备的安装结果。撤回后重新核对当前清单。

1. **内部排演。** 选择上游 `main` 已完成的完整 [Nightly](../../../.github/workflows/nightly.yml) 回归。在 [Nightly Build](../../../.github/workflows/nightly-build.yml) 填写准确的 `regression_id` 和 `attempt`，保持 `distribute` 关闭。打包成功后下载 `nightly-verified-<版本>`，核对 `provenance.json`、平台清单和 `SHA256SUMS`。使用隔离的测试配置试装无签名产物。证据缺失或回归结果已超过 14 天时，重新跑完整回归。
2. **配置独立发行仓库。** 在 `ramulus-ai/nightly` 启用不可变发行并保留 `main` 分支。在主仓受保护的 `nightly-distribution` 和 `nightly-maintenance` 环境中配置 `NIGHTLY_RELEASE_TOKEN`，只授予该发行仓库的 Contents 读写权限。限制为主仓 `main`，维护操作需人工审批。按[下载服务说明](../../../infra/releases-worker/README.zh-CN.md)部署两个只读服务。
3. **选择签名和分发范围。** macOS 复用 `release-signing` 中的 Developer ID 及公证信息。Android 和可选的 Windows 签名使用 `nightly-signing`。设置 `NIGHTLY_SIGN_WINDOWS=enabled` 可要求 Windows 签名。通过 `NIGHTLY_STANDALONE=enabled` 开放独立 Host 归档，通过 `NIGHTLY_ANDROID=enabled` 启用独立的 [Android 构建](../../../.github/workflows/nightly-android.yml)，使用固定的 Android 签名密钥，并在 `nightly-signing` 环境用 `ANDROID_NIGHTLY_CERT_SHA256` 固定签名证书的小写 SHA-256 摘要。首批分发目标为桌面安装包，Windows 未配置签名时保留无签名策略。完成上述验收且维护者批准后，设置 `NIGHTLY_DISTRIBUTION=enabled`，允许定时分发和明确请求的手动分发。移除该变量即可暂停分发。
4. **只重试失败阶段。** 以 Nightly Build 工作流的 `100 × run_number + run_attempt` 为构建序号，公开索引额外拒绝过期的序号分配。保持工作流身份稳定。重新触发工作流可用新序号重建指定回归对应的提交。分发失败时，在 14 天的产物有效期内只重跑失败的分发任务。工作流会核对原始清单摘要并复用原始文件。切换后丢失响应时，先核对当前索引再决定是否重试。
5. **撤回或清理。** 在 [Nightly Maintenance](../../../.github/workflows/nightly-maintenance.yml) 选择 `withdraw` 并填写准确的当前版本，校验上一版文件后切回。没有上一版时，下载页恢复为空状态。保留最高已发布版本及其提交记录，已安装的用户等待更高版本的修复包。`prune` 操作用于重试清理过期文件，启用分发后也会在定时回归通过时执行。保留最近七天的构建、当前版本及上一个可恢复版本。未分发的版本预约在 14 天后过期。回退时切勿重置计数器或删除索引。
