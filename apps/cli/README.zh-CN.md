# @ramulus/cli

[English](README.md)

## 管理设置、资源库和会话

用 `ramulus settings list --search 壁纸` 查找设置，用 `ramulus settings targets --json` 列出在线窗口，再以 `ramulus settings describe appearance.backdrop --target <id>` 查询可选背景。窗口断线后原 ID 失效。工作台 Agent 的 `current` 指发起本轮对话的窗口。直接由 CLI 创建的对话没有隐式窗口。请使用均支持 `settings-v1` 的 Host 和工作台。

```sh
ramulus settings get appearance.mode appearance.backdrop browser.defaultZoom --target <id> --json
ramulus settings set appearance.mode=dark appearance.backdrop=botanical appearance.glass.dark=65 --target <id> --dry-run --json
ramulus settings set appearance.mode=dark appearance.backdrop=botanical appearance.glass.dark=65 --target <id> --if-version <version> --json
ramulus settings undo <commandId> --target <id>
ramulus settings reset appearance.glass.dark --target <id>
ramulus settings wallpaper set --file ./forest.jpg --target <id>
ramulus settings manage --input '{"kind":"shortcuts"}' --target <id>
ramulus schema settings manage --json
```

`settings get` 对每个涉及的存储位置只查一次，按输入顺序返回各键。只查一组时仍返回 `data.version`。混合查询在 `data.groups` 下按普通偏好 `preferences`、浏览器 `browser`、桌面 `desktop` 分别列出版本和同步信息。各组可能独立变化，任一组失败则整次读取失败。写入时须分组预览和提交。

提交前预览普通偏好，逐项核对作用范围、保存值 `stored` 和生效值 `effective`。可同步字段遵循用户的同步策略。启用共享时操作者须显式传入 `--allow-sync`，Agent 则等待用户在原窗口确认。将背景切到 `none` 会保留图片。操作者可通过 `wallpaper clear` 删除。普通偏好撤销限同一连接、同一身份最近一次可逆修改，有效期五分钟。重置预览会显示产品默认值。

用 `settings manage` 和对应的 JSON 输入选择预设、管理个人主题、调整导航顺序、修改快捷键、打开指定设置项或复核偏好导入。标记为 `workbench` 的操作需要用户在界面继续完成。用 `settings backup export --secret-stdin --out <file>` 导出加密 Host 备份。口令只从标准输入提供，禁止写入命令行。

```sh
ramulus library show <entryId> --json
ramulus library update <entryId> --input ./patch.json --if-revision <revision> --dry-run
ramulus library revisions <entryId>
ramulus library restore <entryId> --revision <old> --if-revision <current> --dry-run
ramulus library effective --workspace <workspaceId> --executor codex --compare-agent <agentId>
ramulus agent config <agentId> --explain --json
ramulus agent configure <agentId> --fast off --dry-run
ramulus agent configure <agentId> --fast off --if-version <version>
ramulus agent resolve --workspace <workspaceId> --executor codex
ramulus agent workspace-defaults --workspace <workspaceId> --profile reviewer --dry-run
ramulus executors models codex
```

原窗口未返回读取或预览结果时，CLI 会报告 `workbench_unavailable`（退出码 4）。重新连接原窗口后再次核对当前值。若提交变更后丢失确认（退出码 6），重试前先用 `receipt get <commandId> --json` 查询原命令。联合计划需要逐步核对。

用 `agent defaults forget --scope executor --executor codex --dry-run` 预览跨工作区清除某个执行器的学习记录。此操作会保留显式固定的默认值。复核后用 `--if-version <revision>` 提交。

用 `agent resolve --surface` 检查一次启动。`workbench` 包含工作区默认值，`cli` 对应命令行显式创建。`delegate`、`graph`、`handoff` 和 `fork` 可用 `--from-agent` 传入可见的来源会话，分叉必须指定来源。根据入口传入 `--profile`、`--suite` 和 `--permission-mode`。`plans` 使用计划偏好，`plan-cli` 显示命令行的安全回退，`import` 从原生历史获取模型。仅操作者可查询 `companion` 和 `companion-worker` 的 Host 默认值，查询不会访问私人对话。涉及上游依赖时还要复核完整的图预览。

组合修改前先查 `ramulus schema settings plan --json`。在 `window` 指定窗口和偏好键值，在 `assignment` 指定工作区、执行器、条目 ID 和启停选择，或在 `session` 指定会话及推理强度或 Fast。

1. 运行 `ramulus settings plan --input request.json --json`。预览成功后，`data.steps` 中各步骤的状态都是 `not_started`。
2. 在 `data.plan.request` 核对目标，在 `data.impact` 核对受影响的条目。Agent 修改当前对话时可从 `RAMULUS_AGENT_ID` 读取 `session.agentId`。若返回同步信息，分别核对两种影响。`data.windowPreview.sync` 为 `local_only` 表示偏好仅保存在本地，`data.nativeSync` 为 `false` 表示 Library 原生同步已关闭。
3. 仅将 `data.plan` 原样保存为 `reviewed.json`，再运行 `ramulus settings apply-plan --input reviewed.json --json`。每组最多 200 条分配，分别保留回执。沿用同一份预览会先核对原回执，再处理剩余步骤。遇到拒绝或结果未知的回执时停止。

在“同步与数据 → CLI 与 Agent 设置访问”中，用户可以关闭本机访问，或选择一个已配对并拥有 `operate` 权限的 Host。远端需要另行授权，授权仅限当前窗口，保留原有同步 Host，每次写入都需要在窗口确认。远端可访问允许 Agent 读取的普通偏好和经确认的照片操作。浏览器、系统和管理操作仅限本机。在选定的 Host 上运行操作者 CLI。

| 连接组合 | 预期行为 |
| --- | --- |
| CLI、Host、工作台均支持 | `settings list --target <id> --json` 包含允许读取的当前值和对应版本。普通、浏览器和桌面设置分批变更。 |
| 旧 Host 或工作台缺少 `settings-v1` | 命令不可用或窗口不会出现。先升级缺少支持的组件。 |
| 重载、撤权或恢复 Host | 重新列出目标，检查授权并按新状态预览。不得将待处理操作转到另一窗口。 |
| Agent 不在发起请求的轮次 | 回到原工作台对话。后台任务无法选择其他窗口。 |

设备设置可能影响共享本地存储的其他窗口。窗口级设置保留其他窗口的当前值。自定义照片保存在接收设备上，Agent 只能引用本轮附件。操作者选择的文件在 Host 内存中暂存至多一分钟，只供一次传输。照片替换和删除不支持 CLI 撤销。

大批量操作可用 `resources` 替代 `assignment`。计划接收至多 2,000 个条目 ID，每 200 个一组，提交前显示涉及的名称、目标数量和修订。例如 `{"resources":{"action":"edit","entryIds":["lib-one","lib-two"],"change":{"kind":"group","value":"Design"}}}` 会修改分组。仅操作者可批量修改元数据。删除时指定 `action: "remove"` 并省略 `change`。删除会影响资源的所有目标。Hook 须另行复核。

用 `library list --search <text>` 查找可见条目。运行 `library references <entryId>` 查看声明的依赖、反向引用和分配目标。引用按可见目录中的资源类型和名称匹配。用 `library metadata <entryId> --input '{"group":"Design","note":null}' --if-revision <revision> --dry-run` 预览移动分组并清空备注。`offHere` 和 `localOnly` 仅操作者可改。

每次更新一项资源的指定字段。批量操作先查看 `schema library target-batch`，每个请求最多 200 个不同条目，分别保留回执。分配时可用 `--pin` 固定修订，或用 `--pin 0` 跟随最新。受限预览不返回原生文件内容。分别检查 `pinnedRevision`、`revision`、`head` 和 `adoptedRevision`。比较结果描述会话快照。缺少修订映射的旧会话报告 `unknown`。原生同步时间记录托管写入，实际运行时加载仍需单独验证。

会话配置保留未指定的字段。模型、推理强度、角色、Suite 和内置技能可用 `default` 清除对应覆盖。核对回执中的效果标记，部分改动将在下一轮生效。操作者可用 `agent defaults set --scope executor --executor codex --model <id> --dry-run` 预览默认值，再通过 `--if-version` 传入已核对的修订。账号绑定、凭据、账号池、软件变更和资源库全局策略均使用专用管理命令。退出码为 6 时先查看原回执，再判断是否重试。

### 复核客户端和 Host 操作

`settings list` 与 `settings describe` 通过 `operations` 列出关联动作。一个设置项可能同时包含 Agent 可用动作和仅限操作者的动作。调用 `settings manage` 前逐项确认权限。操作者指定 `--target <id>`，Agent 使用当前获授权的窗口。

`settings actions [kind] --json` 返回操作输入结构和操作者权限边界。通过 `settings controls --group keys --target <id>` 查看实际快捷键、覆盖、冲突和默认值。通过 `settings controls --group agent` 查询当前 Host 的执行器 ID。`open` 操作也可使用 `keys:<id>` 或 `agent:<id>` 定位条目。

| 目标 | 命令或 `settings manage --target <id> --input` 输入 |
| --- | --- |
| 软件更新 | 先用 `{"kind":"updates","action":"status"}` 查询。`check`、`download`、`install` 分别需要在本机确认。重启后核对实际安装版本。 |
| 桌面启动、快捷入口和更新频道 | `settings list --target <id> --group desktop`。在接收应用内核对注册状态。 |
| 主题库 | `{"kind":"theme-create","palette":"iris","name":"Winter"}`。用 `theme-export` 取得分享码，通过 `theme-replace` 替换主题并保留原 ID。 |
| 键盘与侧栏 | `{"kind":"terminal-keys"}` 列出允许的动作，`allow: null` 恢复默认值。`{"kind":"sidebar","collection":"projects"}` 读取项目顺序。工作区集合以项目 ID 为 `parent`，会话组使用 `w:<workspaceId>` 或 `a:<parentId>`。 |
| 登录 | `{"kind":"account-status"}` 读取目标窗口登录状态。`{"kind":"sign-in"}` 经确认后打开登录对话框。完成或取消后再次查询 `account-status`。 |
| 浏览器通知 | `{"kind":"push-enable"}` 请求本机授权并核对浏览器订阅。`{"kind":"push-test"}` 先确认接收设备列表，再报告派发数量。是否送达需在设备上另行核实。 |
| 访问 | 读取 `sessions`、`identities`、`subscriptions`、`email` 或 `shares`，使用当前窗口的临时引用请求 `revoke-session`、`unsubscribe` 或 `delete-share`。当前设备退出登录在应用内完成。 |
| 同步 | `{"kind":"sync"}` 检查偏好同步锚点。`cloud-sync` 复核分类与方向。Nightly 必须先成功拉取再开启上传。分别复核 `cloud-run` 和 `cloud-resolve`。启用分享需要传入 `--allow-sync` 并在窗口确认。 |
| 系统权限 | `{"kind":"permissions"}` 读取授权状态。`permission`、`install-web`、`open` 和 `link` 可能返回 `persistence: handoff`。完成系统交互后按 `followUp` 提示复核。 |

切换档案或账户后需要重新取得引用。队列编辑前运行 `agent queue list <id>`，默认省略消息正文。`agent config <id> --explain` 显示待定执行器切换和资源采用版本。Host 提供目录状态时，`executors models` 同时报告时效。操作者排查问题可用 `executors diagnose <id>`、`executors references <id> --kind profile|credential|pool`、`executors login-status <sessionId>` 或 `executors login-cancel <sessionId>`。

### 复核账号变更

用 `executors bindings resolve --workspace <workspaceId> --executor codex` 查看生效绑定及下一层继承来源，指定会话用 `agent identity`。对 `executors bindings set --input <file>`、`executors bindings remove <id>`、`executors pools update <id> --input <file>` 和 `executors pools remove <id>` 加上 `--dry-run`，复核受影响的工作区、会话、租约和回退绑定。提交相同请求时把 `--dry-run` 换成 `--if-version <version>`。发生冲突后重新预览。保留旧版直接提交命令。

原生浏览器或设备码登录可通过 `executors login-start <executor> --method <methodId> [--profile <id>] --json` 取得跟踪 ID。在私密终端使用 `executors login <executor> --resume <sessionId>` 继续原登录。不要分享链接和验证码。用同一 ID 调用 `login-status` 或 `login-cancel` 查看脱敏状态。如果发起时的响应丢失，用 `executors login-status --executor <id> [--profile <id>]` 找回待处理的会话 ID，无需重复发起登录。空结果仅表示未找到待处理会话。Host 重启后重新核对账号。

### 复核资源库原生写入

- 在目标 Host 上运行 `library global list` 和 `library global read <executor>`。替换文件前用 `library global write <executor> --file <path> --dry-run`，只更新托管块用 `library global block <executor> --dry-run`。复核后用 `--if-version <version>` 替换 `--dry-run`，其余输入保持一致。文件或托管内容更改后须重新复核。
- 项目文件用 `library files block <workspace> --executor codex --file AGENTS.md --dry-run` 预览，提交时传入复核版本。Host 检查原生文件策略。`library assets` 可定位命令、规则和缺失的导出变量引用。`schema library asset` 说明如何单项修改。
- 启用 Hook 前先用 `library show` 核对脚本，传入实际复核过的 `--if-revision`。旧脚本先恢复为新修订再审批。不得猜测审批版本。
- 显式来源操作使用 `library package probe`、`package export`、`package import`、`plugin probe`、`skill preview`、`native import-batch` 和 `project import`。MCP 使用 `library mcp market`、`project mcp-preview`、`mcp preinstall`、`mcp authorize` 和 `mcp cancel <entryId> --flow-id <flowId>`。连接器密钥只通过 `library connector key --input -` 传入。登录链接须保密。

### 核对身份、插件更新与数据恢复

以下命令由操作者执行。复核过的写入应带上 Host 返回的原始版本。

```sh
ramulus library consumers <entryId> --json
ramulus library plugin update <name> --dry-run --json
ramulus library plugin update <name> --if-version <version> --json
ramulus library mcp tools <entryId> --json
ramulus library mcp tools <entryId> --input '{"disable":["example"]}' --dry-run --json
ramulus agent identity <agentId> --json
ramulus agent account <agentId> --member <memberId> --dry-run --json
ramulus agent account <agentId> --member <memberId> --if-version <version> --json
ramulus settings import-chats --source claude --workspace <workspaceId> --file ./chats.json --dry-run
ramulus settings backup restore --file ./backup --secret-stdin --dry-run --json
```

- `library consumers` 分别列出会话采用记录、伙伴绑定与符合分配条件的计划。已停用的计划仍可能有分配，已删除的条目也可能存在历史采用记录。Agent 在自己的可见范围内使用 `library effective` 比较版本。
- 用 `library plugin import <source> --names <name> --dry-run` 预览安装。执行 `on`、`off`、`update` 和 `rm` 前检查受影响目标、本地编辑和 Hook 批准。旧版安装可能缺少文件基线。先保留本地工作，再决定更新或删除时是否在已复核的版本上指定 `--replace-local`。文件、来源或目标发生变化后须重新预览。
- 用 `library mcp on <id> --here` 或 `--global` 单独恢复本机或全局状态。不传范围的 `on` 沿用旧行为，清除两个范围的暂停。`off` 默认暂停全局服务，仅暂停本机时使用 `off --here`。连接器在授权成功前保留原分配。
- 用 `library connector connect --input '{"targets":[],"companionTarget":"none"}' --dry-run` 预览分配。省略目标会采用 Host 默认值。空数组不增加执行器目标，保留已有分配。如需只替换全局目标，显式提供全局目标列表和 `replaceGlobalTargets:true`。伙伴分配默认为 `host_shared`。指定 `companion_scoped` 和 `companionId` 只绑定一个伙伴，指定 `none` 则跳过绑定。去掉 `--dry-run` 发起授权。使用密钥时，通过 `library connector key --input -` 从标准输入私下传入 JSON。
- 先查 `library connector status`。用 `library connector refresh gmail slack` 主动刷新指定应用。遇到 `needs_auth` 时重新授权。重连期间旧账号仍可能显示已连接，应核对本次流程 ID 和资源 ID。`library connector disconnect` 保留已停用的资源，只有需要删除资源时才加 `--remove-entry`。
- 将 `--dry-run` 换为 `--if-revision <revision>` 提交工具选择。本地策略和缓存清单分开显示。清单未知时可主动运行 `library mcp check <entryId>`。在 `library mcp` 或 `library connector` 后使用 `login-status <entryId> --flow-id <id>` 或 `cancel <entryId> --flow-id <id>`。授权链接仅留在操作者会话内，服务地址变化后重新登录。
- `agent identity` 显示已配置来源、继承关系与当前租约，查询本身不占用租约。用 `agent configure <agentId> --account-input default --dry-run` 预览继承。切换后核对租约。账号池耗尽时等待恢复或另选获准的账号。
- `agent config --explain` 分别显示已保存的 `stored.effort` 和指定轮次实际观测到的推理强度。若 `observedTurn.model.effort` 为 null，需通过原生运行时核实该轮是否采用了保存值。
- 执行 `executors switch-account` 或 `executors logout` 后检查命令行 JSON 输出的 `readback`。`observed` 表示已确认目标状态。结果不符时退出码为 1。若为 `unknown` 或旧 Host 省略该字段，重试前先在原生客户端复核。在外部更换账号后刷新执行器探测。锁定的账号须与当前身份一致。
- 导入预览解析文件，不创建会话。备份预览从标准输入读取口令以校验存档并展示影响范围。缺少口令时只能查看文件大小和模式。恢复时保持文件、模式和口令一致，将 `--dry-run` 换为 `--if-version <version>`。恢复中断后先核对数据，再决定是否重试。

## 接续会话

运行 `ramulus agent compact [agentId] [--instructions <text>]` 压缩上下文。目标默认为 `RAMULUS_AGENT_ID`。运行中的 Agent 会收到排队回执。如需压缩后继续，用 `ramulus agent send <agentId> --mode queue --text "<下一步>"` 排入一条具体任务，核对两次回执后结束当前轮次。空闲时立即压缩。要让新会话接手，使用 `ramulus agent handoff --workspace <workspaceId> --summary "<目标和下一步>"`，省略 `--target`。

## 先看摘要，需要时展开

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` 查询所选 Host 上同一仓库的工作树，默认最多显示 10 条。时间筛选基于工作区创建和未归档 Agent 更新，保留活跃或待处理的工作树。可在 `agent list` 和 `worktree ps` 使用 `--workspace branch:main` 选择唯一匹配的工作区。远程目标请显式指定工作区。

日常查看用文本，`--full` 展开详情。脚本默认的 `--json` 保持原有结果。对于声明 `summaryVersion: 2` 的命令，可用 `--json --output-version 2` 或进程变量 `RAMULUS_CLI_OUTPUT_VERSION=2` 请求摘要。确认响应中存在 `viewVersion: 2` 再读取摘要。新列表注意 `total`、`truncated` 和 `omittedAttention`。需要完整字段时使用 `--full --json`，未指定上限的旧列表恢复完整范围。文件、补丁和导出保持原格式。

执行写操作后保存原命令 ID。不要为了改变输出格式重复写入。查阅[任务跟踪](../../docs/site/zh-CN/guides/orchestration.md)了解不同 ID 的用途。

用 `ramulus worktree link <workspaceId> --agent <agentId>` 将已有会话关联到同一项目、同一仓库的另一棵工作树。用 `ramulus worktree link <workspaceId> --clear` 解除关联。会话仍在原目录运行。

### 兼容说明

用 `ramulus commands agent --json` 查询当前版本支持哪些视图。在已绑定的会话中，`ramulus agent delegate "检查本次改动" --permission-mode read-only --wait` 可继承工作区和父 Agent。没有父 Agent 时需指定 `--executor`。套件要求角色时加上 `--profile`，并确认当前版本支持内联等待。脚本可用 `--output-version 1` 覆盖进程级摘要偏好。支持的列表可用 `-q` 取得 ID，接入管道前请核对范围。

在绑定 Agent 的会话中，异步执行 `agent delegate` 或 `assignment apply` 会请求在报告到达时唤醒父 Agent。使用 `--no-wake` 可只保留报告卡片，使用 `--wait` 可在当前轮次等待结果，不另起一轮。事后执行 `assignment wait` 只观察任务，不改变之前的选择。旧版 Host 可能忽略唤醒请求，依赖自动跟进前请检查任务状态。

同一 Host 上的 `agent create`、`agent delegate` 省略 `--permission-mode`，或 `assignment apply` 节点同时省略 `permissionMode` 和 `permission` 时，由 Host 按目标工作区的设置决定权限。稳妥确认、日常顺畅、全开畅行预设对应的初始模式分别为 `ask`、`auto`、`full`。显式 `auto` 仍然有效。发起者权限上限、只读角色、Host 策略和原生能力依然生效。隐式完全访问尚需确认时，回退到 `ask` 或受支持的更低权限。跨 Host 委派沿用受上限约束的 `auto` 回退。

旧版 CLI 已明确发送 `auto` 时维持原行为。旧版 Host 可能拒绝未指定权限的创建请求，或把委派和批量任务默认设为 `auto`。混用版本时可显式指定双方支持的模式。CLI 不会在拒绝后自动更换权限重试。

未知选项现在返回退出码 2。没有绑定工作区时，用 `library target --global` 明确指定全局变更。`agent reports` 每次传入一个 ID，或按协调组过滤。用 `skills get <name>` 只读入口，`--ref <file.md>` 读取单篇参考，`--full` 阅读完整指南。

`ramulus context` 和 `ramulus agent context` 显示当前委派层级。`ramulus graph tree --full` 显示整棵树，`--depth` 仅限制这次查询展示的层数。

运行 `ramulus host status --json` 可查看本机服务状态。若需要在 Agent 活跃时零中断安全重启，请运行 `ramulus host restart --when-idle`（使用 `--cancel-deferred` 取消延迟重启）。若需立即执行经审查的服务变更，运行 `ramulus host review <start|stop|restart>` 检查目标，再用 `ramulus host apply <review-id>` 确认执行；可通过 `ramulus host original <review-id> --json` 查询进度或恢复丢失的确认响应。

上述命令通过本机产品主目录的守护监督进程执行。它们可以查看外部独立启动的 Host，但仅变更由该监督进程托管的实例。显式停止服务会在桌面端重启后继续抑制自动启动。

Ramulus CLI 通过 Client SDK 执行全部 Host 操作。

| 仓库内命令 | 作用 |
| --- | --- |
| `pnpm ramulus status [--json]` | 显示当前所选 Host 及其已授权数据；JSON 输出包含 Workspace ID。 |
| `pnpm ramulus agents` | 列出所选 Host 上的执行器及其就绪状态。 |
| `pnpm ramulus projects` | 显示所选 Host 的 Project、Workspace 与 Agent 层级树。 |
| `pnpm ramulus extensions` | 显示所选 Host 已注册的扩展及其就绪状态。 |
| `pnpm ramulus host pair` | 为本机 Host 生成面向 Web/H5 浏览器的一次性配对链接。 |
| `pnpm ramulus voice status` | 显示 Host 的语音提供方、当前模型与词表数量。 |
| `pnpm ramulus voice terms` | 查看或维护 Host 的语音词表。 |

若本机 Host 使用自定义端口，请将 `RAMULUS_HOST_URL` 设为对应的回环 HTTP 或 HTTPS 源地址；将 `RAMULUS_HOME`（默认为 `~/.ramulus`）设为与 Host 一致的主目录，以便 CLI 读取本机令牌。

Nightly 版本使用独立的 `ramulus-nightly` 命令、`~/.ramulus-nightly` 产品主目录、该主目录下独立的 `spaces/` 目录和回环 `24784` 端口。从 Host 和 CLI 启动时，将 `RAMULUS_HOME` 设为同一产品主目录，以共用本机令牌和服务状态。安装后的 Computer 命令为 `ramulus-computer-nightly`，打包的可执行文件仍叫 `ramulus-computer`。Stable 与 Beta 继续使用 `ramulus` 和 `4317`，并安装 `ramulus-computer`。

## 语音词表

使用 `ramulus voice terms` 查看所选 Host 使用的词表。可通过 `ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]`、`ramulus voice terms remove <term>`、`ramulus voice terms clear` 与 `ramulus voice terms reset` 追加、移除、清空或恢复词条。可以重复传入 `--alias`，也可以用逗号分隔多个误识别结果。例如，`ramulus voice terms add issue --alias 衣袖 --alias 依修` 会将两种说法都替换为 `issue`。这些命令仅限操作者使用，Pinned Agent Mode 无法读取或修改 Host 的语音设置。词表由 Host 的语音识别与文本归一化层消费，修正后的听写文本才会交给 Agent。

## 定时计划

使用 `ramulus plan forecast --workspace <id> --cadence daily --hour 9 --timezone Asia/Singapore` 预览未来三次运行。支持的周期有每小时（`hourly`）、每天（`daily`）、工作日（`weekdays`）和每周（`weekly`）。使用 `ramulus plan run <id>` 可立即触发已启用的计划。

计划每次新建 Agent 时，`ramulus plan create` 按 `auto`、`ask`、`read-only` 的顺序选择执行器支持的第一个权限模式。可用 `--permission-mode` 明确指定模式。完全访问必须显式选择。唤醒已有 Agent 的计划沿用该 Agent 的设置。

## Companion 头像

用 `ramulus companion avatar catalog` 查看物种、配色与配饰。`avatar create look.rmcompanion --source picture.jpg` 在本地生成默认采用角色抠图的角色包。使用 `--frame blend` 可选用柔边融合。将来源参数改为 `--species otter` 可生成内置角色。`avatar generate candidates --source look.rmcompanion` 在新目录中生成四种形态。用 `avatar inspect <file> --json` 在本地校验，无需连接 Host。瞳孔、主体、构图和动效参数见 `avatar create --help`。

操作者或有写权限的 Companion 主会话可在所属 Host 上使用 `avatar optimize --frame blend --no-apply` 预演元数据更改。将 `--no-apply` 换成 `--backup before.rmcompanion` 可先新建备份再应用。用 `avatar inspect --json` 复核，或用 `avatar import before.rmcompanion` 恢复。操作者可用 `--companion <id>` 指定目标。导入命令的 `--no-apply` 仍会上传自定义素材。

## 连接到其他 Host

`ramulus host capacity` 显示活跃任务数，有任务排队时还会显示排队数。`ramulus host recommend` 显示预估的调度余量。Host 用估算值对候选主机排序，余量为零时仍可派发新任务。脚本可以通过 `--json` 读取数值字段。

操作已配对的 Host 时，请按目标系统的格式传入绝对路径。例如，在 macOS 或 Linux 上执行 `ramulus workspace locate 'D:\Work Trees\demo' --host studio`，CLI 会原样发送 Windows 路径。UNC 共享路径也适用。相对路径仍按本机 CLI 的工作目录解析。

Desktop 与操作者 CLI 共用本机 Host 服务持有的已配对连接记录。在 Desktop 中配对好的 Host 会直接出现在 `ramulus host list` 中，可通过别名或 Host ID 配合 `--host` 指定。

1. 在目标 Host 机器上运行 `ramulus host invite`，并恰好指定一个访问范围参数：`--full-access` 表示全部工作区与 Host 文件，`--all-workspaces` 表示当前及未来所有工作区，或重复 `--workspace <id>` 指定具体工作区。为每项允许的操作传入 `--capability`（其中 `register` 能力必须搭配 `--full-access`）。重复 `--dispatch-workspace <id>` 可在授权范围内允许对指定工作区派发委派 Agent（需配合 `run` 能力）。传入 `--relay` 可允许使用该 Host 已配置的 Relay。
2. 通过私密渠道将邀请发给接收设备。在该设备上运行 `ramulus host add studio --invite-stdin < invitation.txt`，也可从受信任的密钥管理工具通过管道传入。可通过 `--name <device-name>` 在 Host 的授权列表中标识此设备。
3. 配对预览同时显示工作台使用的短指纹和完整 SHA-256 指纹。核对 Host 身份与公钥指纹、工作区、权限及连接路径，然后通过 `ramulus host add --confirm <review-id>` 确认。若确认过程被打断，可用相同的 `review-id` 重试；使用 `ramulus host list` 可找回原始审查详情与 ID。
4. 运行 `ramulus host use studio` 将该已配对 Host 设为后续命令的默认目标。默认路由策略会在已授权路径中按局域网、Tailscale、Relay 顺序尝试。如需指定特定路径，使用 `ramulus host use studio --route <lan|tailscale|relay>`；使用 `--route auto` 恢复自动选择。单次命令可通过 `--host local` 或 `--host studio` 覆盖目标，或运行 `ramulus host use local` 恢复默认本机 Host。

`ramulus host list [--json]` 显示本设备保存的连接与待确认审查。`ramulus host forget studio` 删除本地记录，并在必要时将默认选择切回本机 Host。要终止该设备在原 Host 上的授权，请在原 Host 机器上运行 `ramulus host devices [--json]`，再执行 `ramulus host revoke <grant-id>`。设备授权与本机服务命令始终作用于本机 Host。

本机 Host 将原始配对请求与完成的凭据保存在其加密保险库中，CLI 仅在本地偏好中保留默认 Host ID。在签发授权的 Host 上可使用 `ramulus host device-permissions <id> --capability <cap>` 更新能力列表，或使用 `--clear-dispatch` 移除已有授权中的 Agent 委派权限。邀请输出包含一次性密钥。[Host 设备访问](../host/README.zh-CN.md#设备访问)

对于已授权 Agent 委派的已配对 Host，可通过 `ramulus agent create --profile coordinator --allow-peer <host-id>` 配合常规工作区、执行器与提示词创建本地协调者。该 Agent 随后即可使用 `ramulus agent delegate --target-host <host-id> --workspace <workspace-id>` 并附带任务目标与标题向对端委派任务。

在目标电脑上运行 `ramulus host devices --json` 找到已配对设备。对已拥有完整范围管理权限的设备，使用 `ramulus host device-permissions <id> --host-maintenance on` 开启 [Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host)，用 `off` 关闭。单独使用该选项会保留原有权限。旧 Host 需先在本机完成升级。

## 电脑控制输入

运行 `ramulus computer targets --json`，核对应用和窗口 ID，再用 `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json` 创建会话。使用返回的 ID 检查窗口、交接或关闭会话。目标不存在时应报错，不能改用主屏。

持有 `computer.control` 权限的操作者或已配对设备可通过 `ramulus computer control take <target> --json` 获取单个目标的控制租约，并将返回的 `sessionId` 与 `id` 传给底层输入命令（例如 `ramulus computer type <sessionId> --lease-id <id> --text "Hello"`）。完成后运行 `ramulus computer control release <sessionId> --lease-id <id>` 释放控制权。Agent 可继续在不传租约 ID 的情况下使用输入命令，由 Host 按其权限策略自动申请租约。

Linux 下的后台输入取决于目标应用支持的输入通道；当终端模拟器拒绝后台 GUI 输入时，请改用 `ramulus terminal` 执行 shell 命令。

## 录屏

在 macOS 上，先通过 `ramulus computer status --json` 确认 `data.capabilities.targetedRecording`。从 `ramulus computer targets --json` 中选取准确的 ID，或使用已有会话。主屏为 `primary`，其他已连接的屏幕为 `display:<id>`，窗口为 `window:<id>`。

```sh
ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json
ramulus computer record stop <sessionId> --json
```

把 `display:2` 换成选中的 ID，用开始时返回的 `data.sessionId` 停止录制。停止结果的 `data.path` 是最终视频路径。默认使用 30 FPS、`standard` 画质和 `h264`。对于高刷新率画面，如果播放端支持 HEVC，可以使用 `--fps 120 --quality high --codec hevc`。请查看 `data.video.averageFps` 了解实测帧率，画面静止时生成的帧较少。

## 管理 Agent 软件、账号与 Host Vault

Agent 软件及账号/保险库命令适用于 `--host local`（通过回环 `Ramulus-Host` 操作者令牌）以及设备授权包含 `manage_software` 或 `manage_auth` 的已配对远程 Host。

- `pnpm ramulus agents` / `pnpm ramulus agents refresh [executor]`：列出或重新探测执行器及其原生安装来源与认证状态。单个执行器的刷新沿用 SDK 超时设置，原生探测失败时命令会报告失败。
- `pnpm ramulus agents software`：查看安装来源、当前版本与最新版本，以及正在进行的软件操作阶段。
- `pnpm ramulus agents check [executor]`：检查单个或全部执行器的官方最新版本。
- `pnpm ramulus agents install <executor> [version]` / `update [executor] [version]` / `rollback <executor> [version]` / `uninstall <executor>` / `cancel <executor>`：执行原生全局优先或受管沙箱模式的软件生命周期操作。
- `pnpm ramulus agents accounts [executor] [--json]` / `login <executor> [--method <id>] [--profile <id>] [--secret-stdin]` / `logout <executor> [provider]` / `profiles [executor]`：查看账号与额度限流、发起统一登录流程、登出或列出隔离账号配置档。
- `pnpm ramulus agents custom-list [--json]` / `custom-add <id> --command <cmd> [--name <name>] [--args ...] [--env K=V] [--icon <slug>] [--isolate-home]` / `custom-test <command> [--args ...]` / `custom-remove <id>`：在所选 Host 上注册、实测（`initialize` 握手）、列出或移除自定义 ACP 执行器。
- `pnpm ramulus agents registry [query] [--refresh] [--json]` / `registry-install <registryId> [--channel binary|npx|uvx] [--id <customId>] [--overwrite]`：浏览官方 ACP Registry 目录并一键安装经过校验的二进制、`npx` 或 `uvx` 形式 ACP Agent。
- `pnpm ramulus vault status|list|add --label <name> --provider <provider> --secret-stdin|verify <id>|remove <id> [--force]`：查看 `SecretVault` 保护等级与本机发现的 AI 服务、通过 stdin 安全录入密钥、在线校验已存凭据或删除凭据（被引用时返回 409 保护，除非传入 `--force`；永不打印明文密钥）。

使用 `--json` 时，凭据库和执行器软件命令返回结构化结果。通过 `--secret-stdin` 传入凭据。用 `executors refresh <executor>` 刷新单个执行器，用 `executors update <executor> --when-idle` 在空闲时更新指定执行器。运行时安装、MCP 预安装、ACP 握手或档案导入预览失败时，命令以非零状态退出。

在 `pnpm ramulus agents login <executor> --method magpie_gateway` 中使用 `kilo`、`factory-droid` 或 `minimax-code`。默认连接所选 Host 上的 `http://127.0.0.1:3425/v1`，可用 `--base-url` 指定其他回环服务。使用这种方式时，`--secret-stdin` 对 Kilo 传入网关密钥，对 Droid 传入 Factory 账号密钥。Droid 和 MiniMax 要求本地网关无需密钥。运行 `pnpm ramulus agents refresh <executor>` 重新加载目录。网关保存后仍可能需要通过 `droid` 登录。执行 `pnpm ramulus agents logout <executor> magpie` 可断开默认网关，保留原生登录和保险库凭据。

## 所见即所得原生能力库管理

本机操作者可以用 `library skill write <entryId> --path <relative> --file <path|-> --dry-run` 或 `library skill delete-file <entryId> --path <relative> --dry-run` 预览文件编辑。核对当前 `hash` 后，将 `--dry-run` 换成 `--hash <hash>` 以覆盖或删除。新建文件时省略这两个选项。冲突后需重新预览。缺少复核接口的旧版 Host 无法执行这些命令。技能、角色配置和套件导入使用与校验相同的包快照。

操作者可通过 `ramulus library` 直接管理本机外部 Agent 的原生配置：

- **MCP 服务器与路由器**：`ramulus library mcp add <name> (--url <url> | --command <cmd> [--args '...']) [--agents claude,codex] [--local-only] [--direct]`、`mcp show <name>`、`mcp off <name> [--here]`、`mcp on <name>`、`mcp local <name> [--clear]`、`mcp here <name> (--command <cmd> | --clear)`、`mcp router [--on|--off|--connect|--code-mode|--all-tools]`。
- **Skills**：`ramulus library skill hand-over (--all | <name> --executor <exec|shared-agents>)`、`skill rm-gone`、`skill where [agents|shared]`、`skill how [link|copy]`、`skill auto-update [on|off]`、`remove <id> [--put-back]`。
- **指令集、插件与项目配置**：`ramulus library instructions set <setId>`、`plugin list|import <source>|on <name>|off <name>|update <name>|rm <name>`、`project list|export <workspaceId>|apply <workspaceId> --file <bundle.json>`。

## 历史与全文检索

`history` 命令族（`src/commands/history.ts`）基于 `@ramulus/client` 提供纯 Ramulus 的只读浏览、FTS5 全文检索、对话记录查看、脱敏导出以及搜索索引维护能力：

- `ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history search <query> [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux | --no-aux] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history show <sessionKey-or-agentId> [--turn <n> | --before-turn <n>] [--limit <n>] [--json]`
- `ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]`
- `ramulus history status [--json]` 与 `ramulus history reindex [--target all|ramulus] [--json]`（`reindex` 仅限操作者执行，在 Pinned Agent Mode 下以退出码 `3` 拒绝；`status` 同样受 Host 的 Agent 权限边界约束）。
- `ramulus agent search <query>` 也复用同一 Host FTS5 检索引擎，支持 `--archived`、`--messages` / `--content`、`--file <path>`、`--after <t>` 与 `--before <t>`。

## 统一 CLI、四级帮助与 Pinned Agent Mode

每条 CLI 命令均在声明式 `CommandRegistry`（`src/framework/registry.ts`）中注册，并严格通过 `@ramulus/client` 与 Host 通信（零裸 `fetch()` 调用）。

所有命令族声明于 `src/command-groups.ts`，CLI 按需动态加载所请求命令族的处理模块。根帮助与补全仅读取命令族元数据，全量命令目录查询则加载全部命令族。

- **四级帮助与自省**：`ramulus --help`（`H0`）、`ramulus <family> --help`（`H1`）、`ramulus <family> <subcommand> --help`（`H2`）、`ramulus help <topic>`（`H3`）、`ramulus commands --json`、`ramulus schema <command> --json` 与 `ramulus completion <zsh|bash|fish>`。
- **JSON 信封与确定性退出码**：`--json` 在成功时输出 `{ ok: true, schemaVersion: 1, command, hostId, dataEpoch, data, receipt? }`，在失败时输出 `{ ok: false, schemaVersion: 1, command, error }`。退出码（`src/framework/envelope.ts`）：`0` 成功、`1` 错误、`2` 用法/参数校验失败、`3` 认证失败/无权限/违反 Pinned Agent Mode、`4` 资源未找到、`5` 状态冲突/繁忙/限流/等待超时、`6` 结果未知（`outcome_unknown`，重试前必须先运行 `ramulus receipt get <commandId> --json` 核查）。
- **本地化策略（`src/i18n.ts`）**：面向人类阅读的终端输出会按 `RAMULUS_LOCALE`、`LC_ALL`、`LC_MESSAGES`、`LANG` 解析为英文（`en`，默认）或简体中文（`zh-CN`）；而 `--json`、`--quiet`、机器信封、错误码、退出码以及命令与参数语法无论语言环境如何都严格保持英文与确定性。
- **Pinned Agent Mode**：CLI 使用 Agent 作用域凭据锁定至签发该凭据的 Host。传入远程 `--host`、`--hosts`、`--all-hosts` 或调用仅限操作者的命令都会返回退出码 `3`。经授权的跨 Host 委派必须经由签发 Host 发起。
- **命令族**包括 `settings`、`version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion`、`skills`、`profile`、`suite`、`project`（别名 `projects`）、`workspace`、`worktree`、`git`、`agent`、`assignment`、`graph`、`computer`、`browser`、`genui`、`plan`、`run`、`terminal`、`library`、`executors`（别名 `agents`）、`extensions`、`cloud`、`host`（`capacity`、`recommend`、`peer`、`pair`、`invite`、`add`、`devices` 及本机服务控制）、`usage`、`voice`、`companion`、`spec`、`history`，另含 `vault` 扩展（`src/commands/auth-vault-software.ts`，同时承接 `agents`/`executors` 的软件与账号子命令）。

`ramulus agent wait` 可识别已完成的原生子 Agent（`done`）与进入空闲状态的顶层 Agent；它会先读取当前快照，仅在所等待条件尚未满足时才打开事件流。

- 入口：`src/main.ts`
- 工作区依赖：`@ramulus/core`、`@ramulus/client`、`@ramulus/host-service`、`@ramulus/i18n`、`@ramulus/profile`

[Skill + CLI 架构](../../docs/zh-CN/architecture/skill-cli-system.md) · [历史与全链路搜索](../../docs/zh-CN/architecture/history-and-search.md) · [源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 视频工作室

运行 `ramulus computer studio --workspace <id> --input request.json --json`。用 `ramulus schema computer studio --json` 离线查看请求结构。已知工程时使用 `{"action":"get","id":"<project-id>"}`。仅在需要查找工程时用 `list`。用 `import` 导入工作区相对路径的录屏，或用 `scan` 处理 `Video Studio/Inbox` 下的完成清单。[视频工作室技能](../../builtins/skills/ramulus-video-studio/SKILL.md) 包含剪辑和批处理示例。渲染需要 Host 能在 PATH 中找到 FFmpeg 和 FFprobe。返回 processing 表示已排队，请查看最终状态与警告后再使用导出文件。

`get` 和 `list` 的 `--workspace` 也接受 `current` 或唯一匹配的 `branch:<名称>`。写入使用已绑定的工作区或明确的工作区 ID。文本默认显示摘要。当请求结构声明 `summaryVersion: 2` 时，用 `--json --output-version 2` 查询状态。`list` 返回 `data.items` 及同级的 `scope`、`total`、`truncated` 和 `omittedAttention`，默认最多展示十个工程，优先展示失败和待审核的工程。仅 `list` 支持 `--limit`。其他操作在 `data.projects` 中返回状态、时长、数量和可用的导出文件。`scan` 保留全部新导入工程的 ID 及 `data.scan` 统计。单独使用 `--json` 默认仍返回完整数据。剪辑前请用 `get` 加 `--full --json`，即使设置了 `RAMULUS_CLI_OUTPUT_VERSION=2` 也能获取素材、语音和完整时间线。

操作只在 `--input` 中指定。多余的位置参数或重复的 `--input`、`--workspace`、`--host`、`--limit` 会在联系 Host 前被拒绝。摘要仅在工程状态为 `complete` 或 `review` 时显示导出路径。重新分析时，完整结果可能仍包含上次导出的文件，交付前请核对当前状态和版本。

仅在用户要求剪辑或明确交办工作室任务时使用。只读 Agent 可查看工程。工作区内有写权限的 Agent 可导入、分析、保存和渲染获授权的素材。录制控制由本地操作员使用。Agent 不可设置 `agentId`。Companion 和受 Spec 范围限制的会话无法调用工作室。
