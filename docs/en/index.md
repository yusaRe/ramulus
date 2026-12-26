# Ramulus documentation

[简体中文](../zh-CN/index.md) · [Website (`ramulus.dev`)](https://ramulus.dev/docs/) · [Web App (`ramulus.app`)](https://ramulus.app) · [README](../../README.md) · [Architecture](../../ARCHITECTURE.md) · [Product design](../../DESIGN.md)

## Install and connect

- [Start with npm and install the local PWA](../site/en/getting-started/quickstart.md#npm)
- [Connect this computer from ramulus.app](../../scripts/npm/README.md#connect-this-computer-from-ramulusapp)
- [Pair phones, tablets and other computers](../site/en/guides/multi-host-and-relay.md)

## Product

- [Overview](product/overview.md) — what Ramulus is for
- [Phase 1](product/phase-1.md) — scope and milestones of the first phase
- [Work model](product/work-model.md) — Project → Workspace → Agent

## Architecture

- [Layering](architecture/layering.md) — layer responsibilities and dependency direction
- [Source organization](architecture/source-organization.md) — every app and package
- [Clients](architecture/clients.md) — Desktop, Mobile, Web/H5 and CLI over one contract
- [Remote access and trusted devices](architecture/remote-device-access.md) — device grants, previews, passkeys and revocation
- [Local drafts and recovery](architecture/retire-draft-sync.md) — local editing, offline delivery and upgrades
- [Host stability, upgrades and recovery](architecture/host-continuity.md) — proposal for outage prevention, guided recovery, multi-Host handoff and safe database migrations
- [Host execution layer and process continuity](architecture/host-execution-layer.md) — atomic IPC endpoint ownership, independent PTY Execution Holder, multi-Host/remote/multi-OS execution boundaries, and Phase 2/3 roadmap
- [Touch navigation and gestures](architecture/touch-gestures.md) — reading areas, panel gestures, drag cancellation and regression checks
- [Relay and Viewer streaming modernization](architecture/relay-modernization.md) — Cloudflare deployment audit, latency, image quality, media relays, and opt-in NAT traversal
- [Viewer streaming redesign](architecture/viewer-streaming.md) — Source detail, responsive takeover, shared viewing, and managed service boundaries
- [Agent integration](architecture/agent-integration.md) — native, low-intrusion external Agents
- [Skill + CLI & orchestration](architecture/skill-cli-system.md) — self-contained Skills/Profiles/Suites, unified CLI, Worktrees, recursive delegation and multi-Host scheduling
- [Multi-source Project import, multi-level Worktree transfer & cross-Host workflows](architecture/project-worktree-workflows.md) — multi-folder / root-folder / GitHub Project import, recursive stacked sub-worktrees, Main → Worktree transfer with dirty-change carry & trusted bootstrap, Open-Beside cross-tree orchestration & inline approval, Cross-Host `CompositeProject` organization & remote scheduling UX, Push & Create PR Delivery Hub (3-minute TTL refresh), and CLI/Skill parity
- [Host extensions](architecture/host-extensions.md) — versioned Agent and Computer capabilities
- [Computer control](architecture/computer-control.md) — V2 cross-platform MIT native driver, 3-path media streaming, mobile gesture cursor, and Agent closed-loop control
- [Browser architecture](architecture/browser.md) — Host-managed Browser coordinator, Desktop bridge and headless CDP backends, `@eN` snapshots, batching, telemetry, and live human handoff
- [Spec architecture](architecture/spec.md) — lightweight generic + enhanced Spec workflow, Planning Boundary inline review, and global + project dual-mode storage
- [Conversation fork and context carry](architecture/fork-and-context-carry.md) — native fork matrix across built-in and ACP executors, context-carried fork fallback, right-click Copy Context foundation and dedicated UI rendering
- [History and full-stack search](architecture/history-and-search.md) — SQLite promoted indexes (schema v25) and external-content FTS5 hybrid search, zero-process streaming native session scanning and deduplication, multi-Host federation with offline fallback, three-actor authorization, and unified UI/CLI surfaces
- [Identifiers, references, directives, and protocol markers](architecture/identifiers-and-references.md) — unified `ramulus://` URI grammar, native & Ramulus session ID parsing, HostStore-verified entity chips, extensible `::directive{...}` registry, protocol envelope presentation, single-source export/TTS degradation, and AI output guidance
- [General-user usability, managed runtimes, and cross-platform remediation](architecture/usability-and-cross-platform.md) — Managed Runtime Layer (`bun`/`uv`/`rg`/`git`/`ffmpeg`), tri-platform packaging and OS built-ins, zero-friction multi-device and native Mobile push, general-purpose built-in engine, document pipeline, sandboxing, and consumer UX polish
- [Native capabilities](architecture/native-capabilities.md) — permissions, questions and plans per Agent

## Engineering

- [Toolchain](engineering/toolchain.md) — languages, runtimes, frameworks and pins
- [Internationalization](engineering/i18n.md) — `@ramulus/i18n` runtime, `"system"` locale negotiation, ICU plurals, UI switchers, cross-surface boundaries, and static gates
- [Verification](engineering/verification.md) — tests and UI verification
- [Releases and app updates](engineering/releases.md) — preview builds, tags, update reminders and recovery
- [Nightly builds and updates](engineering/nightly-builds.md) — regression checks, side-by-side installation and update isolation
- [Nightly recovery and evidence](engineering/nightly-recovery.md) — delivery checks, bounded retries and withdrawal
- [Publication review](engineering/publication.md)
- [Performance and experience audit](engineering/performance-audit.md) — sync correctness, interaction latency, rendering, memory and regression scenarios
- [Documentation](engineering/documentation.md) — conventions and bilingual parity policy for these docs
