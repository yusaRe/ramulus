# @ramulus/profile

[English](README.md)

`accountAdditions` 快照为每个指定的账号配置冻结额外的 Library 资源。身份验证选定账号后，Host 仅合并该账号的资源，移除内部映射后再启动适配器。没有该字段的旧会话快照仍可使用。

自包含的 Skill、Profile（角色包）、Suite（编排模式包）以及离线 L3 帮助主题的加载器、注册表、校验器与 L0–L3 采纳解析器，由仓库根目录统一的 [`builtins/`](../../builtins/README.zh-CN.md) 目录驱动。

## 包模型

- **Skill（`SKILL.md` + `references/*.md`）：** 单个可复用的能力或工作流，包含 YAML frontmatter、确定性的 `sha256` 内容摘要、`domain` 元数据以及 L2 参考文档。
- **Profile（`PROFILE.md` + `references/` + 随附 `skills/` + 可选 `mcp.json`）：** 自包含的单 Agent 角色包，声明 `access`（`workspace` | `read-only`）、`nativeSubagentEligible` 及能力路由元数据：
  - `archetype?: RoleArchetype`（`planner | scout | builder | critic | chronicler`）
  - `executor?: ExecutorId | null`（以及可选的 `model`、`effort`；内置 Profile 均省略或设为 `null`）
  - `preferHeterogeneousFrom?: PackageSlug[]`（最多 8 个上游 Profile slug，避免与这些角色落在同一执行器上）
  - `requiredHostTags?: string[]`（最多 8 个 Host 能力/平台标签，如 `"computer:ready"` 或 `"peer:ready"`）
  - `category?: SuiteCategory`、`whenToUse?: string`、`starters?: SuiteStarter[]`
- **Suite（`SUITE.md` + `orchestration.yaml` + 可选 `profiles/` + 共享 `skills/` + `references/` + 只读 `templates/`）：** 通用协作范式包，定义委派拓扑、`worktreePolicy`、验收门禁、引用优先的组合元数据（`requiresProfiles`、`requiresSkills`）以及发现元数据：
  - `category: SuiteCategory`（`delivery | quality | knowledge | multi-host`，默认为 `"delivery"`）
  - `whenToUse?: string`（展示在 `SuitePopover` 与 `SuiteGallery` 中的精简适用场景提示）
  - `starters?: SuiteStarter[]`（最多 4 个 `{ label, prompt }` 草稿起步模板）
  - `requiresProfiles?: PackageSlug[]` 与 `requiresSkills?: PackageSlug[]`（显式可移植依赖；`exportSuitePackage` 支持可选 `{ bundleProfiles, bundleSkills }` / `--bundle` 以实现零依赖离线分享）
- **帮助主题（`topics/*.md`）：** 驱动 `ramulus help <topic>` 的精选离线 L3 指南。

`@ramulus/profile/topics` 入口可独立于 Skill、Profile 与 Suite 加载器单独加载帮助目录。

## Frontmatter 往返、校验与 `unknown_profile_ref` 警告

导入时调用 `loadValidatedPackageDirectory()`，只使用通过校验的 `pkg`。该函数与 `validatePackageDirectory()` 共用一次目录读取和解析流程。允许省略 `manifest.json`。若存在，清单必须是 JSON 对象，其中声明的摘要须与内容一致。校验失败时返回问题列表和空包。

Agent 按需读取 Skill 正文和参考文件。Skill 正文超过 2,400 个估算 token，或单个参考文件超过 4,000 个估算 token 时，校验器会发出警告。启用的 Profile 和 Suite 正文会直接进入会话指令，各自的建议上限仍为 900 个 token。入口文件的 YAML 前置元数据不计入正文。警告会保留全文，内置包须通过零警告校验。

- **确定性 YAML 子集（`src/frontmatter.ts`）：** `parseFrontmatter`、`parseYaml` 与 `renderFrontmatter` 在不引入外部 YAML 依赖的前提下解析并序列化标量、数组以及嵌套对象数组（例如 `starters: [{ label, prompt }]`）。
- **规范摘要往返（`src/loader.ts`）：** `canonicalProfileFiles` 在有定义或非空时写出 `archetype`、`executor`、`model`、`effort`、`preferHeterogeneousFrom`、`requiredHostTags`、`category`（非默认值时）、`whenToUse` 与 `starters`，`canonicalSuiteFiles` 写出 `category`、`whenToUse`、`starters`、`requiresProfiles` 与 `requiresSkills`，使 `exportProfilePackage` / `exportSuitePackage` → `validatePackageDirectory` → `loadProfileDirectory` / `loadSuiteDirectory` 往返后的 `sha256` `digest` 完全一致。
- **Library 转换（`src/resolver.ts`）：** `libraryProfileToPackage` 与 `librarySuiteToPackage` 完整保留所有 Profile 路由字段（`archetype`、`executor`、`model`、`effort`、`preferHeterogeneousFrom`、`requiredHostTags`）及 Suite 元数据（`category ?? "delivery"`、`whenToUse`、`starters`、`requiresProfiles`、`requiresSkills`）。
- **动态 Profile 引用校验（`loadSuiteFromMap` 与内置严格模式）：**
  - 已知独立内置 Profile 从 `builtins/profiles/` 动态发现（`discoverBuiltinStandaloneProfileNames()`，或通过 `options.knownProfileNames` 传入）。
  - `entryProfile` 按 `suite.profiles`、`knownProfileNames` 或 `requiresProfiles` 解析。未声明且未随包打包的 `entryProfile` 会产生 **`error`**（`missing_entry_profile`）；声明在 `requiresProfiles` 中的外部 `entryProfile` 会产生提示性 **`warning`**（`external_profile_ref`），以便社区共享的 Suite 能够在离线环境下通过校验。
  - 内置包测试（`src/profile.test.ts`）对全部 5 个独立内置 Profile 和 7 个范式 Suite 强制要求**零错误、零警告**，校验每一处引用的 Profile 均可在 `suite.profiles` + `ProfileCatalog` 中解析，且不包含任何硬编码的 `executor`/`model`/`effort`。

## 统一内置目录（`builtins/`）

`resolveBuiltinsDir()` 按顺序定位统一目录：`RAMULUS_BUILTINS_DIR` 环境变量覆盖 → 打包应用的同级/上级资源目录（`Contents/Resources/builtins`）→ 仓库根目录 `builtins/`：

- **`builtins/skills/` 下的 18 个内置 Skill**：15 个通用内置 Skill（`ramulus-browser`、`ramulus-computer`、`ramulus-computer-live`（按可用性提供）、`ramulus-video-studio`、`ramulus-core`、`ramulus-genui`、`ramulus-help`、`ramulus-history`、`ramulus-library`、`ramulus-settings`、`ramulus-orchestration`、`ramulus-plans`、`ramulus-spec`、`ramulus-workspace-ops`、`ramulus-worktree`）加上 3 个角色互斥的 Companion Skill（`ramulus-companion-main`、`ramulus-companion-worker`、`ramulus-companion-delegate`）。
- **`builtins/profiles/` 下的 5 个独立内置 Profile**：与全部 5 种 `RoleArchetype` 一一对应，覆盖日常知识工作与软件工程：`coordinator`、`researcher`、`builder`、`reviewer`、`writer`。
- **`builtins/suites/` 下的 7 个通用范式内置 Suite**（以引用优先方式从 5 个独立 Profile 组合每套 3–4 个角色，零套件私有角色副本）：
  - `delivery`：`goal-driven`（`hub-spoke`）、`spec-driven`（`pipeline-dag`，`requiresSkills: [ramulus-spec]`）、`parallel-fanout`（`worktree-fanout`）、`pipeline`（`pipeline-dag`）
  - `knowledge`：`council`（`council`）
  - `quality`：`bakeoff`（`worktree-fanout`）
  - `multi-host`：`cross-host`（`cross-host-hybrid`）
- **`builtins/topics/` 下的 9 个 L3 帮助主题**：`work-model`、`agent-grants`、`worktrees`、`orchestration`、`multi-host`、`recovery`、`exit-codes`、`skills`、`spec`。

## 引导优先采纳、L0 团队摘要与 `ramulus-env`

`resolveAgentAdoption()` 根据 `GuidanceScenario` 和内存中的 `RamulusEnvContext` 生成 L0 环境引导。`buildL0Bootstrap()` 的预算为 350 个估算 token，Companion 主会话为 700 个。 支持原生发现的执行器逐项展示启用的通用 Skill。模型按任务直接读取完整指南和引用，`ramulus-env` 提供备用索引。每项简短描述都会占用上下文。用户 Library 的同名 Skill 优先，可选的 `ramulus-skills` 路由独立运行。

会话启用通用内置 Skill 后，工作台 Agent 及其编排派出的子任务会收到统一的读取指引。Suite 映射出的原生子 Agent 也会在运行时角色指令中收到这份指引。使用 Ramulus 命令前，可从 `"$RAMULUS_SKILLS_DIR/ramulus-env/.skills/<name>/SKILL.md"` 读取对应指南，或使用原生加载工具。无法确定名称或读取失败时，可查阅 `"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"`。即使适配器逐个传入文件，没有为每项 Skill 提供顶层目录，这条路径也有效。

普通会话和编排会话根据角色类型及当前工作区状态，优先提示与任务相关的内置 Skill。例如，研究员可以用 `ramulus-history` 追溯决策，审查员可以用 `ramulus-worktree` 比较工作树。提示只引用会话实际采用的内置 Skill，不改变技能集合、角色包内容或权限。预算不足时，优先保留操作目标、只读要求和审批流程。

`BuiltinSkillsPolicy` 决定全局及会话启用范围，专用入口保留必需的领域 Skill，Live 还需 `ComputerSettings.live.enabled`。Companion 仅挂载当前角色的私有指南。仅当 `ramulus-genui` 生效时，才为图表、流程、多方案比较和界面证据提示使用一次可视化。简单回复保持简短。 在可写的 Git 工作区中，`worktree create` 隔离并行修改，`worktree transfer` 迁移会话。只读会话仅提示查看和比较。

用户指定的浏览器、配置文件、窗口或标签页优先。“用 Chrome”指用户实际的 Chrome 窗口。需要已有登录态或未保存表单时保持原上下文。未指定时先用内置浏览器（新会话显式指定 `--backend desktop_bridge`），再尝试用户已有的浏览器配置，最后才在允许独立会话时使用 `--backend headless_cdp`。`auto` 可能直接转到无头浏览器，`--profile` 选择的是 Ramulus 配置。目标不可用时说明原因，禁止悄悄换用其他目标。登录和验证码在原会话中交给用户。

当激活了某个 Suite 时，`ResolveAdoptionInput.resolvedRosterSummary`（`{ role, archetype?, executor }[]`）会让 `buildL0Bootstrap()` 追加：

- 一行紧凑的团队摘要（`Team (<suite>): role[archetype]=executor, ...`）；
- 一条委派指令，引导 Agent 在调用 `"$RAMULUS_CLI_BIN" assignment apply` 或 `agent delegate` 时传入 `--profile <role>` 并省略 `--executor`/`--model`/`--effort`，从而交由 Host 能力路由与用户默认值决定子任务派发；
- 对于声明了 `requiresSkills: [ramulus-spec]` 的 Suite（如 `spec-driven`），L0 编排引导还会强调 `ramulus-spec`、人工审批前的 Planning Boundary 以及 `ramulus spec task check`。

Companion 主会话的首次回复目标是 3–5 秒。日常查询、多个文件的小规模对比、计算和追问由主会话直接完成。发布进度后仍可继续处理。耗时不明时先核实工作量，仅在确认需要长时间等待或大规模处理时才启动一个后台 Worker。主会话核对 Host 接受的 Worker ID 后向用户确认，并在收到私有回报后核实和发布结果。Worker 争取在 30 秒内提供初步证据，主会话争取在第一分钟内给出已核实的发现或具体阻碍。实际耗时取决于执行器和可用名额。

确定性裁剪链（`withoutCustom` → `withConciseDelegation` → `withoutRoster` → `withoutEnv` → 最小形态）让大型角色阵容的提示也保持在对应场景的预算内。仅用于 Companion 回合内部的 `ramulus-companion-{main,worker,delegate}` Skill 会从非 Companion 会话中排除，并按 `companionRole` 严格互斥。用户的 Workspace Library、Profile 与 Suite Skill 会以覆盖优先级合并在内置 Skill 之前；`summary` 会上报 `guidanceScenario` 与 `systemRouter`。

- 入口：`src/index.ts`（以及 `@ramulus/profile/topics` → `src/topics.ts`）
- Workspace 依赖：`@ramulus/core`

[内置目录](../../builtins/README.zh-CN.md) · [Skill + CLI 架构](../../docs/zh-CN/architecture/skill-cli-system.md) · [源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
