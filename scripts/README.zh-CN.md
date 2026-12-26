# scripts

[English](README.md)

`distribution-notices.mjs` 根据各端实际安装的生产依赖生成发布包的 `legal/` 目录。应完整保留该目录，包括 `computer-LICENSE.md`。`linux-source` 目标在驱动源码归档中保留 `native/computer/LICENSE.md` 的原有路径。包内 Markdown 链接到本地许可证，品牌目录和发布指南则指向产品源码对应的提交。源码归档缺少 Git 元数据或指南尚未提交时使用 `main`。对上游发布包缺少的授权文件，按版本保留补充声明。详见[发版清单](../docs/zh-CN/engineering/releases.md)。

仓库级构建、检查、打包、测试与验证脚本。当根目录 `package.json` 中的脚本逻辑超出单行命令时，应沉淀到此目录。

`pr-visual.mjs`（`pnpm pr:visual`）生成私有预览，按明确请求发布选定的附件，并检查 PR 正文。详见 [PR 视觉证据](../docs/zh-CN/engineering/verification.md#pr-视觉证据)。

在 macOS 上，可对运行中的桌面端及其 Host 执行 `node scripts/desktop-resources.mjs --main <electron-pid> --host <host-pid> > samples.jsonl`。默认每 60 秒读取一次进程计数器，持续 24 小时。短测可用 `--seconds 120 --interval 5`。每条样本分别报告主进程、渲染进程组、GPU 进程和 Host 的累计覆盖时间、单核 CPU 百分比与 RSS 合计值（MiB）。GPU 进程的 CPU 指标只反映其占用的 CPU 时间。需另行记录被测版本和工作负载。目标进程被替换、任一组覆盖率低于 90% 或超出可选预算时，采样脚本以失败状态退出。`--max-cpu` 限制各组平均 CPU 百分比之和，`--max-growth` 限制总 RSS 终值相对初值的增量（MiB）。进程变化或采样长时间中断的区间不计入 CPU 统计。停止采样不会关闭桌面端或 Host。

[发版指南](../docs/zh-CN/engineering/releases.md) · `pnpm release plan beta|stable [--scope full|host-npm]` 只读预览版本与变更；`pnpm release prepare <频道或标签> [摘要] [--scope full|host-npm]` 触发统一的 `.github/workflows/release.yml` 构建 GitHub Draft Release。`runtime-pins.json` 统一钉死 5 平台 `uv` 与 `ripgrep` 版本及 SHA-256，供 `stage-release-runtimes.sh` 与 `distribution-notices.mjs` 共用。`release-signing.mjs` 在 `beta` 与 `stable` 的 `full` 发布中均要求 Mac 签名与公证，并在配置齐全时启用 Windows 签名。`release-channels.mjs` 生成并校验 `channels.json` 与 `SHA256SUMS`；人工公开 Draft Release 后，`.github/workflows/post-release.yml` 在不可变标签上调用 `release-publish-npm.mjs` 与 `release-cloudflare.mjs` 经 OIDC 批量打包发布 5 个 npm 包并同步 `releases.ramulus.dev`（边缘路由见 [infra/releases-worker](../infra/releases-worker/README.md)）。

[CI 脚本](ci/)无需 `pnpm install` 即可计算 PR/主干验证范围（`plan.mjs`，含 `tabletAudit`、`multiHostSmoke`、`electronSmoke`）、本地分层验证计划（`verify-plan.mjs`）与变更感知的 Nightly 范围（`nightly-plan.mjs`）、执行集成与 Nightly 门禁（`gate.mjs`、`nightly-gate.mjs`）、冒烟验证跨平台 SQLite WAL/`VACUUM INTO` 与 `node-pty`（`smoke-platform.mjs`）、在无头 Xvfb 下冒烟验证构建态 Electron 桌面端与 preload 桥（`smoke-electron.mjs`）、汇总并按预算守门客户端产物体积（`bundle-sizes.mjs --enforce-budget`）与耗时（`timings.mjs`）、缓存 Linux `ffmpeg` 安装包（`install-ffmpeg.sh`）、输出带摘要的 npm（`audit-npm.mjs`）与 Cargo RustSec/OSV（`audit-cargo.mjs`）漏洞审计并校验发布提交。[验证指南](../docs/zh-CN/engineering/verification.md#ci-覆盖范围)说明各事件对应的检查与主干规则的首次配置。用 `pnpm exec node --test scripts/ci/*.test.mjs` 测试规则，过程不更改 GitHub 配置。

[运行器选择脚本](ci/macos-runner.mjs)只读查询 GitHub Actions 的历史记录，为 CI 和 Nightly 的 macOS 检查选择 Apple 芯片或 Intel 托管运行器。

使用[维护者 Mac 补跑](../docs/zh-CN/engineering/verification.md#维护者-mac-补跑)时，[maintainer-mac.mjs](ci/maintainer-mac.mjs) 在托管 Linux 上核对手动请求，[run-maintainer-mac.sh](ci/run-maintainer-mac.sh) 在一次性虚拟机里启动只执行本次获准任务的临时运行器。

日常运行 `pnpm verify:local`。用 `pnpm verify:budget` 查看共享验证名额。`pnpm accept:env` 与 `pnpm accept:mobile boot|build` 不占用这套名额。`pnpm verify:remote plan` 预览范围，`run` 请求授权的开发检查，`status` 和 `collect` 按编号查询并收集证据。优先复用 PR CI。`verify.ts` 的 `verify:fast`、`verify:changed` 和 `verify` 供本地复现。详见[验证指南](../docs/zh-CN/engineering/verification.md)。

`computer-test.mjs`（`pnpm computer:test`）基于 `cargo metadata` 在本地执行定向 Rust 测试（`--changed` / `-p <crate>`，并附带 `cargo check -p ramulus-computer`），在 CI（`--ci`）中自动发现全部 15 个工作区 crate 内与当前 OS 兼容的 crate 并优先通过 `cargo-nextest`（配合 `native/computer/.config/nextest.toml`）执行。

`doctor-dev.mjs`（`pnpm doctor:dev`）检查钉死的 Node/pnpm/Git 版本及可选工具链（Rust/nextest、Chrome/Chromium、Android SDK、Xcode simctl）。

`check-architecture.ts`（`pnpm lint:arch`）校验 pnpm catalog 与 `workspace:*` 依赖规范、保证工作区依赖图无环、强制执行跨包分层规则（[分层架构](../docs/zh-CN/architecture/layering.md)），并对 Host `application/` 层向基础设施模块的运行时导入执行棘轮管控。

`check-licenses.ts`（`pnpm check:licenses`）校验所有工作区清单均声明 `Apache-2.0`，并按仓库的 SPDX 许可证策略审计 `node_modules/.pnpm` 中的全部已解析依赖（已接入 `pnpm check:ci`）。

同一命令还会离线运行 `integration-icons.ts`，检查两套文件类型图标、每份 Agent 和供应商 SVG 的 SHA-256（换行符统一为 LF）、[来源清单](integration-icons.tsv)与[署名](../THIRD_PARTY_NOTICES.md#file-icons-and-integration-artwork)。如需复核上游图形，可运行 `node scripts/integration-icons.ts <目录>`。在该目录中，将解压自 `material-icon-theme@5.41.0`、`@lobehub/icons-static-svg@1.107.0` 和 `@lobehub/icons-static-svg@1.80.0` 的 `icons/` 目录依次命名为 `material/`、`lobe/` 和 `lobe-qwen/`，将[指定版本的 ACP Registry 源码](https://github.com/agentclientprotocol/registry/tree/04610330fb6ad51d21f1ada2366ba0ef7bc9f9c7)放入 `acp/`。

另将[指定版本的 Paseo 源码](https://github.com/getpaseo/paseo/tree/06cd31178e1c36ac8ec71663a2bbc9d765df5a86)放入 `paseo/`，将 [Pi 浅色背景原图](https://pi.dev/logo-on-light.svg)保存到 `pi/logo-on-light.svg`。只需准备清单列出的文件。Pi 的网址不含版本号，脚本会核对固定的 SHA-256，再将原图网格映射至本地 24 单位画布，比对三条路径和颜色（`rescaled`）。

其余比对类型包括规范化后标记一致（`svg`）、路径一致（`paths`）、使用部分上游路径（`subset`）和证据不足（`unverified`）。10 个来源待查的工作台供应商图标在主分支首个提交中就已存在。按图形顺序比对 SVG 坐标，未在 Simple Icons 16.40.0、Lobe Icons 1.50.0、1.80.0、1.100.0、1.107.0 及上述 ACP Registry 版本中找到完全匹配项。这无法证明作者身份。工作台中的 Groq 和 OpenRouter 图标也与设计目录中的同名文件不同。取得原始素材或作者的创作说明后再更新清单。另行核对[品牌使用授权](../docs/zh-CN/engineering/publication.md#公开源码)。

`dev.ts`（`pnpm dev:all`）联动启动两级热重载 Host 与 Desktop（加 `--web` 同时启动 Web/H5），支持可选的 `--defer-busy` 与 `--takeover` 参数。

**在 PRoot 下使用 Firefox ESR（可选）。** 在 UserLAnd 的 Debian arm64 环境中，开启沙箱的 Firefox 打开已安装字体时可能收到 `ENOSYS`。如果本机工作台标签页崩溃或文字缺失，请保持沙箱开启，在本机 X11 会话中以普通用户身份进入可信的源码目录，运行 `bash scripts/firefox-proot/open.sh 5173`。请把 `5173` 换成 `pnpm dev:all --web` 输出的端口或其他可信的本机工作台端口。脚本会打开 `http://127.0.0.1:PORT/`，再次运行会复用窗口。请单独启动服务，只传端口号，妥善保管配对链接。

脚本需要 `firefox-esr`、`wmctrl`、`curl`、`util-linux`、`build-essential`、`libfreetype-dev`、`fonts-dejavu-core` 和 `fonts-noto-cjk`。运行 `bash scripts/firefox-proot/test.sh` 即可在不启动 Firefox 的情况下检查字体回退、共享内存标志和输入校验。升级浏览器或 PRoot 后请重新验证。

每次冷启动都会编译一个[小型兼容库](firefox-proot/compat.c)，仅供本次 Firefox 进程树使用。它按固定清单只读映射公开的系统字体，仅在遇到特定的 FreeType 错误时从内存重试，并向 libc 传递全部 32 位共享内存标志。专用配置目录 `~/.ramulus-firefox-proot/PORT` 保存站点数据和 `startup.log`。该配置关闭进程预启动、磁盘缓存和数据提交，减少动画并采用每秒 24 帧的软件渲染。首次启动时设置 `LANGUAGE=zh_CN` 可优先使用简体中文。关闭此浏览器并用常规入口打开即可停用兼容库。默认浏览器配置、Host 和已打包的客户端保持不变。

`accept-env.ts`（`pnpm accept:env up|status|cli|restart-host|fault|smoke|down`）一键拉起、巡检并清理隔离的测试端口验收环境（默认 `dev-h5` 热更新开发态 H5 + 隔离测试端口 Host，按需支持 `prod-h5`、`host-only`，以及仅在触及 T3/T5 边界时才启用的 `desktop` 与 `multi-host` 多 Host / `--peers` / 本地隔离 `--relay`），内置仓库外 `RAMULUS_HOME`、外层 Ramulus 会话令牌剥离、`inner-ramulus` CLI 封装、临时 Git 工作区预置、开发态 H5 代理实时弱网/断流故障注入（`fault`）、一键端到端巡检（`smoke`，支持 `--browser-smoke`、`--tablet-cdp`、`--prod-h5`、`--multi-host` 且失败自动保留日志）、定向重启 Host/Peer/Relay 校验以及空闲 TTL 自动回收看门狗。

`accept-tablet.ts`（`pnpm accept:tablet --env <name> | --url <webUrl> --out <dir> [--driver auto|ramulus|cdp] [--skip-screenshots] [--json]`）通过外层 `ramulus browser`（Ramulus 会话内）或独立无头 Chrome CDP（`--driver cdp`，支持 CI 与独立终端）对隔离 `accept:env` Web/H5 实例执行标准横屏与竖屏平板矩阵巡检（`860 × 640`、`1024 × 640`、`1180 × 820`、`820 × 1180`），覆盖粗指针触控、浅色/深色、玉绿色板与 `zh-CN`/`en` 双语，自动硬断言左下角菜单零纵向溢出、不撞顶栏、英文底栏零截断、语言/显示原地钻取、切换左侧导航栏无感重锚、再点关闭、`medium-sheet` 顶栏 `inert` 与零控制台报错，并输出 PNG 截图供人工看图复核。

`accept-mobile.ts`（`pnpm accept:mobile doctor|devices|boot|build|install|launch|connect|open-url|screenshot|ui-tree|tap|swipe|type|key|webview-eval|webview-console|appearance|font-scale|logs|shutdown`）直接基于系统 Android SDK（`adb` / `emulator` + `adb forward` 调试 WebView CDP）与 Xcode（`xcrun simctl` / `xcodebuild`，打开 Simulator.app 时通过外层 `ramulus computer` 桥接 `ui-tree`/`tap`/`swipe`/`type`/`key`）驱动原生移动端模拟器，零外部编排依赖；通过 `adb reverse`（Android）或共享回环（iOS）配合一次性 `ramulus://invite#...` 深链直连 `pnpm accept:env` 隔离 Host。仅在触及 T3 `@ramulus/mobile` 原生桥/系统栏/输入法/深链边界时使用。

在 iOS 上，`pnpm accept:mobile launch --platform ios --device <UDID> --timeout 4m` 直接在指定模拟器上启动已安装的应用。按名称选择时，仍需查询已启动的设备。查询和启动默认共用两分钟，CI 为冷启动预留四分钟。只有收到目标应用的进程 ID 才算启动成功。超时会标明失败阶段并停止后续深链交付。重试前请先检查设备状态。

在搭载 Apple 芯片的 Mac 上，`boot --platform android --headless` 为新建的测试手机申请 2 个虚拟 CPU 和 2 GiB 内存。模拟器可能会按系统镜像的最低要求上调内存（实测 Android 36 镜像为 2.5 GiB）。已有 AVD 文件保留原有资源配置。无窗口启动时使用 `-feature -ModemSimulator` 避免 Cuttlefish 调制解调器空转。测试蜂窝网络时请去掉 `--headless` 启动模拟器。

如果 `boot` 返回 `reused: false`，请在测试结束后用 `pnpm accept:mobile shutdown --platform android --device <序列号>` 关闭模拟器。`adb emu avd stop` 只会暂停虚拟机，QEMU 仍会占用内存。
