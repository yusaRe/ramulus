# Skill + CLI capability injection, orchestration and multi-Host architecture

[简体中文](../../zh-CN/architecture/skill-cli-system.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md)

Ramulus injects capabilities into native external Agents and its built-in engine through a **Guidance-First, zero-install, zero-mutation Skill + CLI architecture** backed by **minimal hard-redline Host authorization**. It never silently mutates user repositories or global Agent home directories, and never makes MCP a prerequisite for Ramulus-owned capabilities.

## Design principles

1. **Zero-pollution `ramulus-env` built-in isolation alongside WYSIWYG Native Config Sync for user Library assets.** Ramulus's built-in system skills (`ramulus-env`), per-Agent subagent stagers, and CLI shims stay strictly isolated inside Host-private session directories (`<dataDir>/library/agents/<agentId>/...`) and are passed via each runtime's process-scoped flags or environment variables — never polluting user repos or global Agent homes. For the user's own **Library assets** (Skills, MCP servers, Instructions, Hooks, Subagents, and Plugin Bundles), **Host Native Config Sync** (`LibrarySettings.nativeSync.enabled: true`, `projectSync: true` by default) operates as a zero-friction, WYSIWYG local native config manager across all 21 built-in external Agents: automatically detecting installed executors, syncing global entries with rolling pre-write backups, ownership ledger, conflict protection (including Copy-mode `takeEdits` pull-back and `~/.agents/skills` deduplication), reversible Skill Hand Over (`Manage in Ramulus`) & `Put Back`, full-directory Skill storage (`scripts/`, `code.js`, binary assets), and Workspace/Project materialization that follows sibling Git Worktrees and hides managed files strictly via `<gitCommonDir>/info/exclude` (never modifying `.gitignore`). All Native Sync, Native Inventory, Plugin Bundle, Project Sync, Skill file store, and Library settings operations remain strictly operator-only (`403` for `Ramulus-Agent`).
2. **Native Skill discovery and fallback** — Native discovery lists each enabled general Skill. The model can load its full guide and references directly and use `ramulus-env` as a fallback index. Each short description adds context. Same-name user Library Skills take precedence and the optional `ramulus-skills` router stays independent.
3. **Differentiate launch surfaces through Guidance, not hidden Skills or capability walls.** Launch surfaces (`default`, `spec`, `orchestration`, `browser`, `computer`, `computer_live`, `companion`) share the same environment and skill-discovery foundation and differ only in concise scenario guidance and focus pointers. Adding a new Ramulus capability never requires capability-hiding toggles, `ELEVATED_CAPS` switches, or user installation steps.
4. **Minimal hard-redline interception under Host authority.** Loading a Skill grants zero permissions. Every operation runs through the `ramulus` CLI -> `@ramulus/client` -> Host HTTP/SSE API under a short-lived in-memory `Ramulus-Agent` session token whose live access is derived directly from the Agent record (`permissionMode: "read-only" | "ask" | "auto" | "full"`, `allowedPeerHostIds`, and optional `scopeFence`: `spec`) without a separate `agent_grants` table or `GrantPreset` layer. Host enforcement concentrates strictly on true security, isolation, governance, and anti-runaway boundaries while keeping default interactive workspace sessions (`ask` / `auto` / `full`) full-capability across everyday Ramulus domains so guidance and runtime authority stay aligned.
5. **Self-contained, portable packages.** Skills, Profiles, and Suites are clean, standalone, checksummed (`sha256`) plain-text packages that can be validated, exported, and imported offline.

## Self-contained package model

| **Package kind** | **Responsibility** | **Layout** |
| --- | --- | --- |
| **Skill** | Single reusable capability or workflow | `SKILL.md` (frontmatter + L1 guide) + optional `references/*.md` (L2 deep guides) |
| **Profile** | Reusable, self-contained single Agent **role** (standalone & Suite-composable) | `PROFILE.md` (`access`, `archetype`, `category`, `whenToUse`, `starters`, `preferHeterogeneousFrom`, `requiredHostTags`, `nativeSubagentEligible`, optional `executor`) + optional `references/*.md` + bundled `skills/` + optional `mcp.json` (env-var refs only) |
| **Suite** | Generalized **collaboration paradigm / orchestration topology** | `SUITE.md` (`category`, `whenToUse`, `starters`, `requiresProfiles`, `requiresSkills`) + `orchestration.yaml` (topology, delegation rules, `worktreePolicy`, acceptance gates) + optional suite-local `profiles/` overrides + shared `skills/` + `references/` + read-only `templates/` |

Read-only Suite `templates/` (such as starter `AGENTS.md` files) are strictly preview/copy artifacts for explicit human adoption; Ramulus never auto-writes them into a workspace.

## Guidance-First Environment Injection & `ramulus-env`

### Live `RamulusEnvContext` & 7 `GuidanceScenario` modes

Before resolving an Agent's adoption snapshot, `collectWorkspaceEnvContext` (`apps/host/src/application/agents/env-context.ts`) builds a pure `O(1)` in-RAM `RamulusEnvContext` snapshot (zero disk, Git subprocess, or network I/O): `hostName`, `projectName`, `projectWorkspaceCount`, `workspaceName`, `isGit`, `gitBranch`, `isWorktree`, `worktreeDepth`, `originWorkspaceName`, `baseRef`, `siblingWorktreeCount`, `activeSpecChangeCount`, `planCount`, `peerHostCount`, `activeTerminalCount`, `activeBrowserCount`, `activeComputerCount`, `browserReady`, `computerReady`, `computerLiveReady`, `boundBrowserSession`, and `boundComputerSession` (including `mode: "background" | "live"`).

All launch surfaces share the same skill-discovery foundation and tailor only the concise scenario guidance line (`GuidanceScenario` in `@ramulus/core` and `buildL0Bootstrap` in `@ramulus/profile`):

| `GuidanceScenario` | Launch surface | Scenario guidance focus |
| --- | --- | --- |
| **`default`** | Standard interactive Workbench sessions (`agent.create` without Suite/Profile) | Use native tools for code and single-tree Git. In writable Git workspaces, `worktree create` isolates parallel edits and `worktree transfer` moves a conversation. Read-only sessions get inspection guidance. |
| **`spec`** | Spec Q&A / inline review revision sessions (`spec.change.ask` / `spec.reviseWithAgent`) | Load `ramulus-spec` directly and honor the Planning Boundary (`allowCodeWrite=false`). |
| **`orchestration`** | Suite/Profile sessions, delegated child assignments (`launchLocalAssignment`), and `spec.task.dispatch` | Coordinate via `ramulus-orchestration`, isolate parallel writes with `ramulus-worktree` and submit findings via `ramulus agent report`. |
| **`browser`** | Browser Co-Pilot drawer sessions (`BrowserCoPilotDrawer.tsx`) | Keep page forms and in-page dialogs in the requested browser. Reuse a matching session for `snapshot`, `batch`, `console` and `network`. |
| **`computer`** | Computer Co-Pilot drawer sessions (`ComputerCoPilotDrawer.tsx`) | Use the web order below. Use background `ramulus-computer` for native apps, user browser windows and OS dialogs. Verify the result in the original tab. |
| **`computer_live`** | Opt-in Live Voice/Screen Co-Presence sessions (`mode: "live"`) | Start only on an explicit Go Live request. Continue only a verified active share bound to this task. Use `guide` for annotations and `act` for authorized actions. Yield immediately on physical preemption. |
| **`companion`** | Companion turns (`main`, `worker`, `delegate`) | Strictly follow the active role's `ramulus-companion-<role>` skill via `ramulus-env`, deliver `MEMORY.md` directly on session start/resume, and respect Companion role, strictly private memory, and grant boundaries |

Honor the requested browser, profile, window or tab. “Use Chrome” means the user’s actual Chrome window. Preserve the original context for signed-in tabs and unsaved forms. Otherwise try the built-in browser first (`--backend desktop_bridge` for a new session), then the user’s existing browser profile, and finally `--backend headless_cdp` when a clean session fits. `auto` can skip straight to headless and `--profile` selects a Ramulus profile. Explain unavailable targets and never silently substitute another. Hand off login and challenges in the original session.

### Progressive disclosure (L0–L3) & dual-router separation

- **L0 (350 estimated tokens by default, 700 for Companion Main):** Compact `## Ramulus Environment` capsule emitted by `buildL0Bootstrap()` summarizing live `RamulusEnvContext` facts, the active `GuidanceScenario`, an explicit read-only cue when `permissionMode === "read-only"`, active Profile/Suite team roster (`resolvedRosterSummary`: `Team (<suite>): role[archetype]=executor, ...`) + `--profile <role>` delegation directive (omitting `--executor`/`--model`/`--effort` so Host Capability Routing and user defaults apply), custom non-builtin skill names, and the `"$RAMULUS_CLI_BIN"` + exit-code-6 receipt recovery pointer. Companion Main uses the extra room for chat delivery, milestones, questions and background silence. Deterministic trimming keeps even large team rosters within the applicable budget.
- **L1 — Native Skill discovery and fallback**
  - `stageSystemSkillRouter` keeps full guides in `<skillsRoot>/ramulus-env/.skills/<name>/`. `stageLibrary` links each general guide into native roots and writes a copy where links are unsupported. Agents can reuse a content-addressed cache. The index description stays within 1024 UTF-8 bytes. An empty built-in selection removes the index. No system slash stubs are generated. `BuiltinSkillsPolicy` selects the global and session defaults. Dedicated surfaces retain their required domain Skill and Live also requires `ComputerSettings.live.enabled`. Companion stages only the active role’s private guide. Only an active `ramulus-genui` prompts the model to include one visual for charts, flows, multi-option comparisons or UI evidence. Simple replies stay brief.
  - `LibrarySettings.skillRouter` independently controls `ramulus-skills` routing for user Library, Profile and Suite guides and optional `disable-model-invocation: true` command stubs.
  - Codex, Claude Code, Gemini, OpenCode, Kilo, Copilot, Qoder and CodeBuddy use process-scoped Skill roots. Pi receives files via `--skill` and Oh My Pi receives directories via `--skill=`. Prompt-only ACP gets a short roster and a `.skills/<name>/SKILL.md` pointer at startup and after compaction. The retained `@ramulus/engine` uses `load_skill` on demand.
- **L2 (`references/*.md`):** Staged beside `SKILL.md` under `.skills/<name>/references/` and read on demand when detailed schemas, workflows, or checklists are needed.
- **L3 (CLI introspection):** `ramulus help <topic>`, `ramulus commands --json`, `ramulus schema <command> --json`, and `ramulus context --json`.

### Contributor contract: adding a new Ramulus capability (2 steps)

To expose any new Ramulus product capability or specialized workflow to Agents:

1. Write a self-contained guide in `builtins/skills/<feature>/SKILL.md`. Give it a short intent-based `description`, an exact CLI or API contract and optional `references/*.md`. Validate with `@ramulus/profile`.
2. **Optionally add 2–3 lines of scenario guidance** in `packages/profile/src/resolver.ts` (and pass `guidanceScenario` + `envContext` at the Host launch site) *only* if the capability introduces a dedicated UI launch surface.

Do **not** invent capability-hiding gates, `ELEVATED_CAPS` switches, synthetic permission workarounds, or user-side Skill install steps merely to control Agent awareness of a built-in feature.

### Built-in packages (`builtins/`)

All product-shipped packages live in the unified repository-root [`builtins/`](../../../builtins/README.md) directory (loaded by `@ramulus/profile` and staged into packaged Desktop/CLI `Contents/Resources/builtins/`):

- **18 built-in Skills** (`builtins/skills/`):
  - **15 general Ramulus Skills** (`BUILTIN_GENERAL_SKILL_SLUGS`, staged inside `ramulus-env` per `BuiltinSkillsPolicy`): `ramulus-browser`, `ramulus-computer`, `ramulus-computer-live` (opt-in Live Co-Presence; gated at runtime by `ComputerSettings.live.enabled`), `ramulus-core`, `ramulus-genui`, `ramulus-help`, `ramulus-history`, `ramulus-library`, `ramulus-settings`, `ramulus-orchestration`, `ramulus-plans`, `ramulus-spec`, `ramulus-video-studio`, `ramulus-workspace-ops`, and `ramulus-worktree`.
  - **3 role-disjoint Companion Skills** (staged only for the matching Companion turn role): `ramulus-companion-main`, `ramulus-companion-worker`, and `ramulus-companion-delegate`.
- **5 standalone built-in Profiles** (`builtins/profiles/`, 1:1 across all 5 `RoleArchetype`s covering everyday knowledge work and software engineering, each with `whenToUse` and `starters`): `coordinator`, `researcher`, `builder`, `reviewer`, and `writer`.
- **7 generalized paradigm built-in Suites** (`builtins/suites/`, organized across 4 `SuiteCategory` groups, composing 3–4 standalone Profiles per Suite by reference via `requiresProfiles` and built-in Skills via `requiresSkills` with zero suite-local profile clones and zero hardcoded `executor`/`model`/`effort`):
  - **`delivery`**: `goal-driven` (`hub-spoke`), `spec-driven` (`pipeline-dag`, `requiresSkills: [ramulus-spec]`), `parallel-fanout` (`worktree-fanout`), `pipeline` (`pipeline-dag`)
  - **`knowledge`**: `council` (`council`)
  - **`quality`**: `bakeoff` (`worktree-fanout`)
  - **`multi-host`**: `cross-host` (`cross-host-hybrid`)
- **9 L3 Help Topics** (`builtins/topics/`) and **1 compiled-in native MCP skill pack** (`builtins/native/ramulus-computer-mcp/`, embedded via Rust `include_str!` in `ramulus-computer-core`).

## Unified Agent authentication, permission modes & minimal hard-redline interception

`AgentAccessService` (`apps/host/src/application/agents/access.ts`) is the single authority for all Agent-initiated HTTP/CLI requests:

- **Transport header:** `Authorization: Ramulus-Agent <token>` (32-byte random base64url token, SHA-256 hashed in memory; never persisted in SQLite).
- **Lifecycle binding:** `AgentRuntime` invokes `onTurnStarted` (sliding TTL renewal) and `onSessionClosed` across every session exit path (`closeIdle`, `touchIdle`, pump exit, replacement, `closeAll`) to immediately revoke the live token.
- **Unified `PermissionMode` (`read-only | ask | auto | full`), `agentProjectScope`, & live-derived access:** Rather than maintaining a parallel `agent_grants` SQLite table or `GrantPreset` / capability matrix, `AgentAccessService` derives every Agent's effective `AgentPrincipal` directly from the live `Agent` record (`permissionMode`, `allowedPeerHostIds`, `scopeFence`, `workspaceId`, `parentId`/`spawnedByAgentId`) combined with the Host-wide `PermissionPrefs.agentProjectScope` (`"all_projects"` default / `smooth` / `unrestricted`, or `"current_project"` / `safe`). Updating `permissionMode` via `agent.configure` or `agentProjectScope` via Host permission settings takes effect immediately across Host API/CLI enforcement, SSE streams, and the shared `BrowserCoordinator`/`ComputerCoordinator` visibility helper. Writable unfenced Agents (and writable Companion Main turns with matching project/default grants) can execute non-destructive `project.create`/`rename`/`setGroupKey`/`setAvatar` and `workspace.*` operations on permitted non-personal Projects, while `project.delete` and mutating the `Personal` Project remain human-only.
- **Minimal hard-redline interception:** Host authorization enforces two crisp, non-negotiable redline classes:
  1. **Human-only approvals & control plane (always `403` / exit code `3` for `Ramulus-Agent`):** native permission/question answers (`agent.answer`), `schedule.setExecution`, Library Hook lifecycle (`add`/`update`/`target`/`targetBatch` for hooks, hook dry-run), `library.settings.update`, Host Native Sync / Native Inventory / Global Native Agent Files, MCP bundle install/delete, `project.delete`, Computer safety controls (`computer.handoff.resume`, `computer.emergencyStop`, `computer.settings.update`, clipboard/reconnect), Knowledge governance (`knowledge.source.{mount,update,unmount,promote}`, `promote-preview`, `knowledge.history.rollback`, `spec.change.archive`, `spec.change.updateStatus` to `approved`/`archived`, `spec.task.dispatch` on an unapproved Spec), and Host operator/admin surfaces (SecretVault, auth/profiles, software management, paired devices/invitations/connections/peers, doctor, CLI PATH install, backups/portability, drafts, user preferences, notifications, voice, usage/quotas, `hostfs` outside registered Workspaces, and unimported native history previews/sync/reindex).
  2. **Explicit isolation, scoping & anti-runaway fences:** Pinned Agent Mode (`RAMULUS_AGENT_TOKEN` pinned strictly to `RAMULUS_HOST_URL`), loopback / `0o600` UDS transport, session-bound token revocation, workspace and Git repo-family visibility (`allowedWorkspaceIds`, `allowedRepoCommonDirs`, `agentVisible` — honored across orchestration, files, and `ComputerCoordinator`), unified `read-only` enforcement (blocks all write routes/commands, terminals, worktrees, and subagent spawns on Host while mapping natively to read-only or strictest mode on every executor), internal domain fences when attached (`scopeFence`: `spec`, plus `ComputerSettings.safety` sensitive-app blocklist / password-field guard / rate limit), zero-trust cross-Host dispatch (`allowedPeerHostIds`), Companion untrusted-source / role-disjoint / cross-Companion isolation (`CompanionTokenPrincipal`), and child permission inheritance. The Host enforces `PERMISSION_MODE_RANK`, intersects peer lists and blocks delegation from stopped parents. Delegation depth, direct children and tree size have no fixed limits.
- **Child-PATH CLI shim & opt-in operator PATH install:** The Host creates `<dataDir>/bin/ramulus` and prepends it only to the spawned Agent child's `PATH`, alongside `RAMULUS_CLI_BIN`, `RAMULUS_HOST_URL`, `RAMULUS_AGENT_TOKEN`, `RAMULUS_AGENT_ID`, and `RAMULUS_SKILLS_DIR`. When an operator explicitly wants to run `ramulus` / `ramulus-computer` directly from any terminal or external Agent, Settings › System & Environment (or `ramulus host cli install`, strictly operator-only) installs managed direct shims into `~/.local/bin` (POSIX) or `%LOCALAPPDATA%\Ramulus\bin` (Windows) with conflict/shadow detection, zero shell-rc mutation, and clean removal.

## Unified CLI framework, 4-level Help & Pinned Agent Mode

`@ramulus/cli` routes every Host request through `@ramulus/client` (zero raw `fetch()` calls):

- **Declarative `CommandRegistry`** drives execution, `H0` root help, `H1` family help, `H2` subcommand help (with required capabilities & examples), `H3` topic guides (`ramulus help <topic>`), fuzzy typo suggestions, `ramulus commands --json`, `ramulus schema <cmd> --json`, and `zsh`/`bash`/`fish` completions.
- **Consistent output & canonical exit codes (`apps/cli/src/framework/envelope.ts`):** `--json` emits `{ ok, schemaVersion, command, hostId, dataEpoch, data, receipt?, error? }`. Canonical exit codes are:
  - `0`: success
  - `1`: general/internal runtime error
  - `2`: usage, argument, or schema validation error
  - `3`: authentication failure, authorization denial, or Pinned Agent Mode violation (never retry with different credentials)
  - `4`: Host/network error or resource not found (`404`)
  - `5`: conflict or rate-limit/quota/fence rejection (`409`/`429`, `busy`, `workspace_busy`, `command_conflict`, fenced/quota errors)
  - `6`: unknown outcome (`outcome_unknown` — verify via `ramulus receipt get <commandId> --json` before retrying)
  - *(Note: `ramulus computer` subcommands in `apps/cli/src/commands/computer.ts` follow the same canonical exit codes: `3` for auth/scope/sensitive/`computer_live_disabled` blocks, `5` for conflicts including `stale_frame_nack`, `stale_epoch`, `physical_preempt`, and bounded wait timeouts, and `6` for unknown outcomes.)*
- **Pinned Agent Mode:** When `RAMULUS_AGENT_TOKEN` is present, the CLI strictly pins to `RAMULUS_HOST_URL`, rejects `--host`, `--hosts`, `--all-hosts`, and operator-only commands with exit code `3`, and never reads local operator tokens or `hosts.sqlite`.
- **33 command families** (plus the operator-only `vault` CLI extension in `apps/cli/src/main.ts`) cover `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion`, `skills`, `profile`, `suite`, `project`, `workspace`, `worktree`, `git`, `agent`, `assignment`, `graph`, `computer`, `browser`, `genui`, `plan`, `run`, `terminal`, `library`, `executors`, `extensions`, `host` (including `capacity`, `recommend`, `peer`), `usage`, `companion`, `spec`, and `history`.

## Git Worktree engine & destination fence

`apps/host/src/workspace/worktree.ts` and `application/worktree.ts` provide safe Git worktree orchestration:

- **Zero-subprocess topology discovery:** Reads `.git` file/directory metadata to derive a deterministic 16-hex `repoKey` and `gitCommonDir`.
- **Stripped `GIT_*` execution:** Every Git subprocess runs with inherited `GIT_*` environment variables stripped so parent repo overrides never corrupt target worktrees.
- **Zero-side-effect conflict preview:** `worktree check-conflicts` runs `git merge-tree --write-tree` without modifying either working tree or index.
- **Two-phase operations & destination fence:** Mutating operations (`create`, `merge`, `sync`, `remove`, `workspace_create`) record a durable `worktree_operations` row (`pending` -> `completed` / `failed` / `unknown`). Unresolved `unknown` operations lock the target path until reconciled via `worktree.reconcile`.

## Capability-Driven Multi-Agent Orchestration & Capability Routing

Ramulus connects packages and multi-Agent execution through a 3-tier package stack paired with Host-authoritative **Capability Routing** (`Skill` → `Profile` → `Suite` → `Capability Routing`), designed around **User-Preference-First** resolution.

### 5 `RoleArchetype`s & User-Preference-First Invariants

1. **5 Role Archetypes (`packages/core/src/skills-meta.ts`):** Every role Profile declares an optional `archetype`: `planner` (decompose & coordinate), `scout` (read-only research, data analysis, planning & Spec authoring), `builder` (scoped/worktree implementation, debugging, UI checks & peer-Host runs), `critic` (independent verification, security/risk audit & grounding), or `chronicler` (writing, editing & documentation).
2. **Zero hidden overrides in built-ins:** Built-in Suites and Profiles never set `executor`, `model`, or `effort`. `CapabilitySlotBinding` defaults `model: null, effort: null, fallback: "inherit"` ("Follow Agent default").
3. **Single-Agent preservation:** When `<= 1` executor is ready, all 7 paradigm Suites remain runnable and preserve the user's selected `executor`, `model`, `effort`, `fast`, and `authBindingOverride` verbatim.
4. **Read-only smart recommendation:** `POST /api/library/routing/recommend` inspects ready executors from `host.executors.list()`, recommends only `executor` per `RoleArchetype` slot (enforcing `critic !== builder` whenever `>= 2` ready executors exist, and keeping `model: null, effort: null`), and preserves existing ready manual slot bindings unless `{ overwriteExisting: true }` is passed. Persistence requires the operator to submit `library.settings.update` (strictly blocked with `403 human_only` for `Ramulus-Agent` tokens).

### Deterministic 6-Level Execution Resolution Engine

`resolveExecutionWithRouting` (`apps/host/src/application/agents/execution-defaults.ts`) resolves every spawned Agent, delegated assignment, DAG node, and live Suite preview deterministically:

1. **`explicit`:** Explicit `requestedExecutor` from the caller.
2. **`suite-override`:** `LibrarySettings.capabilityRouting.suiteOverrides[suiteName][profile.name]` (also extracts model/effort-only overrides when `override.executor == null`).
3. **`profile`:** Explicit `profile.executor` pin (for custom user Profiles).
4. **`capability-slot`:** `LibrarySettings.capabilityRouting.slots[profile.archetype]`.
5. **`heterogeneous-review`:** When `preferHeterogeneousReview !== false`, avoids executors in `upstreamExecutorsByProfile` matching `profile.preferHeterogeneousFrom` (or upstream `builder` profiles when `archetype === "critic"`), selecting the first ready external executor by `EXECUTOR_DISPLAY_ORDER`.
6. **`inherited`:** Falls back to `parent.executor ?? fallbackExecutor`.

- **Readiness degradation:** Before accepting levels 2–4, `checkExecutorUsable` verifies `status === "ready" || status === "partial"` (locally via `executors.info`, or remotely via `peerCapacity` when available). Unusable executors (`needs-login`, `not-installed`, etc.) record `degradedReason` and either pick the first ready executor when `fallback === "any-ready"` (`routingSource = "degraded-fallback"`, clearing incompatible slot `model`/`effort`) or fall through when `fallback === "inherit"`.
- **Cross-executor `ComposerMemory` preference fallback:** When switching executors (`!sameExecutor`) without an explicit, suite-override, slot, or profile `model`/`effort`, the engine consults `userPreferences.data.composer` (`byWorkspace?.[workspaceId]?.byExecutor?.[rawExec]` → `executorDefaults?.[rawExec]` → `byExecutor?.[rawExec]`, validated against `readiness.models`) rather than leaking the parent's model or effort across incompatible CLIs.
- **DAG topological ordering & read-only profile defaults:** `OrchestrationService.applyDag` (`apps/host/src/application/agents/orchestration.ts`) topologically sorts nodes by `dependsOnKeys` before resolving execution so downstream nodes observe upstream resolved executors in `upstreamExecutorsByProfile` (including multi-instance roles such as parallel `builder` contenders in `bakeoff`). When spawning with a Profile whose `access === "read-only"` and no explicit permission mode was passed, `dispatch.ts` and `orchestration.ts` default the Agent to `permissionMode: "read-only"`.
- **Portable multi-source distribution:** Profiles and Suites share the same GitHub (`owner/repo`), Git URL, and local directory discovery/install flow as Skills (`POST /api/library/packages/probe`, `POST /api/library/packages/install`, `ramulus profile|suite install <source>`), automatically installing sibling referenced Profiles/Skills from the same source repo and supporting both reference-first and zero-dependency bundled export (`ramulus suite export <name> --out <dir> --bundle` / `POST /api/library/packages/export`).
- **Preview & CLI contracts:**
  - `GET /api/suites/:name/preview?workspaceId=...&parentExecutor=...` (`resolveSuitePreview`) resolves all Suite roles progressively with `allowUnresolved: true` (returning HTTP `200` with `ready: false` even when zero executors are ready) and is exposed via `HostClient.previewSuite` and `ramulus suite preview <name> [--workspace <wsId>] [--parent-executor <exec>] [--json]`.
  - `POST /api/library/routing/recommend` is exposed via `HostClient.recommendCapabilityRouting` and `ramulus library routing recommend [--apply] [--overwrite] [--json]`.
  - `ramulus library routing get [--json]` and `ramulus library routing set [--slot <archetype> | --suite <slug> --role <slug>] [--executor <id|none>] [--model <id|none>] [--effort <level|none>] [--fallback <inherit|any-ready>] [--enabled <true|false>] [--heterogeneous <true|false>] [--json]` inspect and update `LibrarySettings.capabilityRouting` (operator-only; blocked in Pinned Agent Mode with exit code `3`).

## Multi-level recursive orchestration & Graph queries

`OrchestrationService` (`apps/host/src/application/agents/orchestration.ts`) powers recursive collaboration:

- **DAG batch `assignment.apply`:** Validates acyclicity with `detectDagCycles`, enforces Suite `orchestration.yaml` delegation rules and `worktreePolicy`, and records durable `assignments`.
- **Reference-first `ContextBundle`:** Passes `objective`, `decisions`, `constraints`, `acceptanceCriteria` and structured `refs` (`file`, `commit`, `diff`, `report`, `agent`, `artifact`) instead of duplicating raw transcripts down the tree.
- **Auto-advancing DAG & explicit reports:** `agent.report` persists structured findings/artifacts and automatically injects upstream report refs into unblocked downstream assignments (respecting `requireExplicitReport` and `pending_gate` approvals).
- **Event-driven blocking wait:** `ramulus agent wait` streams Host SSE events with zero blind polling.
- **Graph & context APIs:** `graph tree`, `graph dag` (with `computeCriticalPath`, blockers and Suite acceptance gates), `graph lineage`, `graph impact`, `agent context`, and `agent search`.

## Multi-Host M:N & Zero-Trust Cross-Host Scheduling

- **Client-side aggregation (`HostDirectory`):** `buildCompositeProjects()` groups Projects across connected Hosts by `groupKey` (e.g., canonical repo URL) while preserving each Workspace's source-qualified identity (`hostId + dataEpoch + id`).
- **Host-to-Host zero-trust federation (`PeerHostManager`):** Reuses `@ramulus/client` and `@ramulus/relay-transport` with explicit operator-approved peer invitations (`LAN` / `Tailscale` / `Relay`), never granting transitive trust.
- **Capacity & scheduling recommendation:** `GET /api/capacity` reports live slot pressure (`hostUsed/hostLimit`, per-executor readiness, platform tags); `POST /api/scheduling/recommend` scores candidate Hosts across local and authorized peers.

## Workbench frontend rendering

`@ramulus/workbench-ui` surfaces the entire system natively across Desktop (`1440×900`), Tablet (`820×1180`) and Phone (`390×844`) in all 6 Light/Dark themes:

- **4 first-class concentric Thread cards** (`OrchestrationCards.tsx`): `delegation` (auto-batching parallel fan-outs, displaying archetype badge, heterogeneous review pill `heterogeneousWith`, and `is-warn` `degradedReason` pill), `agent_report` (collapsible findings & clickable artifact pills), `cross_question` (inline reply), and `worktree_op` (including honest `unknown` destination-fence recovery).
- **Standalone `graph:<coordinationId>` Tab (`GraphView.tsx` & `GraphInspector.tsx`):** Layered SVG Bézier topology canvas with critical path, blockers, Suite acceptance gates, node archetype dots, and toolbar archetype filter pills on desktop/tablet, degrading cleanly to a thumb-friendly hierarchy task list on mobile; `GraphInspector` shows `archetype`, `routingSource`, `routingReason`, `heterogeneousWith`, and `degradedReason`.
- **Sidebar & Right Inspector:** Worktree Family grouping, cross-tree supervisor/worker jump pills, interactive Worktree Switcher in `rctx`, Guided `.dlg.wiz` Worktree Wizard, and lazy-loaded Adopted Snapshot (`guidanceScenario` chip, `L0 ~N tokens`, separated user Library skills vs. compact `ramulus-env` built-in skills display). The runtime card shows permission mode, scope fences and allowed Peer Hosts.
- **Option A Library Information Architecture (`destinations/library.tsx` & `destinations/library/shared.tsx`):** 3 semantic groups covering 8 sections (defaulting to `suites`), with two-tier scoping (`Global default` + per-Workspace overrides), `By item` / `By agent` views, pause/resume, and opt-in Host Native Sync wizard/inventory/backups/conflicts (including optional `includeBuiltinSkills`, inline CLI-in-PATH prerequisite install, and legacy skill warnings):
  1. **Orchestration (`orchestration`):** `Suites` (`SuiteGallery` with dismissible 3-step `Skill`+`Profile`→`Suite` Concept Banner, category filter pills across `delivery`/`quality`/`knowledge`/`multi-host`, `.suite-flow-strip`, no blocking top EmptyState; `SuiteDetailSheet` fixed drawer / mobile `BottomSheet` with interactive `SuiteMiniTopology` SVG, live `SuitePreview` inline per-suite overrides, composed Profile & shared Skill deep-links, gates, copyable `templates/*.md`, and reference-first / bundled portable package export; guided `.dlg.wiz` `SuiteWizard` supporting reference-first Profile composition; multi-source `PackageInstallModal`), `Role Routing` (`CapabilityRoutingPage` with global toggle, "Recommend from installed Agents", "Reset to inherit", `preferHeterogeneousReview` switch, and 6 concentric archetype slot cards), and `Profiles` (13 generalized standalone built-in + custom Profiles, archetype filter pills, quick-start chat & `starters`, "Used by Suites" links, package export/install, guided `ProfileWizard`).
  2. **Capabilities (`capabilities`):** `Skills` (built-in `ramulus-env` catalog with master and per-skill global default toggles + optional user `ramulus-skills` router & slash stubs, "Used by Profiles / Suites" reverse-index pills, Market + GitHub/Git/Local install, update checker with local-edit guard, multi-file editor), `MCP servers` (MCP Router with on-demand search & sandboxed `run_code` Code Mode, health/tool toggles, OAuth 2.1/PKCE, Market + `.mcp.json` editor), and `Hooks` (all 6 events + dry-run tester).
  3. **Context (`context`):** `Instructions` (named sets, `linkedFile`, per-Agent addenda, Effective Preview) and `Agent files` (8 standard files + human-confirmed managed-block write).
- **NewAgent, Conversation Composer, Onboarding & Settings:** Compact `DraftOrchBar` + `DraftBuiltinSkillsChip` (`BuiltinSkillsPicker.tsx`, opening a Tier-4 Popover / mobile `BottomSheet` with a master toggle, categorized switches for all 15 general built-in skills, reset-to-default, one-click "Set as default" persisting to Host `LibrarySettings.builtinSkills`, and Library jump). In conversations, **+ → Built-in skills** opens the same picker and applies changes via `agent.configure`. The default suite appears as a sparkles icon and an explicit selection shows its name. Other controls include the 2-tab `SessionOrchStudio` (`Suites` | `Profiles` with inline live `SuitePreview` roster, policy chips, clickable `starters`, and auto-sync of read-only Profiles to `PermChip`, mobile `BottomSheet`) + `FormationStrip` (`36px` live `[archetype · role · ExecLogo]` strip with "Adjust roster" & "Pin for workspace") + `dispatchPeers` enabled for non-read-only drafts whenever delegation-capable Peer Hosts exist; `Onboarding` `ReadyStep` concentric routing card when `readyExecutorsCount >= 2` ("Adopt recommended routing" & "Explore Collaboration Suites", omitted when `<= 1`); `Settings › Permissions` 4-mode (`read-only` / `ask` / `auto` / `full`) 2×2 selector & per-surface/executor defaults; `Settings › Agents` deep-link card to Library › Role Routing; Plans multi-Host slot capacity strip; Settings › System & Environment CLI & Built-in Capabilities card; `⌘K` Command Palette quick jumps; and Settings › Host Peer Hosts management.
