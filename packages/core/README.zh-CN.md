# @ramulus/core

[English](README.md)

[受信设备管理](../../docs/zh-CN/architecture/remote-device-access.md) — 可选的 `DeviceGrant.management` 将受信权限与配对能力、维护权限分开。`ManagementRequest` 和 `ManagementReview` 分别描述设备操作和机主决定。

`agent.delegate` 和 `assignment.apply` 的可选字段 `wakeParent` 用于请求异步跟进。Host 为符合条件的请求记录 `Assignment.parentWake`，取值为 `armed` 或 `pending`。字段缺失时保留原行为。待处理的跟进消息可通过 `delegationUpdates` 携带任务 ID、状态和报告 ID，供合并通知使用。

工作区文件流式写入磁盘时，下载上限为 4 GiB。通过桌面端 IPC 一次性传输整个文件时，缓冲上限为 100 MiB。各格式的预览上限保持不变。

`Routes.genuiAssetDownloadTicket` 通过 GenUI 卡片和资源键定位音视频原件，沿用工作区文件的下载上限和票据结构。

`HostProofRelayCapabilities.unmeteredReprDigest` 用于声明已配对的非计量 Relay 会话的可选能力。符合条件的区间 GET 使用 `RELAY_RESUME_DIGEST_PREFERENCE` 请求完整内容的 SHA-256 `Repr-Digest`。大小限制按整个文件计算（1 至 5 MiB），需要已收到部分内容且剩余超过四分之一。

`HostProofRelayCapabilities.peerRelayUdpRtc` 在已验证的会话中声明原生 UDP 试点能力。`RPD1` 数据报的角色字段标识当前这一跳的端点。每个方向用独立的 256 包窗口去重。丢包时保留绑定，由内层传输协议负责恢复。Relay 和两端分别签署不同的挑战消息。关闭签名通过验证后，该绑定在到期前不能复用。

浏览器中继能力由 `peerRelayIce` 单独声明。`peerIceSdp` 清除收集到的候选并替换连接地址，再由本地加入一个获准的 IPv4 UDP 地址。`DirectAnswer.maxReceiveFrameBytes` 是可选字段，缺省时绑定 DTLS 的发送端按 16 KiB 分帧。

`skill-guidance.ts` 为环境引导、`ramulus-env` 索引和保留的执行引擎提供共同的工具选择顺序。它只生成提示文本，不执行操作或授予权限。

`Routes.filePlayback` 提供可选的工作区分段预览。`MediaPlaybackInfo` 包含源文件版本、大小、时长和音轨信息。每段时长为 3.2 秒，大小上限为 2 MiB。旧版 Host 缺少此接口时，客户端可回退到原文件预览。

`BrowserCursorEvent` 用归一化视口坐标表示单个会话和控制租约中的 Agent 动作。`agentCursorLabel` 优先采用显式任务标题，排除从提示词截取的默认 Agent 标题。`ComputerCursorSettings.idle` 为可选项，缺省时停留 30 秒，`short` 为 15 秒，`control` 表示显示至控制结束。

`CompanionWorkerSession.originMessageId` 可选，由 Host 记录聊天或 CLI 主轮次派发任务时对应的公开消息。旧记录、手动启动的 Worker 和后台任务可省略此字段。

`companion.matter.update` 支持可选字段 `expectedVersion`，取自完整读取伙伴文件时返回的版本。支持该字段的 Host 会以 `conflict` 拒绝过期编辑。旧调用方可以省略此字段。`notes` 只包含 Markdown 正文。

Library 按执行器和可选工作区分配资源。`library.assign` 命令对单条资源的多个目标一次提交一个修订。Hook 仍需按当前修订确认。`changeLibraryTarget` 投影保留其他分配。原生写入记录可通过可选字段 `shared` 标识共享目录中的文件，区分共享可见与直接分配。

`NativeSyncStatus.supportsInstructionProtection` 表示 Host 可以通过 `instructionIssue` 和 `affectedExecutors` 报告项目指令问题。可选的 `nativeSync.followWorktrees` 列出 Host 工作区 ID，`nativeSync.localInstructionFiles` 则按工作区 ID 和相对文件名标记本机管理的文件。省略设置时保留原有选择。

支持 `NativeSyncStatus.supportsBatchEdit` 的 Host 可通过 `library.editBatch` 一次更改暂停状态、本机可用性或分组。请求包含 1 至 200 个不重复的条目 ID 及核对时的修订号。`library.targetBatch` 可附带分配变更的修订号映射，写入前核对已提供的修订号。

Library 预览可携带条目 ID 与修订号。原生交付状态可包含已核实的指令路径、已撤回的文件及支持的项目 MCP 文件名。`library.switchInstructionSet` 的版本绑定候选集合、分配与当前文件内容。旧版 Host 可省略预览能力。`portableMcpServer` 为不同服务生成独立的环境变量引用，拒绝不安全的值和含义不明确的键。

`AgentCapabilities.fastTier` 和 `ModelOption.supportsFast` 表示执行器和模型是否支持加速。速度设置只用 `ModelSelection.fast` 表示。原生速度标识仅在 Agent 适配器内部使用。

`EXECUTOR_DISPLAY_ORDER` 包含 `kilo`、`factory-droid` 和 `minimax-code`。`AgentCapabilities.readOnlyEnforcement` 描述适配器如何约束只读任务，缺失时视为未知。`AuthSessionView.requiresLogin` 表示保存网关后仍需登录原生账号。自定义 ACP 可选择启用 `isolateHome`。可选字段 `HostCredential.gatewayAuth` 区分匿名目录、网关密钥和 Agent 密钥，不暴露密钥内容。旧记录可以缺少这些字段。

适配器可以为完成登录等需要本人确认的操作设置 `PermissionOption.requiresUserInput`。`automaticApprovalOption` 只选择未标记为需要本人确认的 `allow_once` 选项。旧版选项缺少该字段时仍可读取。

`question.requested` 和会话问题通过可选的 `QuestionMode` 区分阻塞式原生请求（默认）、`non_blocking` 非阻塞请求和 `message` 消息回复。消息回复由 Host 通过 `replyTo` 绑定原生会话。三者共用仅限人工操作的 `agent.answer` 命令。

`projectQuestionAnswer` 为 Host 和客户端生成一致的问题记录，遮盖敏感值并保留跳过的字段。Host 在保存前校验答案，客户端收到成功回执后即可使用同一投影。

问题和阻塞式问题预览通过 `skipPolicy` 声明可跳过整组（`request`），或同时支持整组和逐题跳过（`individual`）。省略时保留原行为。`answers: null` 表示明确跳过整组，空对象仍表示提交空表单。部分作答时，`[]` 表示明确跳过该题。整组跳过在历史中记录为 `status: "cancelled"` 和 `skipped: true`，部分跳过则保留在答案映射中。

只有 `RemoteAccessStatus.relaySetupPending` 明确为真时，客户端才可默认选择首次开通。`RelayProvisionInput.onlyIfPending` 要求 Host 拒绝已过时的开通请求。`RemoteAccessConfigUpdate.declineRelaySetup` 记录用户拒绝开通的选择，保留现有路径。旧版 Host 缺少该状态字段，沿用手动设置。

`RemoteAccessConfig.allowNatTraversal` 与 `RemoteHostBinding.allowNatTraversal` 分别控制 Host 和设备两端的应用自动直连，未设置时均默认开启。`PendingRedemption` 在注册期间保留本地选择，线上 `RedeemInvite` 格式不变。设备必须先在已验证的 Relay 会话中收到肯定的 `HostProof.natTraversal`，才能向 `HostAccessRoutes.directOffer` 提交仅含数据通道的 `DirectOffer`。

`NotificationPushTarget` 为 Host 的精简推送载荷增加严格校验、与渠道无关的 Agent、Companion 或 Plan 目标。Mobile 会按接收应用的 URL Scheme 解析该目标。旧客户端和 Host 仍可使用原有的 `deepLink`、`hostId` 与 `agentId` 字段。

已配对设备可为 Relay 上的事件订阅请求 `pathHints=1`。`RELAY_PATH_HINT` 是可丢弃的 SSE 注释，无事件编号、地址或凭据。仅用于提醒对端重新检查直连。旧客户端不请求提示，旧 Host 忽略此参数。

Relay 身份请求可用 `RELAY_INITIAL_READ` 指定 `Routes.snapshot` 或 `Routes.events`，对应响应头 `RELAY_INITIAL_PROOF` 以无填充 base64url 编码 `HostProof` 的 UTF-8 JSON。旧 Host 返回独立的身份响应，旧客户端不发送该请求头。

`CloudBindingStatus.heartbeatFailure` 可区分需要重新登录、临时网络故障和目录更新被拒绝。`CloudAccountRoutes.localAccess` 接受本机操作端的 `CloudLocalSessionRequest`，返回不含刷新令牌的 `CloudLocalAccess`，独立会话则返回 `null`。

带有 `routes=1` 的已认证身份响应可包含 `HostProof.tailscale`。独立签名覆盖 Host 身份、实例、随机挑战、授权 ID，以及当前 HTTPS 地址或 `null`。原身份凭证保持不变，旧客户端忽略扩展，旧 Host 不返回扩展。设备列表提供 `canAddTailscale` 时，只有操作者可请求 `UpdateDeviceGrant.addTailscale`。

对于已获局域网授权的设备，已认证的 `routes=1` 响应还可携带 `HostProof.lan`。独立签名绑定 Host 身份和实例、随机挑战、授权 ID 及最多八个局域网地址。签名的 `null` 撤回之前同步的地址。旧版 Host 等未返回此字段时保留现有地址。可选字段 `RemoteHostBinding.syncedLanOrigins` 记录该状态，设备授权保持不变。

[发布策略](src/release-policy.ts)定义发布工具、监督进程和工作台共享的签名策略白名单及版本。调用者提供已安装的版本、通道、平台和本地灰度分组。通过验签的策略也没有更改权限的能力。内置策略公钥的客户端与发布工具共用一把固定公钥，交接更新前必须重新获取并验证签名策略。

`HostMaintenanceCommand` 将 [Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host) 限定为状态查询、检查更新、预览、确认和取消。`HostMaintenanceStatus` v1 不含路径、进程号、凭据和原始诊断信息。设备配对后才可通过授权记录开启 `hostMaintenance`。字段缺失或为假均表示关闭，并且始终需要完整范围和 `admin` 权限。

`HostBindingsDocument` 的可选字段 `aiSharing` 记录本设备的共享选择。待完成的注册可暂存首次选择，直到配对成功。该偏好不授予 Host 操作权限。

`AgentAccessSummary.depth` 和 `Assignment.depth` 记录委派层级。Agent 树的深度、直属子 Agent 数和树内总数均无固定上限。

可选字段 `Assignment.fromCompanionId` 记录发起委派的伙伴，其所属主机和数据世代由 `fromAgent` 确定。该字段仅用于展示，不授予任何 Agent 权限。

`model-selection.ts` 统一解析无歧义的模型别名、可用推理档位和不同范围的模型偏好。匹配的固定配置优先于工作区和全局记录。档位只属于对应的执行器与模型。

`companionExecutorSettings` 先解析角色和显式配置，再按最终执行器查找固定模型。切换执行器时清除旧模型，切换模型时清除旧的推理强度和加速设置，调用方显式提供的字段除外。可选的 `mainFast` 和 `workerFast` 区分明确指定的加速设置和未设置的偏好。

`ModelOption.nativeDefaultEffort` 是跟随原生默认时使用的可选配置档位。显式选择模型时仍使用目录推荐档位。

可选的 `AgentSession.updateTurnEffort` 只针对指定原生回合 ID。更新成功仅影响后续步骤，不代表已经发起新的推理，也不改变后续回合的默认配置。

如果原生端在步骤之间读取会话设置，适配器可实现 `AgentSession.updateSessionEffort`。该方法仅调整当前原生会话的推理强度，新档位也会用于后续消息。无法实时应用时不写入并返回 `false`。写入结果未确认时抛出异常，让 Host 在下一次发送前恢复会话。

原生锚点、导入历史、会话回合及伙伴回合的可选字段 `runtimeModel` 记录观测到的运行模型和推理强度。客户端将其与模型选择分开，缺少运行信息时显示未知。

可选的 `Agent.nativeTasks` 快照和适配器事件 `tasks.updated` 通过原生会话、任务 ID 和可选的工具调用 ID 标识后台任务，不包含命令文本或输出。空列表会清除快照。

`Agent.nativeGoal` 保存当前原生会话最近一次确认的目标。可选的 `goals` 能力要求适配器实现 `AgentSession.updateGoal` 并发送 `goal.updated` 事件。仅有斜杠命令不足以声明该能力。

`goalState` 允许独立于 `goals` 观察目标。`SlashCommand` 可声明已验证的 `goalActions`，并在启动依赖只读模式排除的工具时标记 `goalRequiresTools`。

`Readiness.catalogExpiresAt` 记录已有目录何时需要在使用时重新验证。`executorCatalogNeedsRefresh` 区分原生探测与 `modelsOmitted` 精简数据的按需补全，并跳过等待登录、待安装和不支持目录的状态。

适配器可以实现 `probeBackground` 供后台检查使用。用户选中执行器时，Host 可用完整的 `probe` 替代尚未结束的后台检查。`auth.readRateLimits` 的可选参数 `background` 允许适配器跳过可能触发凭据提示的自动额度查询。

`Readiness.probeFailure` 区分原生探测失败和成功返回空目录的情况。精简投影中的 `modelRevision` 标识完整目录。客户端使用 `ExecutorModelsCatalog.revisions` 将补全的列表与各自的投影匹配。

Host 正在复核、探测失败、返回空列表或等待确认缩减时，`Readiness.catalogFallback` 携带原因和上次确认时间，不代表已授权或可以运行。凭据或隔离配置的可选字段 `configRevision` 随启动配置变化，常规验证不改变它。

`AgentEventQueue` 在保证事件顺序的同时，向进程驱动会话与内置工具流提供生产者背压。消费者在观察到会话结束前会先排空队列中的全部记录。

`ContextUsageSummary.compaction` 标记最近一次压缩，`tokensBefore` 记录压缩前的窗口用量。此时若 `contextTokens` 为空，说明仍在等待压缩后的用量。

预设形象的可选 `frameStyle` 和图片包的 `crop.mask` 保持与第一版边框枚举兼容。`crop.focus` 是归一化的取样点，`crop.outline` 是由 3 至 128 个归一化顶点构成的非空多边形，优先于取样点。`crop.sourceThumb` 标记未裁切的缩略图。带版本的 `crop.subjectThumb` 对应存放在缩略图槽位的居中透明角色。矩形参数把原图坐标映射到预览图，选区标识用于判断轮廓是否失效。旧客户端可展示基础边框，保存时可能丢弃新字段。保留导出的角色包即可在升级后恢复。

静态 Companion 头像及第一版头像包可选填 `pivots.portraitEyes`，用两组 `[x, y]` 标记瞳孔中心。坐标以构图前原图的左上角为原点，分别取宽、高的比例。原有分层 SVG 支点的单位保持不变。旧版 Host 可能忽略这些可选坐标，图片仍能正常使用，升级后可重新标记双眼。

Companion 设置与 Host 调度共享 `companion.ts` 中的执行器选择规则。Worker 执行会先将 Companion 的主覆盖应用到 Host Worker 默认值上，再应用 Companion 自身的 Worker 覆盖。

新 Host 首次初始化时，Companion 执行器默认使用「完全访问」。已保存的 Host 权限模式和单个伙伴的独立设置优先。旧 Host 缺少权限字段或需要重建默认设置时，仍使用「询问」模式。工作区授权单独管理。不可信触发器及标记为 `readonly_triage` 的任务始终使用只读权限。

语音契约涵盖 Host 本地离线语音转文字模型（`VoiceSttProvider`、`VoiceTranscribeResult`、`VoiceRoutes.transcribe`）以及回复语音合成。

Host 可通过 `LocalVoiceStatus.incrementalDictation` 声明支持增量听写。客户端在此标志开启时可先调用 `VoiceRoutes.prepare`，再分段发送语音。旧版 Host 缺少该标志时仍可整段上传。

`VoiceConfig.terms` 是主机词表，最多包含 500 个不重复的词，每词可指定最多 10 个听写别名和一个朗读读音。各字段上限为 64 个 UTF-16 代码单元。客户端通过 `VOICE_VOCABULARY_ACCEPT` 协商扩展词表，Host 通过 `LocalVoiceStatus.extendedVocabulary` 声明支持。缺省时使用开发术语预设，显式清空后保留空列表。`LocalVoiceStatus.livePreviewReady` 表示托管的 X-ASR 桥接能力。客户端通过 `VOICE_CATALOG_ACCEPT` 协商扩展模型目录，旧版 SDK 仍可读取状态和结果。

新写入的模型 ID 必须来自当前目录。读取旧版 Host 的响应时，`LocalVoiceStatus` 会过滤已下架的模型，`VoiceConfig` 与 `VoiceTranscribeResult` 将对应 ID 映射为 `null`，保留转写文本。

加载配置时由 `VoiceConfig` 提供默认值。`VoiceConfigUpdate` 仅携带发生变更的字段，因此调整播放偏好不会覆盖当前启用的转写模型。

新语音配置默认使用 `local_neural`。安装两个 Kokoro 包后，普通话默认使用 v1.1 的 3 号音色（`zf_001`），英文默认使用 v1.0 的 3 号音色（`af_heart`）。`ttsKokoroAuto: false` 固定使用一个模型和音色。缺少该字段时，保留已有的非默认音色和其他模型。

Host 在 `LocalVoiceStatus.ttsModels` 中声明支持的离线 TTS 模型。Qwen CustomVoice 使用共享预设列表中的具名音色，并支持保存在 Host 语音配置中的可选表达指令。当 Qwen 是当前选中且启用的本地模型时，可选的常驻预热偏好生效。Qwen 流式媒体类型约定为 24 kHz、单声道、有符号 16 位网络字节序采样。

纯领域规则、契约 Schema（zod）、身份标识与归属模型。

`Host.compatibility` 可选地报告本机 Host 协议、最低客户端协议和支持的功能。`Host.buildSha` 可选地携带 40 或 64 位小写完整构建修订号；旧 Host 摘要可以省略这两个字段。CLI 安装状态会标明所选可执行文件是 `ramulus`、`ramulus-nightly` 还是 `ramulus-computer`。

`permission-settings.ts` 定义 Host 的 Agent 默认权限（含 `agentProjectScope`：默认及 `smooth`/`unrestricted` 为 `"all_projects"`，`safe` 为 `"current_project"`，并投影至 `ActorContext.scope.projectScope` 与 `AgentAccessSummary.projectScope`）、工作区记忆、「完全访问」确认状态与版本化更新。客户端通过快照与事件解码读取这些设置；缺少 `agentProjectScope` 的旧存储记录默认回退为 `"all_projects"`。

`resolvePermission` 让工作台与 Host 共用权限偏好优先级。`approval.ts` 先用原始请求判断风险，再缩短摘要中以字面量设置的环境变量。命令字段保留完整命令并遮盖可识别的凭据。摘要和 Agent 提供的原因仅供核对，不授予权限。

工作区和工作树条目的可选字段 `linkedAgentId` 记录关联的顶层会话。`worktree.linkAgent` 仅允许关联同一 Host、项目和仓库中另一工作区的可用会话。传入 `agentId: null` 可解除关联。创建者 `createdByAgentId` 和会话的 `workspaceId` 均保持原值。

`normalizeGitCloneInput` 支持粘贴 `git.exe clone` 命令，包括带 PowerShell 调用运算符和引号的可执行文件路径。工作树发现会统一路径分隔符，并保留 UNC 共享路径开头的两个斜杠。

`HostWorktreeDiscoverySettings` 默认开启实时监听并自动纳管 Git 工作树，包括 HEAD 处于游离状态的工作树。Host 对缺失的字段使用默认值，并保留已保存的选择和忽略路径。

定时调度契约描述绑定到 Workspace 的自动化任务、运行记录及其变更操作。日历模块针对给定周期、参考时刻与 IANA 时区确定性地计算触发时间。

手动和自动触发计划时，轮次来源均为 `schedule`。如果定时轮次需要不同的启动参数，适配器可通过 `StartOptions.turnOrigin` 和 `AgentSession.needsResumeForTurn` 在原生会话中恢复工作。

`McpHealthReport` 的账号摘要限于该服务器的 MCP OAuth 账号和已配置的请求头账号。

`ProfileProbeResult` 通过 Host API 承载隔离 Agent Profile 的认证状态与账号摘要。

`accounts.ts`、`model.ts`、`commands.ts` 与 `events.ts` 定义了本机多账号发现与凭据/刷新令牌安全导入契约（`DiscoveredAccountCandidate`、`ProfileImportPreviewResult`、`ProfileImportResult`、`AccountVaultRoutes.profileDiscover`/`profileImportPreview`/`profileImport`）以及单执行器账号池契约（`AccountPool`、`AccountPoolMember`、`AccountPoolMemberHealth`、`ExecutorBindingTarget` / `AgentAuthOverride` 的 `"account_pool"`、会话级粘性租约 `Agent.poolLease`、`AgentNativeSession.authTargetKey`、`agent.switchAccount`、`Snapshot.accountPools` 与 `pools.updated`）。

`UsageExecutorQuota` 描述单个账号、Profile 或网关条目，额度列表与用量摘要共享这一契约。

[浏览器串流](src/browser-stream.ts) 在 JPEG 数据前使用 8 字节大端序帧头，依次记录 32 位载荷长度、16 位视口宽度和 16 位视口高度。视口尺寸以 CSS 像素为单位。长度为零表示心跳。`BrowserFrameReader` 可以处理拆分或连续到达的数据包，在分配内存前拒绝超过 8 MiB 的载荷。[图片尺寸探测](src/image-dimensions.ts) 单独读取编码图像的尺寸。

共享的[帧调度器](src/viewer-timing.ts)会在小幅抖动时保持原有节奏，遇到停顿或速率变化时重新计时。`BrowserFrameReader.pushMessage` 可直接使用完整单帧 WebSocket 消息中的载荷。

`ComputerOpenSession` 要求传入已有目标的 ID。`ComputerTargetKind` 支持窗口和显示器，`BrowserBackendKind` 标识桌面桥接、无头 CDP 或后端不可用。旧版 `smart` 输入模式解析为 `background_only`。参见[目标选择与升级](../../docs/zh-CN/architecture/computer-control.md#目标选择与升级)。

Computer 契约包含二进制媒体帧格式，以及用于限制接收窗口的直连 WebSocket 帧确认消息。v1 确认消息可附带查看器的 60 或 90 FPS 播放上限。原生 v2 套接字可接收 60、90 或 120 Hz 的显示刷新率。

Computer 统计信封可连同守护进程的输出帧率一起携带采集与编码器的测量数据。

在实时操作模式下，人工控制的 `ComputerSession.controller` 可以携带 `liveGesture: true`，表示查看器正在临时输入。租约 ID 仍标识唯一的输入方。省略该标记时沿用原有租约语义。

只有 Host 可以在会话控制通道上发送 `live.status.changed`。该消息不携带运行标识、转写或指标。查看者可使用自己的凭据重新获取当前状态。

可选的实时运行字段用于区分电脑会话和某一次模型连接。`ComputerLiveInstruction` 将文字绑定到运行标识和命令标识。`live.audio.*` 控制消息携带通道标识和运行标识。音频包独立于视频编号。实时耗时统计显示近期样本数、P50 和 P95，没有样本时省略对应序列。可选的操作速度只影响自动操作间隔，逐次点击确认单独控制。

可选的 `timings.readyToStart` 记录实时工具调用就绪入队至处理函数开始之间的等待时间。执行前取消的调用不计入样本。原有 `tool` 单独统计执行耗时。两者都不能证明应用已经完成绘制。

可选的 `ComputerVisionCaptureMetrics` 描述一次成功取图。来源包括近期窗口像素（`window_stream`）、完整编码静帧（`stream_still`）和重新采集（`fresh`）。各进程独立测量时长，单位为微秒。Host 的 IPC 往返已包含原生处理时间。

标准档各计时序列可选，单位为毫秒。`steerWait` 统计纠正取图前等待原回合的时间。`attachmentSave` 统计创建附件的时间。`sessionReady` 与 `attachmentResolve` 可以重叠。`nativeSend` 与 `nativeSteer` 计至适配器确认。`steerEcho` 从纠正派发计至原生会话回传匹配的输入标识。回传可能早于确认。`steerFirstText` 从回传计至主助手关联消息中的首段非空文字。没有匹配的回传时不记录这两项。`turnFirstText` 和 `turnElapsed` 从原始派发计至回合首段有效文字及回合结束，改口不会重置。输入级 `feedback` 从取图前起算，包含受理等待。各重叠区间不能直接相加。

可选的 `feedbackCoverage` 按本次运行统计输入。已匹配数 `matched` 减去估计数 `estimated` 即为准确关联数。其余输入分为待定、缺测和已取消。反馈耗时窗口保留最近 64 个匹配样本，包含估计值。查看分位数时应结合覆盖情况识别缺测。

实时协同的新回合和回合内纠正回执均可包含用户消息的 `itemId`。会话声明 `expectsSteerEcho` 时，Host 须收到原生确认和匹配的 `turn.steerEcho` 才允许自动操作在纠正后恢复。适配器可以在 `steer` 时接收 `inputItemId`，在原生会话回传匹配的标识时发出 `turn.steerEcho`，在助手文字事件中返回 `afterInputId`。值为 `null` 表示未确认输入边界。Host 可将核实后的关联写入助手消息的 `computerLiveInputId`。这些字段均可省略。

急停可以携带请求标识。只有 `ComputerEmergencyStopResult` 的请求、目标和确认状态都匹配时，才能确认停止。用户消息上的可选 `computerLiveInput` 标记用于阻止自动恢复重放受保护的回合。旧消息仍可读取。

[Computer 录屏](src/computer.ts) 通过 `ComputerRecordingOptions` 定义 MP4 输出位置、帧率、编码和码率预设。`ComputerRecordingStats` 区分目标帧率、完整源帧数、编码帧数、实测帧率和编码丢帧数。实时查看器单独使用自己的预设。

`probeSeq` 标识新的 RTT 样本。`allowPublicDirect` 与 `allowManagedTurn` 相互独立，默认都关闭。托管分配契约检查两份独立的短期凭据和仅限中继的 ICE 策略。

不包含任何 UI、Host、SQLite 或 Provider 会话逻辑，由客户端与 Host 两侧共享。

归档控制既可查询单个 Agent，也可为完整 Agent 列表构建一份定时任务阻塞索引；两者均取最近一个未归档的定时后代，同级并列按输入顺序决胜。

GenUI 契约（`genui.ts`、`genui-stream.ts`）定义归属 Host 的内联可视化界面元数据、限额（`512 KiB`，每条消息最多 8 个界面）、离线运行库 ID（`chart`、`d3`、`katex`、`marked`、`react`、`three`）、`::genui{...}` 指令的格式化与解析，以及线性流式 HTML/CSS/SVG 稳定化（`stabilizeStreamingHtml`、`stabilizeStreamingSvg`、`extractCompleteCssPrefix`）与结构完整性校验（`checkGenuiCompleteness`）。

工作区、项目、编排、终端、浏览器、电脑会话、Spec、计划和运行记录的 URI 通过 `host` 查询参数保留显式指定的 `hostId`。未指定 Host 的链接格式不变。复制的资源 ID 属于对应 Host，共享链接不包含目录的数据版本或授权 ID。

文件和差异链接保留工作区和可选的 Host。文件链接中的 `#L18C7-L26` 表示从第 18 行第 7 列到第 26 行。交付物链接保留 Companion ID。路径中的空格、括号和非 ASCII 字符经过编码后可还原。

统一标识符与标记规则（`identifiers.ts`）定义内置执行器 ID、多 Host `<source>~<encoded>` 作用域辅助函数、Ramulus 与原生会话 ID 解析/格式化（支持 `custom:<slug>` 执行器及冒号/斜杠）、带前缀实体分类、规范 `ramulus://` / `artifact:` URI 解析/格式化、通用 `::directive{...}` 解析、代码块围栏安全的协议信封扫描（`<ramulus-*>`、`<carried_context>`、`<system-reminder>`、`<!-- ramulus:human:start -->`），以及单一来源的纯文本/朗读/预览/富文本导出降级规则。参见 [标识符与引用](../../docs/zh-CN/architecture/identifiers-and-references.md)。

容错读模型解码（`text-bounds.ts`、`resilience.ts`）为 Host 投影元数据（`AssignmentBlockerDetail`、`CompanionStreamPhase`、`ComputerTarget`、`CompanionPendingPermission`、`CompanionTurn`、`NotificationRecord`、`BrowserSession`、`Agent.pendingNativeTitle`）提供 UTF-16 代理对安全的有界显示截断，并提供分层故障隔离解码器（`parseSnapshotResilient`、`parseHostEventResilient`、`parseConversationResilient`），在保持对 Tier-A 结构身份/游标字段和调用方写入命令严格校验的前提下，对单个畸形记录进行挽救或隔离。

- 入口：`src/index.ts`
- Workspace 依赖：无

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 视频工作室

工作室的录制和时间线支持 30、60 和 120 帧/秒。可选字段 `capabilities.fps120` 表示支持 120 帧/秒。所选帧率是目标值，实际帧率受显示器刷新率、摄像头出帧和编码能力限制。

可选字段 `capabilities.pointingHand` 提供当前会话的 Host 标准手形 PNG 和归一化热点。`studioHandFrame` 计算透明留白，使预览和导出的指尖对齐。

时间线可选字段 `cursorEffects` 控制系统形态、平滑强度、旋转、模糊和片尾行为。片段可用 `cursorHidden` 隐藏独立指针和可视点击效果，用 `cursorRaw` 保留原始轨迹。这些效果均按输出时间计算。旧采样没有 `shape` 时沿用选定样式。

Host 和草稿预览共用 `src/studio-pointer.ts` 的事件解析、片段遮罩、输出帧采样和指针尺寸计算。向后拖动时按目标帧重新定位指针。离开窗口或进入遮挡区域时会断开轨迹。自由移动时结合前后相邻采样平滑轨迹，拖动时保留原始位置。按下和松开事件齐全时，即使触发闲置计时，按住期间也会保留指针。

Host 声明 `controlsExclusion` 后，工作室客户端才会发送 `controlsWindowId`。可选能力 `cameraCutout` 允许录制时为人像轨指定同名标记，未指定时保留画中画布局。Host 声明 `cameraMp4` 时，客户端可发送 MP4 封装的 H.264 人像轨。旧版 Host 仍接收 WebM。

视频工作室在 `src/studio.ts` 验证源片段、布局和请求。源时间使用毫秒和左闭右开区间。缩放按片段相对输出时间计算。使用 `studioSourceAt` 反查素材时间，用 `studioTimelineValid` 检查工程引用。

预览与渲染共用视频工作室的构图、背景和连续运镜参数。可选的焦点终点坐标用于在运镜区间内平移。

内置背景的曲线和色彩定义位于 `src/studio-art.ts`。鼠标外观、平滑和静止隐藏均为可选时间线字段。未设置这些字段的旧时间线保留原有行为。

## 配置契约

`settings.ts` 定义显式偏好键、范围、取值和目标消息契约。新增可写键时同时声明设置项和校验规则。`configuration.ts` 定义会话、启动及资源库的受限视图，禁止包含凭据内容和原生指令正文。

操作者视图 `SessionIdentity` 和 `LibraryConsumers` 分别区分候选账号与已有租约、采用记录与未来分配。`PluginImpact` 携带不透明的复核版本。`McpHealthReport` 分别表示已观测工具和启用的子集，未知的启用清单可为 `null`。可选字段 `LibraryEntry.serverRedacted` 标记受保护连接设置的只读摘要。`McpLoginStatus` 只包含流程 ID、状态与过期时间。

`AccountChange` 区分查询解析与复核后的绑定或账号池修改。`AccountImpact` 报告影响范围、回退绑定与已有租约引用。版本关联提案、Host 和相关记录。`selectExecutorBinding` 依次检查工作区、项目与执行器绑定。启动时会话覆盖优先。

用 `agentPreferenceOperation` 判断动作能否进入 Host 实时授权检查。`ComposioOAuthInput` 与 `ComposioApiKeyInput` 共享分配校验。`AccountReadback` 区分已确认、不匹配和未知的原生结果。`AccountImpact` 分别列出身份、启动参数和活跃租约的影响。

`SkillFileChange` 通过 `expectedHash` 区分预览（省略）、新建（写入时传 `null`）以及覆盖或删除（传入已复核的哈希）。`SkillFileResult` 返回变更前后的哈希、字节数和结果，省略文件正文。
