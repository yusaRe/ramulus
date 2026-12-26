# Ramulus Computer（`native/computer/`）

[English](README.md)

基于 **MIT 许可证**的 Ramulus 跨平台原生桌面观测与后台输入守护进程。

## 独立运行的连接端点

`ramulus-computer-nightly` 的默认套接字和 PID 文件使用独立的 `ramulus-computer-nightly` 命名空间。Stable 和 Beta 沿用 `ramulus-computer`。旧版独立运行的 Nightly 守护进程使用共享的默认端点。如需重新连接，请通过 `--socket` 指定核实过的路径。停止前请确认进程归属。Desktop 和 Host 仍会显式传入各自用户配置对应的端点。

## 浏览器输入和快照

原生 CDP 适配器使用 CSS 像素比较 `semantic_v2` 的布局边界和视口。文档宽度和 CSS 内容宽度均可用时，以两者的比例换算坐标。快照选中节点数包含没有可操作引用的节点。

`browser_type` 使用输入框的原生选区替换邮箱和数字。对于可读取的文本控件，驱动检查请求的文字是否在输入前不存在、输入后出现。操作记录只保存判断结果，不包含字段内容。提交表单、原本已有相同文本、字段会自动规范化输入或无法回读时，效果仍标为无法验证。若操作疑似未生效，请先检查字段再重试。

## Agent 光标

Host 可在同一控制连接上先发送 `cursor.configure` 通知，再发送输入。任务光标默认使用精简角标，移动时隐藏名称，悬停时再显示。详细角标仍可展示动作上下文，也可以显式隐藏名称。每个会话分别设置角标模式、停留时间、光晕、旋转和浮动效果。显示信息设为 `null` 或连接断开时会移除浮层。显示信息不会替换会话标识。旧版守护进程会忽略该通知。

## 架构

- `ramulus-computer-contract` — 共享工具与线缆协议 Schema，包含 `live_ipc.rs`（`BlackoutMode`/`PrivacyBlackoutSyncParams`、`LiveAnnotation`/`OverlayAnnotationsUpsertParams`/`OverlayAnnotationsClearParams`、`FrameAnchor`/`StaleFrameNack`、`ObserveAfterParams`/`ObserveAfterResult` 与 `GlobalSafetyEvent`）。
- `ramulus-computer-core` — 平台无关的会话、授权、捕获、浏览器 CDP、沙箱脚本引擎，以及实时共在核心子系统：`global_safety.rs`（`RAMULUS_INJECT_TAG`、`DoubleEscDetector`、`PhysicalPreemptMonitor`、`GlobalSafetyCoordinator`）、`lease_fastpath.rs`（人类输入快路径及仅用于亚毫秒级安全切断与按键释放的自主 Agent 租约追踪）、`blackout.rs`（`BlackoutMasker` 原地 BGRA/RGBA/NV12 物理像素涂黑遮罩）、`ai_vision.rs`（`AiVisionHub`/`AiVisionSubscriber` 深度 2 环形缓冲与 `DisplayFrameFence` 过时帧围栏）以及 `ax_prune.rs`（9 步语义 AX 裁剪与 `AxTreeDiff`）。
- `ramulus-computer-macos` — macOS Accessibility、ScreenCaptureKit、CoreGraphics、SkyLight 后台焦点与 AppKit 叠层。
- `ramulus-computer-windows` — Windows Win32、UI Automation、Windows.Graphics.Capture 与分层叠层。
- `ramulus-computer-linux` — Linux X11/MIT-SHM、基于 D-Bus（`zbus`）的 AT-SPI、Wayland 与 xdg-desktop-portal + libei。
- `ramulus-computer-uia` — Windows UI Automation 辅助二进制。
- `ramulus-computer-overlay` 与 `ramulus-computer-motion` — Agent 光标运动曲线与矢量叠层渲染（`annotations.rs` 新增线程安全 `AnnotationRegistry` 与防捕获 `tiny-skia` 绘制，支持 `circle`、`rect`、`arrow`、`label`、`highlight`、`confirm_ring` 实时引导标注；运行时按系统字体查找，不内嵌 OFL 字体）。
- `ramulus-computer-runtime` — 纯 Rust 驱动运行时（无 UniFFI / MPL-2.0 绑定）。
- `ramulus-media-core` — 基于 `bytes::Bytes` 的零拷贝 `MediaFrame` 分发总线、`RMC2 v2` 64 字节帧头（兼容 v1 32 字节）、统一 `BweController`、`RenditionGraph`、`ResolutionFpsScheduler` 与纯 Rust `rusty-opus` 48 kHz Opus 编码器。
- `ramulus-media-rtc` — 原生 Rust WebRTC 媒体面（`str0m` + `dimpl` + `str0m-rust-crypto`，H.264/HEVC RTP + 漏桶 Pacing + TWCC/NACK/PLI + Opus 音轨 + `control`/`telemetry`/`detail` 三条 SCTP DataChannel + 强制三态隐私策略 `IceDriver` + `sei.rs` H.264 Annex-B `user_data_unregistered` SEI 帧锚点注入/解析与 ITU-T EPB 转义）。
- `ramulus-media-transport` — 一步到位直连二进制 WebSocket 服务（Loopback + LAN + Tailscale 私网动态绑定、Host 签发 30 秒单次 SHA-256 票据、`ramulus-computer-flow-v2` 双确认 `frame_ack`、毫秒级撤权断连）。
- `ramulus-media-browser` — 原生 Rust 浏览器媒体管线（`headless_cdp` 单次解码与 SOF/IHDR 真实尺寸探测、Electron `beginFrameSubscription` 二进制直入）。
- `ramulus-relay-core` — Host 侧出站 Relay WSS 客户端、与 `@libp2p/noise` 字节级互通的 `Noise_XX_25519_ChaChaPoly_SHA256`、9 字节 `RelayMux` 与 4 级加密前优先级调度器，支持零 UDS 拷贝直入媒体流。
- `ramulus-computer` — 单一自包含守护进程与 CLI 二进制（`serve`、`status`、`stop`、`permissions`、`call`、`list-tools`、`describe`、`revoke`、`manifest`），保持 macOS TCC 责任链归属。
- `helpers/` — 可选的 MIT 许可 Linux 合成器辅助模块（KWin、GNOME Shell Wayland、Hyprland）。

模型取图在独立工作线程中先遮罩再缩放与编码。目标校验只保留通过复核的画面锚点，查看端沿用自己的流缓存。有窗口流时，`lookupUs` 包含近期受保护画面的像素转换和检查。`acquireUs` 记录额外的采集。开发构建对 image 依赖启用优化，保留原有 Lanczos 滤镜与编码参数。

在 macOS 上，实时协同请求 JPEG 时会先检查遮罩，再用 Accelerate 缩小交错排列的 RGBA 图像。本次取图有像素被遮罩、请求 PNG 或原生缩放失败时，沿用跨平台缩放路径。尺寸上限和 JPEG 质量参数保持不变，重采样可能改变个别像素和编码结果。

在 macOS 上，ScreenCaptureKit 的启动与停止由独立线程执行。最多允许四次原生启动同时等待，与截图采集分开限流。调用方最多等待五秒。超时的工作线程在实际退出前继续占用名额。迟到的流会被丢弃并停止。只有采集源确认停止后，关闭操作才返回成功。

启动后，若 ScreenCaptureKit 报告应用连接中断，仍有查看器订阅的采集源会逐次延长等待时间，在原目标上最多重试三次。每次都重新核实窗口所属进程、采集权限和隐私遮罩。用户主动停止、拒绝授权和其他错误不会触发自动重试。

在 macOS 上，目标帧率为 60 FPS 及以上的流会保持 ScreenCaptureKit 按源帧率采集，并在编码前做帧节奏控制。实时流支持按需提高采集帧率。临时降低帧率时，Host 可通过 `dynamicSmooth120` 保持高刷新率下的 H.264 分辨率上限，避免重建编码器。采集沿用当前显示模式，不切换显示器布局或刷新率。

在 macOS 14 及以上版本中，所需的 ScreenCaptureKit 接口可用时，`daemon.hello` 会声明 `capabilities.targetedRecording`。使用 `start_recording` 定向录制 MP4 时，传入 `record_video: true` 和 `video_options`，后者包含 `target`（`{kind: "display", display_id}` 或 `{kind: "window", window_id, pid}`）、`fps`（30、60、120）、`codec`（`h264`、`hevc`）和 `quality`（`standard`、`high`）。ScreenCaptureKit 按所选画面的实际像素分辨率采集，AVAssetWriter 保留源时间戳和结尾静止时长。该模式生成无声 MP4 和清单，不记录全桌面鼠标日志或逐次操作轨迹。目标或编码器不可用时请求会失败。省略 `video_options` 时仍使用原有轨迹记录器，在 macOS 15 及以上版本中还可同时录制默认显示器。

macOS 15 及以上的驱动声明 `studioRecording` 后，经明确授权的 `video_options.studio` 请求可生成与屏幕时间对齐的独立 `mic.wav` 和 `system.wav`。麦克风使用默认输入。系统音频覆盖整台设备，只能在没有应用或区域保护的整屏录制中启用。驱动声明 `studioApplicationAudio` 后，用户可在明确选择单个符合条件的窗口后开启 `application_audio`。采集范围包括所属应用的其他窗口。驱动核验窗口归属及敏感应用排除规则，拒绝同时启用裁切或整机声音。`region` 使用相对当前显示器的逻辑点坐标。`excluded_window_ids` 排除可见的录制控制窗口。驱动声明 `studioCursorEvents` 后，`cursor_events` 只在已验证的窗口内采样归一化指针位置和主键按下、抬起事件。短暂点击可能漏采。窗口外或坐标不可靠时不留记录。只有启用此选项且后期能重绘指针时才能使用 `hide_cursor`。录制成功封存后才在新的输出目录生成 `studio.json`。设备权限、所选窗口归属和显示器几何状态仍需单独验证。

视频工作室根据 ScreenCaptureKit 的源时间戳，按所选输出帧率取帧。录制 30 帧视频时，每秒最多采集 60 次更新，避免两个 30 Hz 时钟互相干扰，同时减少高刷新率屏幕的额外开销。录制 120 帧/秒的单个窗口时，每秒最多采集 144 次更新，减少启动期间的重复采样并为时间抖动留出余量。120 帧/秒的显示器录制和所有 60 帧/秒的录制沿用屏幕更新节奏。录制 60 或 120 帧视频时，工作室并行准备写入器、核验目标和配置采集流，在采集前指定像素格式与尺寸，并以通过隐私保护检查的首帧为时间原点。画面静止或采集中断时保留实际时长，恢复后不会集中补写重复帧。

工作室采样的可选 `shape` 字段为 `arrow`、`hand` 或 `text`。仅在确认属于目标窗口后识别指针形态。形态改变时即使坐标不变也可写入移动事件。无法识别或自定义指针归为箭头，不在事件文件里保存指针图像。

macOS 定向录制会在采集期间分段写入 MP4。视频工作室还会在首个音频包写入后更新 WAV 文件头，随后约每秒更新一次。录制中断后，已写入的部分可能仍可播放。末尾的样本或尚未完成首个分段的短录制可能丢失。部分文件可播放并不代表停录成功。

采集限速暂缓一帧时，媒体循环按该帧的截止时间唤醒，使画面静止前的最后一次变化及时呈现。较新的实时帧可以取代暂缓帧。

交互式桌面查看器发出的无修饰键单击采用更短的指针稳定与按键间隔，并在移动指针前检查受保护提示框边界。带修饰键点击、多击以及需还原光标的操作沿用既定节奏。

实时窗口点击、滚动与拖拽基于当前 WindowServer 窗口坐标框进行换算。在 macOS 标准后台通道上操作非 Chromium 窗口时，无修饰键查看器左键单击采用更短的激活与指针准备间隔，但仍完整执行目标门禁校验与焦点恢复。

无修饰键查看器左键拖拽在同一 macOS 后台通道上采用更短激活间隔与回放节奏：短路径减少中间回放点并在精确落点保留稳定间隔，同时校验目标、在原生拖拽层持续监测窗口 ID 直至释放并恢复焦点。

当 WindowServer 与 Accessibility 确认精确目标窗口已处于最前且为焦点窗口时，上述点击与拖拽路径直接复用焦点。延迟观测模式下的后台像素滚动保留格间间隔，并在最后一格后立即返回且不额外停顿，焦点保护机制依然生效。

macOS 流在 `stream.stats.pipeline` 中上报采集、编码器提交、编码完成与编码往返耗时。窗口几何回退与静态 PNG 压缩分别在采集回调和视频分发循环之外异步运行；若静态刷新尚未就绪而画面重新开始运动，则丢弃该次静态刷新。

当 macOS 编码器输出队列写满时，回调会跳过不可用帧的封装并在下一个关键帧恢复下发；帧率变化仅更新受影响的 VideoToolbox 参数。

每个媒体订阅者都拥有有界队列；一旦某订阅者的队列丢弃了视频帧，它会在恢复容量后的下一个关键帧重新同步，其他订阅者则继续正常接收同一路流。

PCM 音频拥有独立的队列与帧序号。音频延迟或丢包时，视频解码的预测链仍可继续。局部刷新使用 8 字节小端序头部记录裁剪原点与完整画面尺寸，其后为裁剪后的 PNG。

Linux 视频源通过 `libloading` 运行时动态探测系统 `libva.so.2`、`libnvidia-encode.so.1` 与 `libopenh264.so.7`（仅在编码器自检通过后才广告 `"h264"`），在 X11 上采用 `XDamage` 脏区 ROI 局部裁剪，并将 PipeWire 音频编码为 48 kHz Opus，硬件不可用时平滑回退无损帧。Windows 侧 `ramulus-computer-windows` 提供 D3D11 单纹理双路 GPU 缩放、原像素 BGRA ROI 裁剪、WASAPI Loopback → Opus 与 `StreamPipelineStats`。

### 实时共在安全、隐私涂黑与 AI 视觉管线

面向显式开启的实时共在模式（`mode: "live"`），原生守护进程直接在 Rust 层强制执行安全、隐私与帧锚定不变量：

- **合成事件标记与全局急停（`global_safety.rs`、`lease_fastpath.rs`）：** Ramulus 注入的合成事件均携带 `RAMULUS_INJECT_TAG`（`0x5241_4D55_4C55_5301`），便于系统事件监听器区分真实人工操作。`DoubleEscDetector`（400 ms 窗口）与 `PhysicalPreemptMonitor`（默认 `16` px 指针位移、鼠标按键或键盘按键）直接在 Rust 侧即时吊销被追踪的 Agent 租约（`revoke_all_agent_leases` / `preempt_lease`）并仅释放被吊销租约按下的键位，无需等待 Host IPC 往返。
- **物理像素涂黑遮罩（`blackout.rs`）：** Host 通过 `privacy.blackout.sync` 下发 `BlackoutMode`（默认 `exclude_and_mask`，可选 `mask_only` 或 `off`）、敏感应用黑名单与归一化 `customRects`。`BlackoutMasker` 在视频编码、截图、`AiVisionHub` 取帧与 MP4 录制之前物理覆写 BGRA/RGBA 与 NV12 缓冲区（含全部相交的 2×2 UV 色度块统一置为中性色度 `(128, 128)`）。
- **防捕获实时引导叠层（`ramulus-computer-overlay/src/annotations.rs`）：** `AnnotationRegistry` 为每个会话管理最多 64 条带 TTL 的标注（`circle`、`rect`、`arrow`、`label`、`highlight`、`confirm_ring`），绘制在防捕获物理叠层上，确保引导信息对人类可见且绝不混入采集画面。 引导标注使用所选窗口或显示器内的归一化坐标。驱动核对窗口所属进程，获取目标边界，再按各相交显示器的实际缩放比例换算为绘制区域的坐标。窗口取帧必须同时指定窗口编号和进程编号，缺少任一编号时取帧失败。
- **AI 视觉取帧、过时帧围栏与 H.264 SEI（`ai_vision.rs`、`sei.rs`、`ax_prune.rs`）：** `AiVisionSubscriber` 按脏区、`max_fps`、`max_edge` 与 `heartbeat_ms` 缓存最近 2 帧已完成涂黑的画面并附带单调 `FrameAnchor`；`DisplayFrameFence` 对过时锚点返回结构化 `StaleFrameNack`；`ramulus-media-rtc/src/sei.rs` 将 25 字节 `SeiFrameAnchor` 写入 H.264 `user_data_unregistered` SEI NAL 单元（UUIDv5 `4abd1049-99e9-5d8c-a341-6546d2927bcb`）；`ax_prune.rs` 负责输出裁剪后的紧凑 AX 树与 `AxTreeDiff`。

声明 `scopedVisionFrames` 的守护进程可以复用完整且受保护的 PNG 或 JPEG 刷新帧。在 macOS 上，守护进程还可在视频压缩前复制当前窗口帧。复用前检查窗口归属、几何信息、隐私策略版本和 180 毫秒时限。无法复用时按需采集选定目标。明确要求操作后复查时会获取新画面。局部区域和视频压缩差分帧不能作为模型图片。

macOS 定向录制驱动声明 `protectedRecording` 能力。每一帧在保留或编码前执行采集保护，隐私策略变更后丢弃等待写入的旧帧。

## 构建与验证分层

先运行 `pnpm verify:local` 并查看 PR CI。需要专项验证时使用 `pnpm verify:remote run --scope rust`。下列本机步骤仅用于复现或验证原生行为。

```sh
# 1. 定向单元测试（始终传入 -p <crate>；迭代时附加测试过滤器）
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. 守护进程二进制快速编译检查
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug 守护进程构建（仅在改动 daemon / IPC / runtime / OS 后端代码时执行）
pnpm computer:build
# 运行隔离 Host/Desktop 测试时显式固定 debug 产出品
#（默认查找顺序优先 target/release 而非 target/debug）：
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. 许可证合规审计（仅在 Cargo.toml、Cargo.lock 或 deny.toml 改动时执行）
pnpm computer:check-licenses
```

- **仅改动 TS 侧 Computer 代码**（未触及 `native/computer/`）：跳过全部 Cargo 命令与许可证检查，复用现有二进制（通过 `RAMULUS_COMPUTER_BIN` 或打包暂存时传 `--skip-cargo`）。
- **纯逻辑 Rust 改动**（`contract`、`motion`、`overlay`、`core` 中的纯逻辑、`uia` 策略）：运行定向 `cargo test -p <crate>` + `cargo check -p ramulus-computer`（T0），跳过 `--workspace`、`--release` 与实时 T3 会话。
- **硬件 / 显示服务器 `#[ignore]` 测试**：仅在目标操作系统上修改了对应捕获、叠层或输入路径时选择性运行（`-- --ignored <test_name>`）。非宿主 OS crate 仅编译桩代码，不能作为原生系统行为证据。
- **全工作区与 Release 构建**（`cargo test --workspace`、`cargo build --release`、桌面端发布打包）：仅用于跨 crate 重构、Rust 工具链/工作区依赖升级或发布打包。详见[验证指南](../../docs/zh-CN/engineering/verification.md)。

## 许可证与致谢

驱动采用 [MIT 许可证](LICENSE.md)，源自 [Cua](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust) 的 Rust 驱动。分发时保留原有版权声明、许可文本和[第三方声明](../../THIRD_PARTY_NOTICES.md)。Hyprland 辅助工具中的上游打包示例针对 Cua 原仓库，不参与 Ramulus 桌面版构建。
