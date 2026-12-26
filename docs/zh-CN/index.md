# Ramulus 文档

[English](../en/index.md) · [官网文档（`ramulus.dev`）](https://ramulus.dev/zh-CN/docs/) · [网页版（`ramulus.app`）](https://ramulus.app) · [README](../../README.zh-CN.md) · [架构](../../ARCHITECTURE.zh-CN.md) · [产品设计](../../DESIGN.zh-CN.md)

## 安装与连接

- [npm 启动与本地 PWA](../site/zh-CN/getting-started/quickstart.md#npm)
- [从 ramulus.app 连接本机](../../scripts/npm/README.zh-CN.md#从-ramulusapp-连接本机)
- [手机、平板与多台电脑配对](../site/zh-CN/guides/multi-host-and-relay.md)

## 产品

- [概览](product/overview.md) — Ramulus 的用途
- [第一阶段](product/phase-1.md) — 第一阶段的范围与里程碑
- [工作模型](product/work-model.md) — Project → Workspace → Agent

## 架构

- [分层](architecture/layering.md) — 各层职责与依赖方向
- [源码组织](architecture/source-organization.md) — 所有应用和包
- [客户端](architecture/clients.md) — 基于同一契约的 Desktop、Mobile、Web/H5 和 CLI
- [远程设备权限与受信设备模式](architecture/remote-device-access.md) — 设备权限设置、操作预览、通行密钥与撤销
- [本机草稿与恢复](architecture/retire-draft-sync.md) — 本机编辑、离线投递与升级
- [Host 稳定性、升级与恢复设计](architecture/host-continuity.md) — 减少失联、引导恢复、多 Host 连接切换与数据库安全迁移提案
- [Host 执行层与进程连续性架构](architecture/host-execution-layer.md) — 原子 IPC 端点所有权、独立 PTY Execution Holder、多 Host/远端/多系统边界及后续路线图
- [触控导航与手势](architecture/touch-gestures.md) — 正文横滑、侧栏操作、拖拽取消和回归检查
- [中继与 Viewer 串流改造方案](architecture/relay-modernization.md) — Cloudflare 部署审计、交互延迟、画质、媒体中继与可选打洞
- [Viewer 串流重构提案](architecture/viewer-streaming.md) — 源像素补帧、低延迟接管、多人观看和托管服务边界
- [Agent 接入](architecture/agent-integration.md) — 原生、低侵入地接入外部 Agent
- [Skill + CLI 与递归编排](architecture/skill-cli-system.md) — 自包含 Skill/Profile/Suite、统一 CLI、工作树、多级递归委派与跨 Host 调度
- [项目多源导入、多级 Worktree 转移交付与跨 Host 协同](architecture/project-worktree-workflows.md) — 多文件夹 / 根文件夹扫描 / GitHub 克隆导入、递归多级子 Worktree 与堆叠交付、Main → Worktree 转移与脏改动迁移及宽松 Bootstrap、Open Beside 分屏编排与就地审批、跨 Host `CompositeProject` 聚合组织与远程调度 UX、Push & PR 交付台（3 分钟低频刷新）以及 CLI/Skill 全量对齐
- [Host 扩展](architecture/host-extensions.md) — 版本化的 Agent 与 Computer 能力
- [电脑控制体系](architecture/computer-control.md) — V2 全平台 MIT 原生驱动、三路径流媒体传输、移动端手势光标与 Agent 闭环控制
- [浏览器架构](architecture/browser.md) — Host 托管浏览器协调器、桌面桥接与无头 CDP 后端、`@eN` 增量快照、批处理、遥测与实时人类接管
- [Spec 架构](architecture/spec.md) — 轻量通用 + 增强 Spec 工作流、Planning Boundary 行内批注修订、全局与项目双模式存储
- [对话分叉与复制上下文](architecture/fork-and-context-carry.md) — 内置与外部 ACP 执行器原生分叉矩阵、上下文携带分叉降级、右键复制上下文基础能力与专属 UI 渲染
- [历史与全链路搜索](architecture/history-and-search.md) — SQLite 提升索引（当前 Schema v25）与外部内容 FTS5 混合检索、零进程原生会话流式扫描去重、多 Host 联邦与离线降级、三主体权限围栏及全端入口
- [标识符、引用、指令与协议标记统一体系](architecture/identifiers-and-references.md) — 统一 `ramulus://` URI 契约、原生与 Ramulus 会话 ID 解析、HostStore 校验实体胶囊、可扩展 `::directive{...}` 注册表、协议包装标签呈现、单一来源导出/语音降级与 AI 规范输出引导
- [通用易用性、内置运行时与多端协同改造方案](architecture/usability-and-cross-platform.md) — 托管运行时层（`bun`/`uv`/`rg`/`git`/`ffmpeg`）、三端安装包与 OS 随手入口、零门槛多端与原生移动端推送、通用化内置引擎、文档解析、沙箱撤销与普通用户 UX 收尾
- [原生能力](architecture/native-capabilities.md) — 各 Agent 的权限、提问与计划

## 工程

- [工具链](engineering/toolchain.md) — 语言、运行时、框架与版本锁定
- [国际化架构](engineering/i18n.md) — `@ramulus/i18n` 运行时、`"system"` 语种协商、ICU 复数、语言切换器、跨端边界与静态门禁
- [验证](engineering/verification.md) — 测试与 UI 验证
- [发版与应用更新](engineering/releases.md) — 试打包、标签发布、更新提醒和故障恢复
- [Nightly 构建与更新](engineering/nightly-builds.md) — 回归检查、并行安装与更新隔离
- [Nightly 恢复与取证](engineering/nightly-recovery.md) — 分发检查、有限重试与撤回
- [公开发布检查](engineering/publication.md)
- [性能与体验审计](engineering/performance-audit.md) — 同步正确性、交互响应、渲染、内存与回归场景
- [文档](engineering/documentation.md) — 本文档的编写约定与双语对齐策略
