# Skill + CLI 能力注入、递归编排与多 Host 架构

[English](../../en/architecture/skill-cli-system.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

Ramulus 通过**引导优先（Guidance-First）、零安装、零侵入的 Skill + CLI 体系**以及**最小硬红线拦截的 Host 授权底座**向原生外部 Agent 与内置引擎提供环境感知与产品能力：绝不静默修改用户代码仓库或用户主目录中的全局配置文件，也不将 MCP 作为 Ramulus 自有能力的交付前置依赖。

## 核心设计原则

1. **内置 `ramulus-env` 零污染隔离，与用户 Library 资产的所见即所得（WYSIWYG）原生管家并行。** Ramulus 内置系统技能（`ramulus-env`）、子代理暂存与 CLI shim 始终隔离在 Host 私有会话目录（`<dataDir>/library/agents/<agentId>/...`），通过子进程参数与环境变量注入，绝不污染用户仓库或全局主目录。面向用户自有 **Library 资产**（技能、MCP、指令、Hooks、子 Agent 与插件包），**宿主机原生配置同步**（默认开启 `nativeSync.enabled: true`、`projectSync: true`）提供零阻力的所见即所得本机原生管家体验：自动发现全部 21 个内置外部 Agent，提供写前滚动备份、所有权账本、冲突保护（含复制模式 `takeEdits` 反向拉回修改与 `~/.agents/skills` 共享去重）、可逆技能纳管（交由 Ramulus 管理 / 删除时放回原处）、完整目录技能存储（保留 `scripts/`、`code.js` 与二进制资源），以及自动跟随兄弟 Git Worktree 并仅写入 `<gitCommonDir>/info/exclude`（绝不改动 `.gitignore`）的工作区项目同步。所有原生同步、存量盘点、插件包、项目同步、技能文件读写与库设置接口均严格限定为本机操作员专属（`Ramulus-Agent` 恒返回 `403`）。
2. **原生 Skill 发现与备用索引** — 支持原生发现的执行器逐项展示启用的通用 Skill。模型按任务直接读取完整指南和引用，`ramulus-env` 提供备用索引。每项简短描述都会占用上下文。用户 Library 的同名 Skill 优先，可选的 `ramulus-skills` 路由独立运行。
3. **用引导区分启动场景，而非隐藏 Skill 或堆砌能力高墙。** 所有启动场景（`default`、`spec`、`orchestration`、`browser`、`computer`、`computer_live`、`companion`）共享同一套环境与技能发现底座，仅通过简洁的场景引导与关注指针区分工作重心。新增任何 Ramulus 产品能力都不需要再造能力隐藏门控、`ELEVATED_CAPS` 开关或让用户手动安装 Skill。
4. **最小硬红线拦截与 Host 唯一权威。** 加载 Skill 不授予任何权限。所有操作均经 `ramulus` CLI -> `@ramulus/client` -> Host HTTP/SSE API 执行，并受短生命周期内存 `Ramulus-Agent` 会话令牌约束，实时访问权限直接由 Agent 记录（`permissionMode`：`read-only` | `ask` | `auto` | `full`、`allowedPeerHostIds` 与可选 `scopeFence`：`spec`）派生，不再维护独立的 `agent_grants` 表或 `GrantPreset` 层。Host 拦截严格收口于真正的安全、隔离、治理与防失控红线，而默认交互式工作区会话（`ask` / `auto` / `full`）在日常 Ramulus 领域内保持全能力开放，避免引导词与运行时权限互相打架。
5. **自包含与易分发包模型。** Skill、Profile 与 Suite 均为完整自包含、带 `sha256` 内容摘要的纯文本能力包，支持离线校验、导出与导入。

## 自包含包体系

| 包类型 | 职责定位 | 目录结构 |
| --- | --- | --- |
| **Skill** | 单项可复用能力或工作流 | `SKILL.md`（Frontmatter + L1 指南）+ 可选 `references/*.md`（L2 深度参考） |
| **Profile** | 可复用、自包含的单一 Agent **角色**包（可单独使用，也可被 Suite 组合） | `PROFILE.md`（`access`、`archetype`、`category`、`whenToUse`、`starters`、`preferHeterogeneousFrom`、`requiredHostTags`、`nativeSubagentEligible`，可选 `executor`）+ 可选 `references/*.md` + 内嵌 `skills/` + 可选 `mcp.json`（仅环境变量引用） |
| **Suite** | 泛化的**协作范式 / 编排拓扑**自包含包 | `SUITE.md`（`category`、`whenToUse`、`starters`、`requiresProfiles`、`requiresSkills`）+ `orchestration.yaml`（拓扑、委派规则、`worktreePolicy` 与验收门控）+ 可选 Suite 局部 `profiles/` 覆写 + 共享 `skills/` + `references/` + 只读 `templates/` |

Suite 内嵌的只读 `templates/`（如示例 `AGENTS.md`）仅供用户显式查看与手动复制，Ramulus 绝不自动写入或覆盖用户仓库文件。

## 引导优先的环境注入与 `ramulus-env` 架构

### 零 I/O 实时环境快照（`RamulusEnvContext`）与 7 种 `GuidanceScenario`

在解析每个 Agent 的采纳快照前，`collectWorkspaceEnvContext`（`apps/host/src/application/agents/env-context.ts`）直接基于内存状态构建纯 `O(1)`、零磁盘/零 Git 子进程/零网络 I/O 的 `RamulusEnvContext`：`hostName`、`projectName`、`projectWorkspaceCount`、`workspaceName`、`isGit`、`gitBranch`、`isWorktree`、`worktreeDepth`、`originWorkspaceName`、`baseRef`、`siblingWorktreeCount`、`activeSpecChangeCount`、`planCount`、`peerHostCount`、`activeTerminalCount`、`activeBrowserCount`、`activeComputerCount`、`browserReady`、`computerReady`、`computerLiveReady`、`boundBrowserSession` 与 `boundComputerSession`（含 `mode: "background" | "live"`）。

所有启动入口共享同一环境与技能发现底座，仅通过 `GuidanceScenario`（`@ramulus/core`）与 `buildL0Bootstrap`（`@ramulus/profile`）定制简洁的场景引导：

| `GuidanceScenario` | 启动场景 | 场景引导重心 |
| --- | --- | --- |
| **`default`** | 标准交互式工作台会话（未指定 Suite/Profile 的 `agent.create`） | 代码和单工作树 Git 操作优先使用原生工具。在可写的 Git 工作区中，`worktree create` 隔离并行修改，`worktree transfer` 迁移会话。只读会话仅提示查看和比较。 |
| **`spec`** | Spec 问答与行内批注修订会话（`spec.change.ask` / `spec.reviseWithAgent`） | 直接读取 `ramulus-spec`，遵守规划边界（`allowCodeWrite=false`）。 |
| **`orchestration`** | Suite/Profile 会话、递归子任务派发（`launchLocalAssignment`）及 `spec.task.dispatch` | 用 `ramulus-orchestration` 协调任务，借助 `ramulus-worktree` 隔离并行写入，通过 `ramulus agent report` 报告结果。 |
| **`browser`** | Browser Co-Pilot 侧抽屉会话（`BrowserCoPilotDrawer.tsx`） | 网页表单和页面内弹窗留在用户指定的浏览器中，复用匹配的会话，使用 `snapshot`、`batch`、`console` 和 `network`。 |
| **`computer`** | Computer Co-Pilot 侧抽屉会话（`ComputerCoPilotDrawer.tsx`） | 网页遵循下方顺序。原生应用、用户浏览器窗口和系统对话框交给后台 `ramulus-computer`，处理后回原标签页核实结果。 |
| **`computer_live`** | 显式开启的实时语音/屏幕共在会话（`mode: "live"`） | 只有用户明确要求 Go Live 才启动。继续已有共享前先确认会话绑定到本任务且仍在运行。`guide` 仅做标注，`act` 按授权操作。遇到用户接管立即让出控制权。 |
| **`companion`** | Companion 轮次（`main`、`worker`、`delegate`） | 严格遵循当前角色对应的 `ramulus-companion-<role>` Skill，在会话启动/恢复时直接注入私有 `MEMORY.md`，并遵守激活中的 Companion 角色、单伙伴严格私有记忆与授权边界 |

用户指定的浏览器、配置文件、窗口或标签页优先。“用 Chrome”指用户实际的 Chrome 窗口。需要已有登录态或未保存表单时保持原上下文。未指定时先用内置浏览器（新会话显式指定 `--backend desktop_bridge`），再尝试用户已有的浏览器配置，最后才在允许独立会话时使用 `--backend headless_cdp`。`auto` 可能直接转到无头浏览器，`--profile` 选择的是 Ramulus 配置。目标不可用时说明原因，禁止悄悄换用其他目标。登录和验证码在原会话中交给用户。

### 四层渐进披露（L0–L3）与双路由器隔离

- **L0（默认上限 350 个估算 token，Companion 主会话上限 700 个）：** 由 `buildL0Bootstrap()` 生成的紧凑 `## Ramulus Environment` 胶囊，包含实时 `RamulusEnvContext` 事实行、场景引导行、只读角色提示（当 `permissionMode === "read-only"` 时）、当前 Profile/Suite 编队摘要（`resolvedRosterSummary`：`Team (<suite>): role[archetype]=executor, ...`）与 `--profile <role>` 委派约束（省略 `--executor`/`--model`/`--effort` 以交由 Host 能力路由与用户默认偏好裁决）、自定义非内置技能名，以及 `"$RAMULUS_CLI_BIN"` 与退出码 `6` 回执对账提示。Companion 主会话用额外空间说明聊天回复、进度、提问和后台静默。大型角色阵容也会按确定的顺序裁剪到对应预算内。
- **L1 — 原生 Skill 发现与备用索引**
  - `stageSystemSkillRouter` 将完整指南保存在 `<skillsRoot>/ramulus-env/.skills/<name>/`。`stageLibrary` 在原生根目录下为每个通用指南创建链接，不支持链接时复制文件。各 Agent 可复用按内容摘要索引的缓存。索引描述最多 1024 个 UTF-8 字节。没有生效的内置 Skill 时移除索引。不生成系统斜杠命令占位文件。 `BuiltinSkillsPolicy` 决定全局及会话启用范围，专用入口保留必需的领域 Skill，Live 还需 `ComputerSettings.live.enabled`。Companion 仅挂载当前角色的私有指南。仅当 `ramulus-genui` 生效时，才为图表、流程、多方案比较和界面证据提示使用一次可视化。简单回复保持简短。
  - `LibrarySettings.skillRouter` 单独控制用户 Library、Profile 和 Suite 的 `ramulus-skills` 路由与可选的 `disable-model-invocation: true` 命令占位文件。
  - Codex、Claude Code、Gemini、OpenCode、Kilo、Copilot、Qoder 和 CodeBuddy 使用进程私有的 Skill 根目录。Pi 的 `--skill` 指向文件，Oh My Pi 的 `--skill=` 指向目录。仅支持提示词的 ACP 在首次提示和压缩后收到精简名录和 `.skills/<name>/SKILL.md` 入口。保留的 `@ramulus/engine` 通过 `load_skill` 按需读取。
- **L2（`references/*.md`）：** 随 `SKILL.md` 物化至 `.skills/<name>/references/`，仅在需要详细协议、Schema 或检查清单时按需读取。
- **L3（CLI 自省与主题文档）：** `ramulus help <topic>`、`ramulus commands --json`、`ramulus schema <command> --json` 与 `ramulus context --json`。

### 开发者规范：新增 Ramulus 能力的标准两步契约

向 Agent 开放任何新的 Ramulus 产品能力或特色工作流时，严格遵循同一两步契约：

1. 在 `builtins/skills/<feature>/SKILL.md` 编写自包含指南。用简短的 `description` 描述触发意图，列出准确的 CLI 或 API 契约，按需添加 `references/*.md` 并通过 `@ramulus/profile` 校验。
2. **仅当该能力拥有独立 UI 启动入口时**，在 `packages/profile/src/resolver.ts` 补充 2–3 行场景引导（并在对应 Host 启动点传入 `guidanceScenario` 与 `envContext`）。

**严禁**为了控制 Agent 对内置特性的感知而引入能力隐藏门控、`ELEVATED_CAPS` 开关、伪造权限绕路或要求用户手动安装内置 Skill。

### 内置能力包（`builtins/`）

所有随产品发布的内置能力包统一收口在仓库根目录 [`builtins/`](../../../builtins/README.zh-CN.md)（由 `@ramulus/profile` 统一加载，并由桌面端打包脚本同步至 `Contents/Resources/builtins/`）：

- **18 个内置系统 Skill**（`builtins/skills/`）：
  - **15 个通用内置 Skill**（`BUILTIN_GENERAL_SKILL_SLUGS`，按 `BuiltinSkillsPolicy` 物化进 `ramulus-env`）：`ramulus-browser`、`ramulus-computer`、`ramulus-computer-live`（显式开启的实时共在模式；运行时由 `ComputerSettings.live.enabled` 门控）、`ramulus-core`、`ramulus-genui`、`ramulus-help`、`ramulus-history`、`ramulus-library`、`ramulus-settings`、`ramulus-orchestration`、`ramulus-plans`、`ramulus-spec`、`ramulus-video-studio`、`ramulus-workspace-ops` 与 `ramulus-worktree`。
  - **3 个角色互斥的 Companion Skill**（仅在匹配的 Companion 轮次挂载）：`ramulus-companion-main`、`ramulus-companion-worker` 与 `ramulus-companion-delegate`。
- **5 个独立内置 Profile**（`builtins/profiles/`，与全部 5 种 `RoleArchetype` 一一对应，覆盖日常知识工作与软件工程场景，均附带 `whenToUse` 与开场 `starters`）：`coordinator`、`researcher`、`builder`、`reviewer` 与 `writer`。
- **7 套泛化协作范式 Suite**（`builtins/suites/`，按 4 个 `SuiteCategory` 分组，每套以引用优先方式从 5 个独立 Profile 组合 3–4 个角色、通过 `requiresSkills` 声明所需内置 Skill，零套件私有角色副本，零硬编码 `executor`/`model`/`effort`）：
  - **`delivery`（交付与执行）**：`goal-driven`（目标驱动，`hub-spoke`）、`spec-driven`（规格驱动，`pipeline-dag`，`requiresSkills: [ramulus-spec]`）、`parallel-fanout`（并行分治，`worktree-fanout`）、`pipeline`（阶段流水，`pipeline-dag`）
  - **`knowledge`（研究与审议）**：`council`（多角审议，`council`）
  - **`quality`（打磨与择优）**：`bakeoff`（方案赛马，`worktree-fanout`）
  - **`multi-host`（多机协同）**：`cross-host`（跨端协同，`cross-host-hybrid`）
- **9 篇 L3 离线 Help 专题**（`builtins/topics/`）与 **1 套原生内嵌 MCP Skill 包**（`builtins/native/ramulus-computer-mcp/`，由 `ramulus-computer-core` 通过 Rust `include_str!` 编译期嵌入）。

## 统一 Agent 鉴权、权限模式与最小硬红线拦截

`AgentAccessService`（`apps/host/src/application/agents/access.ts`）统一裁决全部 Agent 发起的 HTTP/CLI 请求：

- **传输凭证：** `Authorization: Ramulus-Agent <token>`（32 字节随机 base64url 令牌，内存仅存 SHA-256 哈希，绝不落盘 SQLite）。
- **生命周期强绑定：** `AgentRuntime` 在回合启动时通过 `onTurnStarted` 滑动续期，并在所有会话退出路径（`closeIdle`、`touchIdle`、进程退出、替换会话、`closeAll`）触发 `onSessionClosed` 立即吊销令牌。
- **统一权限模式（`read-only | ask | auto | full`）、`agentProjectScope` 与实时派生访问态：** 不再维护独立的 `agent_grants` SQLite 表、`GrantPreset` 或细粒度能力矩阵，`AgentAccessService` 直接从实时 `Agent` 记录（`permissionMode`、`allowedPeerHostIds`、`scopeFence`、`workspaceId`、`parentId`/`spawnedByAgentId`）以及 Host 级 `PermissionPrefs.agentProjectScope`（默认与 `smooth`/`unrestricted` 为 `"all_projects"`，`safe` 为 `"current_project"`）实时派生 `AgentPrincipal`。通过 `agent.configure` 切换 `permissionMode` 或通过 Host 权限设置切换 `agentProjectScope` 时，Host 全链路拦截、SSE 推送以及 `BrowserCoordinator`/`ComputerCoordinator` 共享的可见性判定均即时生效。可写且无域围栏的 Agent（以及具备对应项目或默认写入授权的 Companion Main 回合）可在允许的非个人 Project 上执行非破坏性 `project.create`/`rename`/`setGroupKey`/`setAvatar` 与 `workspace.*` 操作，`project.delete` 与修改个人 Project 仍仅限人类操作。
- **最小硬红线拦截：** Host 鉴权精准收口到两类不可妥协的红线：
  1. **人类专属审批与控制面（`Ramulus-Agent` 恒返回 `403` / 退出码 `3`）：** 原生权限与提问应答（`agent.answer`）、`schedule.setExecution`、Library Hook 生命周期（Hook 的增改/挂载/批量挂载与试运行）、`library.settings.update`、宿主机原生同步 / 原生存量盘点 / 全局原生 Agent 文件、MCP 包安装删除、`project.delete`、Computer 高危控制（`computer.handoff.resume`、`computer.emergencyStop`、`computer.settings.update`、剪贴板/重连）、知识库治理（`knowledge.source.{mount,update,unmount,promote}`、`promote-preview`、`knowledge.history.rollback`、`spec.change.archive`、`spec.change.updateStatus` 置为 `approved`/`archived`、对未批准 Spec 执行 `spec.task.dispatch`），以及 Host 运维管理面（SecretVault、认证与档案、软件管理、设备/邀请/连接/Peer Host、`doctor`、CLI PATH 安装、数据导入导出、草稿、用户偏好、通知、语音、用量/配额、工作区外 `hostfs`、以及未导入原生历史预览/同步/重建索引）。
  2. **显式隔离、作用域与防失控围栏：** Pinned Agent Mode（`RAMULUS_AGENT_TOKEN` 强锁至 `RAMULUS_HOST_URL`）、回环 / `0o600` UDS 传输、会话绑定的令牌吊销、工作区与同仓库家族可见性（`allowedWorkspaceIds`、`allowedRepoCommonDirs`、`agentVisible`，贯通编排、文件与 `ComputerCoordinator`）、统一 `read-only` 强拦截（Host 端拦截全部写接口/命令、终端、Worktree 与子代理派发，执行器端映射为原生只读或最严格档位）、挂载内部领域时的围栏（`scopeFence`：`spec`，以及 `ComputerSettings.safety` 敏感 App 黑名单/密码框保护/速率限制）、零信任跨机白名单（`allowedPeerHostIds`）、Companion 不可信源/角色互斥/跨 Companion 隔离（`CompanionTokenPrincipal`），以及子 Agent 权限继承。Host 按 `PERMISSION_MODE_RANK` 禁止提权，对跨机白名单取交集，并阻止已停止的父 Agent 继续委派。委派层级、直属子 Agent 数和树内总数均无固定上限。
- **子进程隔离 CLI Shim 与可选操作员 PATH 安装：** Host 在 `<dataDir>/bin/ramulus` 生成 shim，仅前置到被拉起 Agent 子进程的 `PATH` 中，同时注入 `RAMULUS_CLI_BIN`、`RAMULUS_HOST_URL`、`RAMULUS_AGENT_TOKEN`、`RAMULUS_AGENT_ID` 与 `RAMULUS_SKILLS_DIR`。若操作员希望在任意终端或外部 Agent 中直接运行 `ramulus` / `ramulus-computer`，可在「设置 › 系统与环境」或通过 `ramulus host cli install`（仅操作员可用）一键安装至 `~/.local/bin`（Windows 为 `%LOCALAPPDATA%\Ramulus\bin`），提供冲突与 PATH 遮蔽检测、不改写 shell 启动文件且支持干净卸载。

## 统一声明式 CLI、四层 Help 与 Pinned Agent Mode

`@ramulus/cli` 的全部请求统一经 `@ramulus/client` 发送（零裸 `fetch()`）：

- **声明式 `CommandRegistry`：** 统一驱动命令执行、`H0` 根帮助、`H1` 命令族帮助、`H2` 子命令详情（含所需能力与示例）、`H3` 专题指南（`ramulus help <topic>`）、拼写纠错建议、`ramulus commands --json`、`ramulus schema <cmd> --json` 及 `zsh`/`bash`/`fish` 补全脚本。
- **统一 JSON 信封与标准退出码（`apps/cli/src/framework/envelope.ts`）：** `--json` 输出 `{ ok, schemaVersion, command, hostId, dataEpoch, data, receipt?, error? }`。标准退出码语义固定：
  - `0`：成功
  - `1`：一般运行时或内部错误
  - `2`：参数、用法或 Schema 校验错误
  - `3`：鉴权失败、越权拒绝或 Pinned Agent Mode 拦截（绝不切换凭证重试）
  - `4`：Host/网络错误或资源不存在（`404`）
  - `5`：状态冲突、限流、配额或围栏拒绝（`409`/`429`、`busy`、`workspace_busy`、`command_conflict`、`fenced`/`quota`）
  - `6`：结果未知（`outcome_unknown` — 重试前必须先执行 `ramulus receipt get <commandId> --json` 对账）
  - *（注：`apps/cli/src/commands/computer.ts` 中的 `ramulus computer` 子命令严格遵循同一标准退出码：越权/敏感/`computer_live_disabled` 返回 `3`，含 `stale_frame_nack`、`stale_epoch`、`physical_preempt` 与有界等待超时在内的冲突返回 `5`，未知结果返回 `6`。）*
- **Pinned Agent Mode（防越狱锁定）：** 检测到 `RAMULUS_AGENT_TOKEN` 时强制锁定至 `RAMULUS_HOST_URL`，拒绝 `--host`、`--hosts`、`--all-hosts` 及操作员专属命令并返回退出码 `3`，绝不读取本机操作员令牌或 `hosts.sqlite`。
- **33 个命令族全覆盖**（另加 `apps/cli/src/main.ts` 中仅操作员可用的 `vault` CLI 扩展）：覆盖 `version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion`、`skills`、`profile`、`suite`、`project`、`workspace`、`worktree`、`git`、`agent`、`assignment`、`graph`、`computer`、`browser`、`genui`、`plan`、`run`、`terminal`、`library`、`executors`、`extensions`、`host`（含 `capacity`、`recommend`、`peer`）、`usage`、`companion`、`spec` 及 `history`。

## Git Worktree 引擎与目的地栅栏

`apps/host/src/workspace/worktree.ts` 与 `application/worktree.ts` 提供安全的 Git 工作树引擎：

- **零子进程拓扑识别：** 直接解析 `.git` 元数据生成确定性 16 位十六进制 `repoKey` 与 `gitCommonDir`。
- **隔离 `GIT_*` 环境变量：** 所有 Git 子进程剥离继承的 `GIT_*` 变量，防止父仓库环境污染目标工作树。
- **无副作用冲突预检：** `worktree check-conflicts` 通过 `git merge-tree --write-tree` 探测合并冲突，完全不改动工作区和暂存区。
- **两阶段操作与目的地栅栏：** 变更操作（`create`、`merge`、`sync`、`remove`、`workspace_create`）持久化 `worktree_operations` 记录；若出现 `unknown` 未确认状态则锁定目标路径，直至执行 `worktree.reconcile` 核对磁盘真实状态。

## 能力驱动的多 Agent 编排与能力路由（Capability Routing）

Ramulus 通过三层可组合包模型与 Host 权威的**能力路由**层（`Skill` → `Profile` → `Suite` → `Capability Routing`）打通多 Agent 协作与模型调度，并始终贯彻**用户偏好优先（User-Preference-First）**原则。

### 5 种角色原型（`RoleArchetype`）与用户偏好优先不变量

1. **5 种角色原型（`packages/core/src/skills-meta.ts`）：** 每个角色 Profile 可声明 `archetype`：`planner`（规划拆解与统筹）、`scout`（只读代码/数据/历史调研、方案权衡与规划边界 Spec 修订）、`builder`（工作区/隔离 Worktree 实现、排障、界面验收与对等 Host 构建）、`critic`（独立验证、安全风险审计、回归检查与事实核查）、`chronicler`（写作、编辑与工程文档撰写）。
2. **内置包零隐藏覆写：** 所有内置 Suite 与内置 Profile 严禁硬编码 `executor`、`model` 或 `effort`；`CapabilitySlotBinding` 默认保持 `model: null, effort: null, fallback: "inherit"`（「跟随 Agent 默认」）。
3. **单 Agent 完整保留：** 当仅存在 `<= 1` 个就绪执行器时，全部 7 套范式 Suite 依然可用，且原样保留用户在草稿栏选定的 `executor`、`model`、`effort`、`fast` 与 `authBindingOverride`。
4. **只读智能推荐：** `POST /api/library/routing/recommend` 依据 `host.executors.list()` 的就绪状态，仅为各个 `RoleArchetype` 槽位推荐 `executor`（在 `>= 2` 个就绪执行器时强制保证 `critic !== builder`，并保持 `model: null, effort: null`），且默认保留已绑定且就绪的手工槽位（除非传入 `{ overwriteExisting: true }`）。真正落盘仍须由操作员发起幂等的 `library.settings.update` 命令（`Ramulus-Agent` 令牌调用一律返回 `403 human_only`）。

### 确定性 6 级执行解析引擎

`resolveExecutionWithRouting`（`apps/host/src/application/agents/execution-defaults.ts`）对每次 Agent 创建、子任务委派、DAG 节点及实时 Suite 预览执行同一套确定性解析顺序：

1. **`explicit`：** 调用方显式传入的 `requestedExecutor`。
2. **`suite-override`：** `LibrarySettings.capabilityRouting.suiteOverrides[suiteName][profile.name]`（即使 `override.executor == null`，也会提取模型/推理强度覆写）。
3. **`profile`：** 自定义 Profile 显式绑定的 `profile.executor`。
4. **`capability-slot`：** `LibrarySettings.capabilityRouting.slots[profile.archetype]`。
5. **`heterogeneous-review`：** 当 `preferHeterogeneousReview !== false` 时，避开 `upstreamExecutorsByProfile` 中与 `profile.preferHeterogeneousFrom`（或 `archetype === "critic"` 时上游 `builder` 角色）重合的执行器，按 `EXECUTOR_DISPLAY_ORDER` 选用首个就绪的外部执行器。
6. **`inherited`：** 回退继承 `parent.executor ?? fallbackExecutor`。

- **就绪态降级：** 采纳第 2–4 级前，`checkExecutorUsable` 会核验 `status === "ready" || status === "partial"`（本机查 `executors.info`，跨机查 `peerCapacity`）。若目标不可用（`needs-login`、`not-installed` 等），引擎记录 `degradedReason`：当 `fallback === "any-ready"` 时选用首个就绪执行器（`routingSource = "degraded-fallback"`，并清除不兼容的槽位 `model`/`effort`）；当 `fallback === "inherit"` 时继续向后降级。
- **跨执行器 `ComposerMemory` 偏好回退：** 发生跨执行器切换（`!sameExecutor`）且高层未显式指定 `model`/`effort` 时，引擎按 `userPreferences.data.composer`（`byWorkspace?.[workspaceId]?.byExecutor?.[rawExec]` → `executorDefaults?.[rawExec]` → `byExecutor?.[rawExec]`，并经 `readiness.models` 校验）读取目标 CLI 记忆偏好；若无记忆则传 `model: null, effort: null`，避免把父节点模型/推理强度泄漏到不兼容的 CLI。
- **DAG 拓扑序解析与只读角色默认：** `OrchestrationService.applyDag`（`apps/host/src/application/agents/orchestration.ts`）在解析执行前先按 `dependsOnKeys` 做拓扑排序，使下游节点能感知上游多实例角色（如 `bakeoff` 中的多个并行 `builder`）的已解析执行器。使用 `access === "read-only"` 的 Profile 拉起且未显式指定权限模式时，`dispatch.ts` 与 `orchestration.ts` 自动以 `permissionMode: "read-only"` 创建 Agent。
- **可移植多源分发体系：** Profile 与 Suite 接入与 Skill 一致的 GitHub（`owner/repo`）、Git URL 及本地目录探测与安装能力（`POST /api/library/packages/probe`、`POST /api/library/packages/install`、`ramulus profile|suite install <source>`），安装 Suite 时自动连带安装同源仓库中被引用的兄弟 Profile/Skill，并支持引用导出与自包含打包导出（`ramulus suite export <name> --out <dir> --bundle` / `POST /api/library/packages/export`）。
- **预览与 CLI 契约：**
  - `GET /api/suites/:name/preview?workspaceId=...&parentExecutor=...`（`resolveSuitePreview`）以 `allowUnresolved: true` 渐进解析全编队（即使零就绪执行器也返回 HTTP `200` 与 `ready: false`），对应 `HostClient.previewSuite` 与 `ramulus suite preview <name> [--workspace <wsId>] [--parent-executor <exec>] [--json]`。
  - `POST /api/library/routing/recommend` 对应 `HostClient.recommendCapabilityRouting` 与 `ramulus library routing recommend [--apply] [--overwrite] [--json]`。
  - `ramulus library routing get [--json]` 与 `ramulus library routing set [--slot <archetype> | --suite <slug> --role <slug>] [--executor <id|none>] [--model <id|none>] [--effort <level|none>] [--fallback <inherit|any-ready>] [--enabled <true|false>] [--heterogeneous <true|false>] [--json]` 读取与更新 `LibrarySettings.capabilityRouting`（仅操作员可用，Pinned Agent Mode 下返回退出码 `3`）。

## 多级递归编排与图谱查询

`OrchestrationService`（`apps/host/src/application/agents/orchestration.ts`）驱动多级递归协同：

- **DAG 批量编排（`assignment.apply`）：** 使用 `detectDagCycles` 校验无环，强制执行 Suite `orchestration.yaml` 委派边与 `worktreePolicy`，并持久化 `assignments`。
- **引用优先的 `ContextBundle`：** 仅传递 `objective`、`decisions`、`constraints`、`acceptanceCriteria` 与结构化 `refs`（`file`、`commit`、`diff`、`report`、`agent`、`artifact`），避免递归深度增长导致提示词指数膨胀。
- **自动推进与结构化汇报：** `agent.report` 落库结构化发现与产物，并在满足前置依赖和门控条件时自动把上游报告引用注入下游任务（支持 `requireExplicitReport` 与 `pending_gate` 人工门控）。
- **基于 SSE 的零轮询等待：** `ramulus agent wait` 直接监听 Host SSE 事件流。
- **图谱与上下文查询：** `graph tree`、`graph dag`（含 `computeCriticalPath` 关键路径、阻塞节点与 Suite 验收门控）、`graph lineage`、`graph impact`、`agent context` 与 `agent search`。

## 多 Host 多对多聚合与零信任跨机调度

- **客户端复合聚合（`HostDirectory`）：** `buildCompositeProjects()` 按 `groupKey` 将多台 Host 上的逻辑项目归并展示，同时保留每个工作区的完整来源身份（`hostId + dataEpoch + id`）。
- **零信任 Peer Host 联邦（`PeerHostManager`）：** 复用 `@ramulus/client` 与 `@ramulus/relay-transport`，仅通过操作员显式邀请授信配对（`LAN` / `Tailscale` / `Relay`），绝不产生传递信任。
- **容量探测与调度推荐：** `GET /api/capacity` 实时汇报槽位水位、执行器就绪态与平台标签；`POST /api/scheduling/recommend` 在本机与授权 Peer 间计算推荐落点。

## Workbench 前端渲染

`@ramulus/workbench-ui` 在桌面（`1440×900`）、平板（`820×1180`）与手机（`390×844`）三端及 6 套明暗主题下提供原生一致体验：

- **对话流 4 种一等同心圆角卡片**（`OrchestrationCards.tsx`）：`delegation`（多任务自动合并为并行委派组卡，展示角色原型徽章、异构交叉复核药丸 `heterogeneousWith` 与 `is-warn` `degradedReason` 降级提示）、`agent_report`（严重度分级发现与可点击产物药丸）、`cross_question`（支持内联快捷回复）与 `worktree_op`（含 `unknown` 目的地栅栏对账恢复视图）。
- **独立 `graph:<coordinationId>` 编排图谱页（`GraphView.tsx` & `GraphInspector.tsx`）：** 桌面与平板呈现分层 SVG 贝塞尔拓扑画布、关键路径、阻塞项、验收门控、节点原型色点与工具栏原型筛选药丸；手机端自动降级为拇指友好的层级任务列表；`GraphInspector` 展示 `archetype`、`routingSource`、`routingReason`、`heterogeneousWith` 与 `degradedReason`。
- **侧栏与右侧 Inspector：** Worktree 家族视觉分组、跨树主管/子任务跳转徽标、`rctx` 顶部交互式 Worktree 切换器、`.dlg.wiz` 引导式新建 Worktree 向导，以及按需加载的「已采纳能力快照」（展示 `guidanceScenario` 标签、`L0 ~N tokens`、分区展示用户 Library 技能与紧凑的 `ramulus-env` 内置能力目录）。运行配置卡片显示权限模式、作用域围栏和跨主机派发授权。
- **Option A Library 信息架构（`destinations/library.tsx` 与 `destinations/library/shared.tsx`）：** 按 3 个语义分组组织全部 8 个分区（默认进入 `suites`），支持两级作用域（全局默认 + 工作区覆写）、按资源 / 按 Agent 双视图、单行暂停恢复与可选宿主机原生同步（引导向导 / 原生存量盘点 / 写前备份恢复 / 冲突解决，支持显式勾选 `includeBuiltinSkills`、内联 CLI PATH 安装与旧版残留提示）：
  1. **编排（`orchestration`）：** `Suites`（`SuiteGallery` 含可折叠的 3 步 `Skill`+`Profile`→`Suite` 概念引导卡、按 `delivery`/`quality`/`knowledge`/`multi-host` 分类计数的筛选胶囊、`.suite-flow-strip` 编队流览、无顶部阻塞空态；`SuiteDetailSheet` 固定抽屉 / 移动端 `BottomSheet` 含可交互 `SuiteMiniTopology` SVG、实时 `SuitePreview` 内联单 Suite 覆写控件、复用 Profile 与共享 Skill 跳转、验收门控、可复制 `templates/*.md` 以及引用/自包含打包导出；`.dlg.wiz` 引导式 `SuiteWizard` 支持直接引用独立 Profile；支持 GitHub/Git/本地多源安装的 `PackageInstallModal`）、`Role Routing`（`CapabilityRoutingPage` 含全局开关、「基于已安装 Agent 推荐」、「重置为继承」、异构交叉复核开关与 6 张同心圆角原型槽位卡），以及 `Profiles`（13 个通用独立内置 + 自定义 Profiles、原型筛选胶囊、一键发起对话与开场 `starters`、「关联 Suite」跳转胶囊、包导入导出、引导式 `ProfileWizard`）。
  2. **能力（`capabilities`）：** `Skills`（内置 `ramulus-env` 目录含全局总开关与逐项开关 + 可选用户 `ramulus-skills` 路由器与斜杠桩、「关联 Profile / Suite」反向索引胶囊、市场与 GitHub/Git/本地安装、本地编辑保护更新检测、多文件编辑器）、`MCP servers`（MCP Router 聚合路由含按需检索与隔离沙箱 `run_code` Code Mode、实时体检与工具开关、OAuth 2.1/PKCE、市场发现与 `.mcp.json` 编辑器），以及 `Hooks`（全 6 种事件 + 试运行面板）。
  3. **上下文（`context`）：** `Instructions`（命名指令集、`linkedFile`、按 Agent 补充条款、生效预览）与 `Agent files`（8 种主流文件发现与人工确认写入托管区块）。
- **NewAgent、对话 Composer、Onboarding 与 Settings：** 简洁 `DraftOrchBar` + `DraftBuiltinSkillsChip`（`BuiltinSkillsPicker.tsx`，点开 Tier-4 Popover / 移动端 `BottomSheet` 提供总开关、15 项分组内置能力开关、恢复全局默认、一键「设为全局默认」持久化到 Host `LibrarySettings.builtinSkills` 以及跳转资源库管理，已有对话通过「＋ → 内置能力 Skill」打开同一面板并经由 `agent.configure` 应用更改，默认套件只显示星光图标，选择套件或角色后显示名称）+ 两标签 `SessionOrchStudio`（`协作 Suite` | `角色 Profile`，支持内联实时 `SuitePreview` 编队、策略胶囊、可点击 `starters` 与只读 Profile 自动同步至 `PermChip`，移动端自动升级为 `BottomSheet`）+ `FormationStrip`（`36px` `[原型图标 · 角色 · ExecLogo]` 编队条带，支持「调整编队」与「固定到工作区」）+ 非只读草稿在存在授权 Peer Host 时直接开放 `dispatchPeers`；`Onboarding` 完成页在 `readyExecutorsCount >= 2` 时展示同心圆角推荐路由卡（支持「采纳推荐路由」与「浏览协作范式套件」，`<= 1` 时完全隐藏）；「设置 › 权限」提供 2×2 四档统一权限卡（`只读模式` / `始终询问` / `自动判断` / `完全访问`）与按场景/执行器覆写；`Settings › Agents` 底部提供直达「Library › 角色路由」卡片；Plans 顶部展示多 Host 槽位容量条；Settings › 系统与环境内置「命令行工具与内置能力」管理卡片；`⌘K` 命令面板提供快捷直达入口；Settings › Host 提供跨机 Peer Hosts 配对、测通与启停管理。
