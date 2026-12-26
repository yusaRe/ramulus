# 本地 Host 服务管理

[English](README.md)

使用 `createLocalHostControl(...).bootstrap()` 做临时验证时，请在传入的环境中设置 `RAMULUS_LOCAL_PREVIEW=1`，并使用独立的数据目录和端口。新启动的监督进程会跟随启动方，在启动方退出后通知受管 Host 正常关闭。多步骤验证可将 `RAMULUS_SUPERVISOR_WATCH_PARENT_PID` 设为贯穿整个任务的进程 PID。仅在验证程序自行负责回收时将其设为 `0`。已有服务保留原有生命周期。

PTY 和 Agent Holder 协议支持可选的 `idle` 通知，默认在最后一个保留资源释放 5 分钟后发送。已连接的客户端在没有待处理请求时断开，Holder 再次确认空闲后退出。旧客户端可以忽略该通知，旧 Holder 保留原有生命周期。

服务还会检查用户主目录下的 `.kilo/bin`、`.factory/bin` 和 `.minimax-code/bin`，并读取 Kilo 配置路径及 MiniMax 数据目录和档案选择项。网关和 Factory 凭据由 Host 在启动所选 Agent 时注入。

在 [Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host) 时，受管子进程通过已有的私有进程间通信通道转发类型化请求。监督进程将预览保存在内存中，有效期 90 秒。它在执行前核对当前子进程的授权，等待空闲时持续复核，并在日志中保留最多 50 条维护回执。新监督进程不会续跑中断的等待。确认后的交接沿用原操作 ID。

[桌面端自动补丁](src/host-patches.ts)要求桌面端本地偏好中已开启补丁下载。新安装的桌面端首次启动时写入此设置。偏好缺失或无效时不会自动下载。监督进程校验[签名策略](../../docs/zh-CN/engineering/releases.md#签名发布策略)，在服务私有目录保存最近通过验签的策略以拒绝旧修订，预留空闲窗口前再次核对官方通道。复用现有维护日志、预检、交接和兼容版本回退流程。远程维护授权不能启用该选项。获取策略时若收到 502、503 或 504，可在原超时期限内重试一次，默认等待 250 毫秒。若响应指定了 `Retry-After`，仅当值为 0 或 1 秒时按指定时间重试。

受管的独立归档可通过本机 `host-service/patches.json` 和范围为 `standalone` 或 `all` 的 Host 签名规则复用空闲切换流程。仅限桌面端的规则无法启用服务更新。前台进程、自定义入口和开发检出不参与此流程。`@ramulus/host-service/rollout` 入口为桌面端和 npm 启动器提供签名更新检查。

监督进程优先从 `https://releases.ramulus.dev/channels.json` 选择兼容的原生包（不可达时回退到官方不可变的 `v*` 或历史 `npm-v*` GitHub Releases），核对地址、大小和 SHA-256，再计算解压目录的完整指纹。新进程认证就绪后，将当前和上一个构建写入 npm 的 `host-service/standalone.json` 或受管桌面端的 `host-service/desktop.json`。主动回退和新版本启动失败后的一次自动恢复，均需确认文件完好，且旧程序自行通过数据库只读预检。两者都会保留当前数据库。

`DESKTOP_HOST_PROTOCOL` 涵盖旧版工作台、桌面桥接和服务控制。发布声明、内置和下载构建的清单必须声明兼容的版本。停止当前服务前，桌面端的 Electron 运行时会分别用 `--preflight-host-db` 加载候选 Host，用 `--preflight-desktop-host` 加载配套的监督进程。两者都必须报告预期的发行版本和协议版本。监督进程预检不会获取租约或打开产品数据目录。

原桌面安装入口与 `host-service/builds/` 下选中的构建分别记录。启动和看门狗重启时会重新校验选择。更新的内置 Host 成功启动后会用其版本号替代选择记录，避免旧安装重新启用缓存。显式指定的 `RAMULUS_HOST_ENTRY` 仍然优先。

校验构建目录时，桌面端的选择记录也会保存各个公开网页资源的摘要。切换一次版本后，运行时通过 `previousDesktopWebAssets` 为已打开的标签页提供缺失的带哈希文件名的资源。它会核对当前网页目录和上一版本的文件摘要，无需允许回退到上一版程序。

Node 守护监督进程（supervisor）按产品主目录独占管理一个受管 Host 进程。Desktop 主进程与 CLI 均使用其本地控制 API，Workbench 仅导入 API 类型。前台直接启动的 Host 会独立监听，并在管理视图中显示为外部实例。

监督进程绑定一个临时回环端口，并在私有产品主目录中发布其监听地址与按实例生成的凭据，同时在同一服务目录下记录审查与操作日志。派发变更前，监督进程会将最新一次观测结果与已审查的目标及替换入口逐一核对。监督进程在 Desktop 退出后仍继续运行；而受管 Host 会在其监督进程的 IPC 通道关闭时主动退出。

监督进程在私有发现记录中声明数据库预检能力。接管旧监督进程或过期登录会话时，客户端在关闭前执行同样的候选程序检查，并再次核实活动状态。空间不足时原实例继续服务，同时报告所需和可用空间（MiB）。

替换受管实例之前，支持 `--preflight-host-db` 的候选程序会以只读方式预检现有数据库。检查失败时，原进程继续服务。预检后监督进程再次确认活动状态。支持空闲预留的受管 Host 同时检查在途写入与活跃任务，并在交接期间短暂暂停接收新的 HTTP 写请求。无法获取活动信息时，已排期的重启继续等待。进度上报区分步骤开始和提交。操作详情通过 `migration` 显示进度，通过 `failure` 提供空间不足或数据库异常的处理指引。

独占的 SQLite 租约用于阻止多个监督进程竞争。即使记录中的 PID 仍在使用，只要客户端能获取并立即释放该租约，就会忽略旧的发现记录。新记录由接任的监督进程发布。每个正常启动的 Host 进程在打开业务数据库前也必须先获取独占的 SQLite 租约，该租约在进程退出时释放。Host 会在关闭监听器及自有资源后写入停机观测记录，并仅在关停即将结束进程时才释放租约。重启流程会同时等待原实例退出并确认其干净释放资源的证据。

手动停止服务会在后续重启期间抑制 Desktop 的自动拉起；只有经过审查的显式启动在新实例完成鉴权后才会恢复自动启动。状态观测与操作查询绝不会暗中拉起 Host。结果未知的副作用会保留在原操作记录中，不能被静默重放。本地服务端口及其凭据仅对控制客户端私有可见。

控制客户端通过随机 nonce 观测本地配置的 Host，并使用产品主目录中的操作者凭据校验其回复；观测请求本身不携带凭据。Desktop Workbench 无需等待监听器就绪即可获取其本地源地址。

`@ramulus/host-service/computer-stdio` 入口会为 Desktop 与 Host 逐行转发内嵌 Computer 守护进程的警告日志，省略常规就绪与干净退出信息，并在快速重试期间合并相同的启动失败日志。

受管 Host 默认监听配置好的回环地址，也接受同 IP 地址族的显式 `RAMULUS_HOST_LISTEN` 通配地址，从而在 Host 对网络接口提供服务时本地观测仍保持可用。监督进程自身的控制端点始终仅绑定回环地址。

在源码仓库检出环境中，Host 入口指向同级的 `apps/host/src/main.ts`；分发包可通过 `RAMULUS_HOST_ENTRY` 指定已安装的 Node 兼容 Host 入口。审查流程会对可执行入口文件计算指纹。桌面发行包设置 `preferBundledNode`，即使用户的 Shell 指向旧版本 Node，监督进程和受管 Host 也会使用 Electron 自带的 Node。开发环境和独立 CLI 优先使用系统 Node。`@ramulus/host-service/node-path` 负责识别按版本固定的 Node 安装路径（Homebrew Cellar、pnpm `nodejs/<ver>`、nvm、fnm、mise、asdf、Volta、Scoop、Nix），并将其规范化为稳定的非版本化符号链接，确保长生命周期的监督进程与生成的 CLI shim 在 Node 及共享库升级后依然正常工作。监督进程由 Desktop 或本地管理命令按需拉起。

`@ramulus/host-service/paths` 定义由 Host、Desktop、CLI 与监督进程共享的规范双根目录布局：隐藏的产品主目录 `~/.ramulus`（`RAMULUS_HOME`）用于存放 `host/`、`runtimes/`、`models/`、`cache/`、`host-service/`、`desktop/` 与 `cli/`；可见的用户空间目录 `~/Ramulus`（`RAMULUS_SPACES_DIR`）用于存放 `Personal/`、`Companion/` 与 `Worktrees/`。当 `RAMULUS_HOME` 指向非默认目录且未显式设置 `RAMULUS_SPACES_DIR` 时，用户空间会自动隔离在 `<RAMULUS_HOME>/spaces` 下。Nightly 身份由版本标记 `X.Y.Z-nightly.N` 派生，使用主目录 `~/.ramulus-nightly`、该主目录下的用户空间、`24784` 端口和 `ramulus-nightly` 命令；Stable 与 Beta 继续使用现有主目录、命令和 `4317` 端口。解析显式路径时会先处理现有符号链接，再检查私有数据、用户空间和 Personal 是否与另一安装隔离。

未设置 `RAMULUS_HOME` 时，登录 Shell 缓存与桌面浏览器桥接标记文件也使用对应渠道的产品主目录。`ramulusComputerCliName` 选择该渠道的全局 Computer 命令。两种安装包中的驱动文件同名。

Desktop 和 Host 在启动时写入 `.ramulus-distribution`，重启后正式版与 Nightly 仍无法复用同一自定义目录。受管的独立 Nightly Host 检查 `https://releases.ramulus.dev/nightly/manifest.json`，校验对应平台的归档，并在激活前再次检查是否撤回。若 Nightly 归档在开始传输前返回 502、503 或 504，监督进程会在原超时期限内重试同一地址一次。默认等待一秒，也会遵循不超过 60 秒的数字形式 `Retry-After`。等待更久或格式不支持时直接停止下载。内置 Nightly Host 通常跟随 Desktop 更新。仅针对 Nightly 的签名补丁规则可批准独立更新，要求归档与专用清单的构建提交、递增序号和 `desktopHostProtocol` 一致。桌面端手动检查仍提供应用更新。离线回退要求上一版文件完整，数据库兼容且未升级架构。

当环境变量中未固定 `RAMULUS_HOST_URL` 或 `RAMULUS_HOST_PORT` 时，位于 `<RAMULUS_HOME>/host-service/listen.json` 的按主目录监听覆盖文件可保持 Desktop 与 CLI 同步在同一个活跃回环端口上。Nightly 会报告端口冲突并提供手动切换选项。Stable 或 Beta 自动引导时，若默认端口已被另一个 Ramulus 产品主目录或其他本地服务占用且当前主目录没有活跃受管实例，引导流程会在不打扰占用者的前提下挑选空闲回环端口，并在默认端口重新空闲后自动恢复。`diagnose()` 负责检查端口占用者（只读）、陈旧锁、过期构建（综合 `main.mjs`、可选同级 `build-manifest.json` 及监督进程修订号）以及脱敏日志尾部；`recover()` 支持切换端口（`switch_port`）、停止同一应用、同一系统用户且身份已核实的竞争监督进程（`takeover_port`）以及重置同主目录陈旧锁（`reset_and_start`）。`deferRestart()`、`cancelDeferredRestart()`、`reconcileBuild()` 与 `setAutoUpgradeWatch()` 共同协调基于空闲门控的自动构建升级：观测统计活跃/待定 Agent、阻塞审批/提问（排除已落定的失败与审查）以及活跃的 Host 后台任务（`busyJobs`）；延迟重启会等待连续空闲采样（默认 3 秒静默期）后再执行重启；`journal.json` 中的持久化 `autoUpgrade` 记录强制执行按修订号的熔断保护与取消记忆；当监督进程脚本或 Host 入口路径本身发生变化时，退出中的监督进程会在确认 Host 干净关闭后跨租约边界平稳交接，由替代监督进程继续执行同一重启操作的第 2 步。受管 Host 启动期间，`openDb()` 发出的 `{ type: "migrating", ... }` IPC 心跳会自动将就绪超时从默认 20 秒（`RAMULUS_HOST_START_TIMEOUT_MS`）延长至 5 分钟迁移上限（`RAMULUS_HOST_MIGRATION_TIMEOUT_MS`），并在当前操作步骤上实时发布备份/迁移状态。

监督进程会隔离损坏的 `journal.json`，清理或重建无效的 `control.json` 与损坏的租约文件，并保留最新 50 条已落定的操作、`latest` 与未决回执。它会在 `host.log` 和 `supervisor.log` 超过 20 MiB 时轮转，将 `kill(pid, 0)` 返回的 `EPERM` 视为进程仍存活，并提供经认证的本地回环 `POST /shutdown` 控制端点（对旧版监督进程自动回退 `SIGTERM`），确保客户端发起的监督进程替换与恢复在 POSIX 和 Windows 上都能优雅排空受管 Host。操作员发起停机达到 `stopTimeout` 一半时，POSIX 上升级发送 `SIGTERM`，Windows 上则重发 IPC 停机请求，避免半程硬杀并完整保留清理期限。

看门狗通过专用 IPC 通道检查已就绪的受管 Host 主事件循环。HTTP 观测接口继续供身份确认、活动检查和生命周期审查使用。看门狗默认每 30 秒探测一次（`RAMULUS_HOST_LIVENESS_WATCH_MS`，设为 `0` 可关闭）。默认连续三次成功发出探测却未获回应（`RAMULUS_HOST_LIVENESS_FAILURES`），且再次确认仍无响应后，才会请求关停。监督暂停或探测结果不明确时会重新计数。看门狗等待 Host 完整的清理期限后才强制退出，并在看门狗触发的正常退出或异常退出后尝试恢复。

自动恢复采用指数退避（`RAMULUS_HOST_CRASH_RETRY_BASE_MS`，默认 1 秒）。每个滑动窗口（`RAMULUS_HOST_CRASH_WINDOW_MS`，默认 5 分钟）最多允许看门狗主动关停一次，自动重启最多尝试四次（`RAMULUS_HOST_MAX_AUTO_RESTARTS`）。替代实例沿用同一监督进程的额度。显式停机后会抑制自动启动，自动升级期间的早期失败保留各自的恢复状态。

本机状态响应按 UTF-8 编码后的字节数限制在 4096 字节内。必要时省略末尾的任务摘要，保留完整的身份与活动计数。状态检查临时超时会重置连续空闲计数，保留已排队的重启。确认操作时会重新检查 Agent 和后台任务的活动量。若 Host 在确认期间崩溃，旧操作不会作用于替代实例。自动恢复会核对原 Host 身份。即便进程成功释放了资源，运行时致命故障仍触发恢复。

在 macOS 上，桌面端与监督进程通过系统自带的 JavaScript 自动化桥接调用 Security.framework 的 `SessionGetInfo`。监督进程将十六进制审计会话标识写入 `control.json`。查询异步执行，有超时限制，不依赖 `SECURITYSESSIONID`。只有能访问 Aqua 启动管理器的本地图形客户端才可发起会话交接。旧版本记录缺少标识时可交接。若记录显式写入 null，表示原生探测失败，自动会话恢复会保留当前监督进程。

`status()` 报告 `supervisorSessionMismatch` 时，由当前有效会话中的客户端直接替换监督进程，防止新进程继承失效的登录会话。自动交接前，客户端会重新认证并确认是同一个空闲 Host，发送停止信号前再次核对监督进程身份。等待服务退出时状态为 `stopping`，并保留 SQLite 租约文件。交接时会去除临时的桌面桥接地址、令牌与所有者进程号，让 Host 从磁盘读取当前桌面端的连接信息。

交接时如果 Host 仍忙，已验证的图形客户端会为新启动的原生 Agent、无头浏览器及嵌入式 Computer 进程创建临时启动进程。监督进程通过私有 IPC 把连接信息交给同一个受管 Host。每个子进程使用独立的双向认证本地连接传输标准输入、输出和取消信号，并支持按需忽略不需要的输出流以避免多路复用背压阻塞。正在执行的回合和任务保留原进程。原 Host 退出后，临时启动进程随之停止。启动失败不会自动重发消息。

`@ramulus/host-service/ipc-endpoint` 实现跨 POSIX Unix Domain Socket 与 Windows Named Pipe 的本机 IPC 端点原子发布协议：服务端先 bind 私有同级 `.p<hex>` 临时路径，再通过独占 `link()` 或经实连探活确认已死后的单次 `rename()` 发布（仅 `ECONNREFUSED`/`ENOENT`/`ENOTSOCK` 判死，绝不把超时或 `EPERM` 误判为已死），且 `close()` 退出时绝不删除规范路径。外部守护启动器则使用 `reclaimDeadUnixSocket()` 防止误删活跃或不可判定端点。

`@ramulus/host-service/pty-holder` 与 `@ramulus/host-service/pty-vt` 定义独立 PTY Execution Holder 的版本化本机 IPC 协议、按主目录 `0o600` 密钥双向 HMAC-SHA256 认证、`(hostId, dataEpoch)` 时间线绑定，以及纯 Node VT 模式追踪/重水化与重放期设备查询序列清理。

`@ramulus/host-service/agent-relay` 定义 Phase 2 外部 Agent 进程中继协议与 `RelayedAgentAckCursor` / `JsonLineItemAckFloor`，支持 stdio Agent 子进程跨 Host 重启存活并从 `keepFrom` 完整重放未闭合流式条目。

`@ramulus/host-service/hang-watchdog` 提供基于 `worker_threads` 与 `SharedArrayBuffer` 的主线程假死看门狗和阻塞调用槽标注；`@ramulus/host-service/terminal-hooks` 提供面向 Claude Code、Codex 与 OpenCode 的显式可选终端活跃状态钩子管理（详见 [Host 执行层架构](../../docs/zh-CN/architecture/host-execution-layer.md)）。
