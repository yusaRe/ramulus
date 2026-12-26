# @ramulus/cli

[简体中文](README.zh-CN.md)

## Manage settings, Library resources and conversations

Run `ramulus settings list --search wallpaper` for discovery, `ramulus settings targets --json` for connected windows and `ramulus settings describe appearance.backdrop --target <id>` for available choices. A window ID expires on disconnect. A Workbench Agent uses `current` for its originating turn. A CLI-created turn has no implicit window. Use a matching Host and Workbench with the `settings-v1` feature.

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

In **Sync & data → CLI and Agent access to settings**, a user can turn off local access or select one paired Host with `operate`. Pairing alone grants no window access. A remote selection lasts for this window, leaves the sync Host unchanged, and prompts here before each write. Remote requests support ordinary Agent-readable preferences and reviewed photos. Browser data, system and management operations stay local. Run the operator CLI on the selected Host.

| Connection | What to expect |
| --- | --- |
| Matching CLI, Host and Workbench | `settings list --target <id> --json` includes allowed current values and their compare tokens. Keep ordinary, browser and desktop edits in separate batches. |
| Older Host or Workbench without `settings-v1` | The command is unavailable or the window is absent. Update the missing component before retrying. |
| Reload, permission loss or Host restore | List targets again, check consent and preview against the new state. Never redirect a pending change to another window. |
| Agent outside the initiating turn | Use the original Workbench conversation. A background task cannot select another window. |

`settings get` reads each requested store once and preserves key order. A single store returns `data.version` as before. Mixed reads report versions and sync details under `data.groups` by store (`preferences`, `browser`, `desktop`). The stores can change independently. A failed group fails the entire read. Preview and apply writes separately for each store.

Device settings may affect other windows that share local storage. Window settings preserve the other windows' active values. A custom photo remains on the receiving device. Agents can only reference an image attached to this turn. The Host stages an operator file in memory for one transfer for up to a minute. Photo replacement and removal have no CLI undo.

Preview ordinary changes before committing. Distinguish `stored` from `effective` and check the scope on each row. A portable setting follows the user's sync policy. If sharing is active, an operator must explicitly allow it with `--allow-sync`. An Agent waits for confirmation in the originating window. Switching the backdrop to `none` preserves the photo. An operator can use `wallpaper clear` to remove it. Ordinary preference undo is limited to the last reversible change by the same actor in that connection, for five minutes. Previewing a reset shows the product default.

Use `settings manage` with typed JSON to select a preset, manage personal themes, set navigation order, edit shortcut bindings, open a specific settings item or review a preference import. A destination marked `workbench` requires the user to complete the action there. Use `settings backup export --secret-stdin --out <file>` for an encrypted Host backup. Provide the passphrase through standard input. Never include it in a command line.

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

If the original window loses a read or preview, the CLI reports `workbench_unavailable` (exit 4). Reconnect that window and review the values again. If a submitted change loses its acknowledgement (exit 6), use `receipt get <commandId> --json` to check the original command before retrying. For a combined plan, check each step separately.

Use `agent defaults forget --scope executor --executor codex --dry-run` to review learned choices across workspaces. This preserves explicit pins. Commit with `--if-version <revision>` after review.

Use `agent resolve --surface` to check one launch. `workbench` includes workspace defaults. `cli` reflects explicit CLI creation. For `delegate`, `graph`, `handoff` and `fork`, pass `--from-agent` to account for a visible source conversation. A fork requires a source. Add `--profile`, `--suite` and `--permission-mode` where supported. `plans` uses the scheduling preference. `plan-cli` exposes the safe CLI fallback. `import` defers the model to native history. Operator-only `companion` and `companion-worker` describe Host defaults without accessing a private conversation. For dependency-sensitive routing inspect the complete graph preview as well.

For a combined change, inspect `ramulus schema settings plan --json`. Supply `window` with a target and key/value items, `assignment` with a workspace, executor, entry IDs and enable flag, or `session` with an Agent ID and effort or Fast.

1. Run `ramulus settings plan --input request.json --json`. A successful preview reports `not_started` for each step in `data.steps`.
2. Check the targets in `data.plan.request` and the affected entries in `data.impact`. An Agent editing its own conversation can take `session.agentId` from `RAMULUS_AGENT_ID`. Review both sync effects when applicable. A `data.windowPreview.sync` value of `local_only` keeps preferences local. A `data.nativeSync` value of `false` means Library Native Sync is off.
3. Save only `data.plan` as `reviewed.json` and run `ramulus settings apply-plan --input reviewed.json --json`. Each group of up to 200 assignments has its own receipt. Reusing the reviewed file checks prior receipts before applying outstanding steps. Stop at a rejected or unresolved receipt.

For a larger operation, use `resources` in place of `assignment`. A plan accepts up to 2,000 entry IDs, splits them into groups of 200 and shows the affected names, target counts and revisions before applying. For example, `{"resources":{"action":"edit","entryIds":["lib-one","lib-two"],"change":{"kind":"group","value":"Design"}}}` changes grouping. Only an operator can edit bulk metadata. For removal use `action: "remove"` and omit `change`. A removal applies to the resource across its targets. Hooks require separate review.

Search visible entries with `library list --search <text>`. Run `library references <entryId>` to see declared dependencies, reverse references and assignment targets. References resolve by resource kind and name within the visible catalog. Use `library metadata <entryId> --input '{"group":"Design","note":null}' --if-revision <revision> --dry-run` to preview moving an entry and clearing its note. The `offHere` and `localOnly` flags require an operator.

Use one resource patch per update. For batches, inspect `schema library target-batch` and limit each request to 200 distinct entries. Keep each receipt. A target can pin a specific revision with `--pin` or follow the latest with `--pin 0`. The scoped preview excludes native file contents. Check `pinnedRevision`, `revision`, `head` and `adoptedRevision` independently. The comparison describes the session snapshot. Earlier sessions without a revision map report `unknown`. A Native Sync timestamp records a managed write. Runtime loading requires independent evidence.

Session configuration preserves unspecified fields. Use `default` for model, effort, role, Suite or built-in selection to clear the corresponding override. Check the returned effect flags for changes that wait for the next turn. An operator can preview Host defaults with `agent defaults set --scope executor --executor codex --model <id> --dry-run`, then pass the reviewed revision via `--if-version`. Account bindings, credentials, pools, software changes and global Library policy use their own operator commands. On exit 6 query the original receipt before considering another attempt.

### Review client and Host actions

`settings list` and `settings describe` link related management actions under `operations`. A single item can include both an Agent action and an operator action. Check each action before calling `settings manage`. Operators supply `--target <id>` and Agents use their current authorized window.

`settings actions [kind] --json` returns each action's input schema and operator boundary. Use `settings controls --group keys --target <id>` to inspect effective chords, overrides, conflicts and defaults. Use `settings controls --group agent` for the current Host's executor IDs. A `keys:<id>` or `agent:<id>` can also be passed as the item to the `open` action.

| Goal | Command or input for `settings manage --target <id> --input` |
| --- | --- |
| Software updates | Use `{"kind":"updates","action":"status"}` first. The separate `check`, `download` and `install` actions require local confirmation. Check the installed version after restarting. |
| Desktop startup, shortcut, update channel | `settings list --target <id> --group desktop`. Review registration in the receiving app. |
| Theme library | `{"kind":"theme-create","palette":"iris","name":"Winter"}`. Use `theme-export` for a share code and `theme-replace` to replace an existing theme while preserving its ID. |
| Keyboard and sidebar | `{"kind":"terminal-keys"}` lists permitted actions. Use `allow: null` for defaults. Use `{"kind":"sidebar","collection":"projects"}` for the current project order. Workspace collections require a project ID as `parent`. Conversation groups use `w:<workspaceId>` or `a:<parentId>`. |
| Sign-in | `{"kind":"account-status"}` reads the window's session state. `{"kind":"sign-in"}` opens the user sign-in dialog after confirmation. Check `account-status` again after completing or cancelling it. |
| Browser notifications | `{"kind":"push-enable"}` requests local permission and verifies the browser subscription. `{"kind":"push-test"}` asks you to confirm the recipient list. The result counts dispatched notifications. Check delivery on the devices separately. |
| Access | Read `sessions`, `identities`, `subscriptions`, `email` or `shares`. Use a window-local reference to request `revoke-session`, `unsubscribe` or `delete-share`. Current-session sign-out remains in the app. |
| Sync | `{"kind":"sync"}` checks the preferences anchor. `cloud-sync` reviews categories and direction. Nightly requires a successful pull before enabling uploads. Review `cloud-run` and `cloud-resolve` separately. For sharing, confirm in the window and supply `--allow-sync`. |
| System access | `{"kind":"permissions"}` reads current grants. The `permission`, `install-web`, `open` and `link` actions can return `persistence: handoff`. Complete the native step, then inspect `followUp`. |

A profile or account change invalidates previous references. Use `agent queue list <id>` before queue edits. The default view omits message text. `agent config <id> --explain` shows pending executor switches and adopted Library versions. `executors models` reports freshness when the Host supplies it. Use `executors diagnose <id>`, `executors references <id> --kind profile|credential|pool`, `executors login-status <sessionId>` or `executors login-cancel <sessionId>` for operator troubleshooting.

### Review account changes

Use `executors bindings resolve --workspace <workspaceId> --executor codex` to see the effective binding and the next inherited source. For a conversation use `agent identity`. `executors bindings set --input <file>`, `executors bindings remove <id>`, `executors pools update <id> --input <file>` and `executors pools remove <id>` accept `--dry-run`. Review affected workspaces, conversations, leases and fallback bindings. Replace `--dry-run` with `--if-version <version>` on the same request. A new review is required after a conflict. Legacy direct commands remain available.

For a native browser or device login, `executors login-start <executor> --method <methodId> [--profile <id>] --json` returns a tracking ID. Use `executors login <executor> --resume <sessionId>` in a private terminal to continue the same interaction. Keep URLs and codes private. Use `login-status` or `login-cancel` with that ID for a redacted state. If the first response is lost, use `executors login-status --executor <id> [--profile <id>]` to recover the pending session ID without starting a new login. A null result only means no pending session was found. Recheck the account after a Host restart.

### Review native Library writes

- Run `library global list` and `library global read <executor>` on the intended Host. For a file replacement use `library global write <executor> --file <path> --dry-run`. For the managed block use `library global block <executor> --dry-run`. Apply the identical request with `--if-version <version>` in place of `--dry-run`. A change to either the file or the reviewed block invalidates approval.
- For a project, use `library files block <workspace> --executor codex --file AGENTS.md --dry-run` and pass the reviewed version on commit. The Host checks its native file policy. Use `library assets` to locate commands, rules and missing exported variable references. `schema library asset` describes single-item edits.
- Inspect a Hook with `library show` before enabling its target. Supply the exact reviewed `--if-revision`. Restore an old script to a new revision before approving it. Never enable a Hook by guessing the current revision.
- Use `library package probe`, `package export`, `package import`, `plugin probe`, `skill preview`, `native import-batch` and `project import` for explicit source operations. For MCP use `library mcp market`, `project mcp-preview`, `mcp preinstall`, `mcp authorize` and `mcp cancel <entryId> --flow-id <flowId>`. A connector key is accepted only via `library connector key --input -`. Keep sign-in URLs private.

### Check identity, plugin updates and recovery

The following commands require the operator. Pass the Host's exact version back on a reviewed write.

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

- `library consumers` separates session captures from Companion bindings and eligible schedules. A disabled schedule can have an assignment. A deleted entry can still have recorded consumers. In an Agent session use the scoped `library effective` comparison.
- Preview installation with `library plugin import <source> --names <name> --dry-run`. For `on`, `off`, `update` and `rm`, check affected targets, local edits and Hook approvals. Older installations may lack a file baseline. Preserve local work before opting into `--replace-local` on a reviewed update or removal. A change to the files, source or targets requires a new review.
- Use `library mcp on <id> --here` or `--global` to resume just one scope. Without flags, `on` still clears both pauses. `off` defaults to global pause. Use `off --here` for this machine alone. A pending connector login keeps the previous assignments until authorization succeeds.
- Preview connector assignments with `library connector connect --input '{"targets":[],"companionTarget":"none"}' --dry-run`. Omitting targets selects Host defaults. An empty array adds no executor targets and keeps existing assignments. To replace only global targets, include `replaceGlobalTargets:true` and an explicit list of global targets. Companion assignment defaults to `host_shared`. Use `companion_scoped` with `companionId` for one Companion or `none` to skip binding. Omit `--dry-run` to start authorization. Use `library connector key --input -` for an API key supplied in private JSON on stdin.
- Check `library connector status` first. Use `library connector refresh gmail slack` for a new check. Reauthorize on `needs_auth`. A pending reconnect cannot be verified from the old account's status. Match the flow ID and entry ID. `library connector disconnect` keeps the disabled entry. Add `--remove-entry` only to remove it.
- Apply a tool selection with `--if-revision <revision>` in place of `--dry-run`. The local policy and cached inventory are separate. An unknown inventory stays unknown until an explicit `library mcp check <entryId>`. For either `library mcp` or `library connector` use `login-status <entryId> --flow-id <id>` or `cancel <entryId> --flow-id <id>`. Keep the authorization URL in the operator's session and sign in again if the server changes.
- `agent identity` reports the configured source, inheritance and current lease without acquiring a lease. Preview inheritance with `agent configure <agentId> --account-input default --dry-run`. Check the lease after switching. An exhausted pool requires recovery or another authorized selection.
- `agent config --explain` distinguishes the saved `stored.effort` from the effort observed for the indicated turn. If `observedTurn.model.effort` is null, check the native runtime before claiming that the turn used the saved value.
- For `executors switch-account` and `executors logout`, inspect `readback` in the binary's JSON. `observed` confirms the requested state. A mismatch exits with code 1. For `unknown` or an absent field on older Hosts, check the native client before retrying. Refresh the executor probe after an external account change. A pinned account must match the active identity.
- Import preview parses the file without creating sessions. For a backup, provide the passphrase on stdin to verify the archive and inspect the affected data. Without the passphrase only the file size and mode are available. Replace `--dry-run` with `--if-version <version>` and supply the same archive, mode and passphrase to restore. Verify the resulting data before repeating an interrupted restore.

## Continue a session

Run `ramulus agent compact [agentId] [--instructions <text>]` to compact context. The target defaults to `RAMULUS_AGENT_ID`. A running Agent receives a queued receipt. To continue after compaction, queue one next step with `ramulus agent send <agentId> --mode queue --text "<next step>"`, check both receipts and end the current turn. An idle Agent compacts immediately. To continue in a new session, use `ramulus agent handoff --workspace <workspaceId> --summary "<goal and next step>"` without `--target`.

## Start with a summary

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` shows up to ten worktrees in one repository on the selected Host. The time filter uses workspace creation and unarchived Agent updates, retaining active work and pending attention. Use `--workspace branch:main` with `agent list` or `worktree ps` for a unique match. Choose a remote workspace explicitly.

Use text for quick checks and `--full` for details. Scripts keep the original `--json` result by default. Commands advertising `summaryVersion: 2` support `--json --output-version 2` or the process variable `RAMULUS_CLI_OUTPUT_VERSION=2`. Check for `viewVersion: 2` before consuming a summary. Check `total`, `truncated` and `omittedAttention` on summary lists. Use `--full --json` for all fields and the original list scope when no limit was specified. Files, patches and exports retain their original format.

Keep the original command ID after a write. Never repeat a write to change its output format. See [following a task](../../docs/site/en/guides/orchestration.md) for the different IDs.

Use `ramulus worktree link <workspaceId> --agent <agentId>` to associate a session with another checkout of the same project and repository. Use `ramulus worktree link <workspaceId> --clear` to remove the link. The session keeps its working directory.

### Compatibility notes

Use `ramulus commands agent --json` to check available views. In a bound session, `ramulus agent delegate "Review the changes" --permission-mode read-only --wait` inherits the workspace and parent. Pass `--executor` when there is no parent. If a Suite requires a role, include `--profile`. Inline waiting requires a version that advertises it. For scripts, `--output-version 1` overrides a process-wide summary preference. Use `-q` for IDs on supported lists. Check the scope before using those IDs in a pipeline.

In a bound Agent session, asynchronous `agent delegate` and `assignment apply` request a parent turn when reports arrive. Use `--no-wake` for a report card only, or `--wait` to read results inline without requesting another turn. A later `assignment wait` observes the task and leaves the original choice unchanged. Older Hosts may ignore the request. Check the assignment before relying on automatic follow-up.

For same-Host launches, omit `--permission-mode` on `agent create` or `agent delegate`, or omit both `permissionMode` and `permission` on an `assignment apply` node, to use the target workspace’s saved defaults. The Cautious, Smooth daily and Full autopilot presets start at `ask`, `auto` and `full` respectively. Explicit `auto` remains a choice. Caller limits, read-only roles, Host policy and native support still apply. An outstanding Full access confirmation reduces an implicit request to `ask` or a supported lower mode. Cross-Host delegation retains its capped `auto` fallback.

Older CLIs that send `auto` explicitly keep that behavior. Older Hosts can reject an omitted creation mode or default delegated and batch work to `auto`. Specify a supported mode for mixed versions. The CLI does not retry a rejection with a different mode.

Unknown options now fail with exit code 2. Use `library target --global` to request a global change outside a bound workspace. Give `agent reports` one ID per invocation or use a coordination filter. Read `skills get <name>` for the entry alone, `--ref <file.md>` for a specific reference or `--full` for the complete guide.

`ramulus context` and `ramulus agent context` show the current delegation depth. Use `ramulus graph tree --full` for the full tree. Its `--depth` option limits only the layers shown in that query.

Run `ramulus host status --json` to observe the local service. For a safe zero-interruption restart while Agents are active, run `ramulus host restart --when-idle` (or `--cancel-deferred` to cancel). For an immediate reviewed service change, run `ramulus host review <start|stop|restart>` and inspect the target. Confirm it with `ramulus host apply <review-id>`. Query progress or recover a lost acknowledgement with `ramulus host original <review-id> --json`.

These commands use the local product home's supervisor. They can inspect a separately started Host and change only an instance the supervisor owns. Explicit stop keeps automatic Desktop startup suppressed across application restarts.

The Ramulus CLI uses the Client SDK for Host operations.

| Command from the repository    | Result                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `pnpm ramulus status [--json]` | Show the selected Host and its authorized data. JSON includes the workspace IDs. |
| `pnpm ramulus agents`          | List executors and their readiness on the selected Host.                         |
| `pnpm ramulus projects`        | Show the selected Host's Project, Workspace and Agent tree.                      |
| `pnpm ramulus extensions`      | Show the selected Host's registered extensions and readiness.                    |
| `pnpm ramulus host pair`       | Generate a one-time link for a Web/H5 browser on the local Host.                 |
| `pnpm ramulus voice status`    | Show the Host's speech provider, active model, and vocabulary count.              |
| `pnpm ramulus voice terms`     | List or maintain the Host speech vocabulary.                                    |

For the local Host, set `RAMULUS_HOST_URL` to its loopback HTTP or HTTPS origin when using a custom port. Set `RAMULUS_HOME` (`~/.ramulus` by default) to the same home as the Host so the CLI can read its local token.

Nightly builds use the separate `ramulus-nightly` command, the `~/.ramulus-nightly` product home, its own `spaces/` directory and loopback port `24784`. Set `RAMULUS_HOME` to the same product home when invoking the Host and CLI so they share the local token and service state. The installed Computer command is `ramulus-computer-nightly`; its bundled executable remains `ramulus-computer`. Stable and Beta continue to use `ramulus` and `4317` and install `ramulus-computer`.

## Voice vocabulary

Use `ramulus voice terms` to inspect the vocabulary used by the selected Host. Add, remove, clear, or restore terms with `ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]`, `ramulus voice terms remove <term>`, `ramulus voice terms clear`, and `ramulus voice terms reset`. Repeat `--alias` or separate misheard phrases with commas. For example, `ramulus voice terms add WebSocket --alias "web sock" --alias "web sockets"` maps both phrases to `WebSocket`. These commands are operator-only. Pinned Agent Mode cannot read or modify Host voice settings. The vocabulary is consumed by Host speech recognition and normalization before the transcript is delivered to an Agent.

## Scheduled Plans

Use `ramulus plan forecast --workspace <id> --cadence daily --hour 9 --timezone Asia/Singapore` to preview the next three runs. The supported cadences are `hourly`, `daily`, `weekdays` and `weekly`. Use `ramulus plan run <id>` to trigger an enabled Plan immediately.

For a new Agent, `ramulus plan create` defaults to the first supported permission mode in the order `auto`, `ask`, `read-only`. Use `--permission-mode` to choose an explicit mode. Full access always requires an explicit choice. A Plan targeting an existing Agent uses that Agent's settings.

## Companion avatars

Use `ramulus companion avatar catalog` for species, colors and accessories. `avatar create look.rmcompanion --source picture.jpg` builds a local pack with subject isolation by default. Select `--frame blend` for soft edges. Use `--species otter` instead of a source for a native character. `avatar generate candidates --source look.rmcompanion` makes four local versions in a new directory. Use `avatar inspect <file> --json` to validate one without contacting a Host. Run `avatar create --help` for pupil, subject, framing and motion options.

On the owning Host, an operator or writable Companion Main turn can run `avatar optimize --frame blend --no-apply` to preview a metadata change. Replace `--no-apply` with `--backup before.rmcompanion` to save a fresh backup and apply. Verify with `avatar inspect --json`, and restore with `avatar import before.rmcompanion`. Operators can pass `--companion <id>` to target a specific Companion. The import command with `--no-apply` still uploads custom assets.

## Connect to another Host

`ramulus host capacity` shows the active count and any queued work. `ramulus host recommend` reports estimated scheduling headroom. The Host uses these estimates to rank candidates and can dispatch more tasks even when headroom reaches zero. Scripts can read the numeric fields with `--json`.

For a paired Host, pass an absolute path in the target system’s format. For example, `ramulus workspace locate 'D:\Work Trees\demo' --host studio` sends the Windows path unchanged from a macOS or Linux CLI. This also works for UNC shares. Relative paths still resolve from the local CLI working directory.

Desktop and the operator CLI use the paired connections owned by the local Host service. A Host paired in Desktop is available in `ramulus host list`. Use its alias or Host ID with `--host`.

1. On the Host machine, run `ramulus host invite` with exactly one access scope flag. Use `--full-access` for all workspaces and Host files, `--all-workspaces` for all current and future workspaces, or repeat `--workspace <id>` for specific workspaces. Pass `--capability` for each allowed action. The `register` capability requires `--full-access`. Repeat `--dispatch-workspace <id>` to allow delegated Agent runs in specific workspaces within the grant, with the `run` capability. Pass `--relay` to allow the Host's configured Relay.
2. Send the invitation to the receiving device through a private channel. On that device, run `ramulus host add studio --invite-stdin < invitation.txt`. You can also pipe it from a trusted secret manager. Pass `--name <device-name>` to identify this device in the Host's authorization list.
3. The pairing preview includes the short fingerprint shown in the Workbench and the full SHA-256 fingerprint. Review the Host identity and public key fingerprint, workspaces, permissions and connection paths. Confirm with `ramulus host add --confirm <review-id>`. If confirmation is interrupted, repeat it with the same review ID. Use `ramulus host list` to recover the original review details and ID.
4. Run `ramulus host use studio` to select the paired Host for subsequent commands. The default route policy tries LAN, Tailscale and Relay in order where authorized. To choose a specific route, use `ramulus host use studio --route <lan|tailscale|relay>`. Use `--route auto` to restore automatic selection. Pass `--host local` or `--host studio` to override selection for one command, or run `ramulus host use local` to restore the default.

`ramulus host list [--json]` shows saved connections and pending reviews on this device. `ramulus host forget studio` removes the local record and returns the default selection to the local Host if needed. To end the device's Host authorization, run `ramulus host devices [--json]` on the original Host machine, then `ramulus host revoke <grant-id>`. Device authorization and local service commands always operate on the local Host.

The local Host stores the original pairing request and completed credentials in its encrypted vault. The CLI keeps only its default Host ID in its local preferences. Use `ramulus host device-permissions <id> --capability <cap>` on the issuing Host to update the capability list, or `--clear-dispatch` to remove Agent dispatch from the existing grant. Invite output contains a one-time secret. [Host device access](../host/README.md#device-access)

For a paired Host authorized for Agent delegation, create a local coordinator with `ramulus agent create --profile coordinator --allow-peer <host-id>` and the usual workspace, executor and prompt. The Agent can use `ramulus agent delegate --target-host <host-id> --workspace <workspace-id>` with its task objective and title.

On the computer running the Host, use `ramulus host devices --json` to find the paired device. `ramulus host device-permissions <id> --host-maintenance on` enables [Web maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance) for a full-scope administrator. Use `off` to remove it. The flag alone preserves the existing capabilities. Update older Hosts locally before using this option.

## Computer input

Run `ramulus computer targets --json`, verify the app and window ID, then use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json`. Use the returned ID for inspection, handoff and cleanup. A missing target is an error, not permission to use the primary screen.

Operators and paired devices with `computer.control` acquire control for one target with `ramulus computer control take <target> --json`. Pass the returned `sessionId` and `id` to raw input commands, for example `ramulus computer type <sessionId> --lease-id <id> --text "Hello"`. Release control with `ramulus computer control release <sessionId> --lease-id <id>`. Agents can continue to use raw input commands without a lease ID, with acquisition subject to their Host grant.

Linux background input depends on the target application's supported input route. Use `ramulus terminal` for shell commands when a terminal emulator refuses background GUI input.

## Screen recording

On macOS, check `ramulus computer status --json` for `data.capabilities.targetedRecording`. Choose the exact ID from `ramulus computer targets --json` or use an existing session. Targets include `primary`, `display:<id>` for another connected display, and `window:<id>`.

```sh
ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json
ramulus computer record stop <sessionId> --json
```

Replace `display:2` with the selected ID and stop with the start result's `data.sessionId`. Use the stop result's `data.path` for the finalized video. Defaults are 30 FPS, `standard` quality and `h264`. Try `--fps 120 --quality high --codec hevc` for a high-refresh source with HEVC playback support. Check `data.video.averageFps` for measured cadence. Static content generates fewer frames.

## Manage Agent software, accounts and Host Vault

Agent software and account/vault commands work on `--host local` (via the loopback `Ramulus-Host` operator token) and on paired remote Hosts whose device grant includes `manage_software` or `manage_auth`.

- `pnpm ramulus agents` / `pnpm ramulus agents refresh [executor]`: list or re-probe executors and their native provenance/auth status. A targeted refresh uses the SDK timeout and reports a failed native probe as a command failure.
- `pnpm ramulus agents software`: inspect installation provenance, installed vs latest version, and active software phase.
- `pnpm ramulus agents check [executor]`: check official releases for one executor or all executors in batch.
- `pnpm ramulus agents install <executor> [version]` / `update [executor] [version]` / `rollback <executor> [version]` / `uninstall <executor>` / `cancel <executor>`: run native-global-first or managed software lifecycle actions.
- `pnpm ramulus agents accounts [executor] [--json]` / `login <executor> [--method <id>] [--profile <id>] [--secret-stdin]` / `logout <executor> [provider]` / `profiles [executor]`: inspect accounts & rate limits, start unified login flows, sign out, or list isolated profiles.
- `pnpm ramulus agents custom-list [--json]` / `custom-add <id> --command <cmd> [--name <name>] [--args ...] [--env K=V] [--icon <slug>] [--isolate-home]` / `custom-test <command> [--args ...]` / `custom-remove <id>`: register, live-test (`initialize` handshake), list, or remove Custom ACP executors on the selected Host.
- `pnpm ramulus agents registry [query] [--refresh] [--json]` / `registry-install <registryId> [--channel binary|npx|uvx] [--id <customId>] [--overwrite]`: browse the official ACP Registry catalog and install verified binary, `npx`, or `uvx` ACP Agents in one command.
- `pnpm ramulus vault status|list|add --label <name> --provider <provider> --secret-stdin|verify <id>|remove <id> [--force]`: inspect SecretVault protection level and local discovered AI services, add secrets safely via stdin, verify stored credentials live, or remove credentials (with 409 reference protection unless `--force`; plaintext secrets are never printed).

With `--json`, vault and executor software commands return structured results. Pass credentials through `--secret-stdin`. Use `executors refresh <executor>` for a single probe and `executors update <executor> --when-idle` to queue one update. Failed runtime installation, MCP pre-installation, ACP handshake and profile import preview return a nonzero exit status.

Use `pnpm ramulus agents login <executor> --method magpie_gateway` with `kilo`, `factory-droid` or `minimax-code`. The default is `http://127.0.0.1:3425/v1` on the selected Host. Override it with `--base-url` for another loopback listener. With this method, `--secret-stdin` supplies a gateway key for Kilo or the Factory account key for Droid. Droid and MiniMax require a keyless local gateway. Run `pnpm ramulus agents refresh <executor>` to reload the catalog. A saved gateway can still require `droid` sign-in. Use `pnpm ramulus agents logout <executor> magpie` to disconnect the default gateway and retain both the native login and the Vault entry.

## WYSIWYG Native Library management

Operators can preview a file edit with `library skill write <entryId> --path <relative> --file <path|-> --dry-run` or `library skill delete-file <entryId> --path <relative> --dry-run`. Review the current `hash`, then replace `--dry-run` with `--hash <hash>` to overwrite or delete. Omit both options to create a missing file. A conflict requires a fresh review. Older Hosts without the review endpoint cannot apply these commands. Skill, Profile and Suite imports check the same package snapshot as validation.

Operators can manage local native agent configurations directly through `ramulus library`:

- **MCP servers & Router**: `ramulus library mcp add <name> (--url <url> | --command <cmd> [--args '...']) [--agents claude,codex] [--local-only] [--direct]`, `mcp show <name>`, `mcp off <name> [--here]`, `mcp on <name>`, `mcp local <name> [--clear]`, `mcp here <name> (--command <cmd> | --clear)`, `mcp router [--on|--off|--connect|--code-mode|--all-tools]`.
- **Skills**: `ramulus library skill hand-over (--all | <name> --executor <exec|shared-agents>)`, `skill rm-gone`, `skill where [agents|shared]`, `skill how [link|copy]`, `skill auto-update [on|off]`, `remove <id> [--put-back]`.
- **Instructions, Plugins & Projects**: `ramulus library instructions set <setId>`, `plugin list|import <source>|on <name>|off <name>|update <name>|rm <name>`, `project list|export <workspaceId>|apply <workspaceId> --file <bundle.json>`.

## History and full-text search

The `history` command family (`src/commands/history.ts`) provides pure-Ramulus read-only browsing, full-text FTS5 search, transcript inspection, redacted export, and search index maintenance over `@ramulus/client`:

- `ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history search <query> [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux | --no-aux] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history show <sessionKey-or-agentId> [--turn <n> | --before-turn <n>] [--limit <n>] [--json]`
- `ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]`
- `ramulus history status [--json]` and `ramulus history reindex [--target all|ramulus] [--json]` (`reindex` is operator-only and rejected with exit code `3` in Pinned Agent Mode; `status` is also enforced by the Host's Agent access boundaries).
- `ramulus agent search <query>` also supports `--archived`, `--messages` / `--content`, `--file <path>`, `--after <t>`, and `--before <t>` via the same Host FTS5 search engine.

## Unified CLI, 4-level Help & Pinned Agent Mode

Every CLI command is registered in the declarative `CommandRegistry` (`src/framework/registry.ts`) and communicates exclusively through `@ramulus/client` (zero raw `fetch()` calls).

Command families are declared in `src/command-groups.ts`. The CLI loads the requested group's handlers on demand. Root help and completions use the family metadata, and the unfiltered command catalog loads all groups.

- **4-level Help & introspection:** `ramulus --help` (`H0`), `ramulus <family> --help` (`H1`), `ramulus <family> <subcommand> --help` (`H2`), `ramulus help <topic>` (`H3`), `ramulus commands --json`, `ramulus schema <command> --json`, and `ramulus completion <zsh|bash|fish>`.
- **JSON envelope & deterministic exit codes:** `--json` emits `{ ok: true, schemaVersion: 1, command, hostId, dataEpoch, data, receipt? }` on success and `{ ok: false, schemaVersion: 1, command, error }` on error. Exit codes (`src/framework/envelope.ts`): `0` success, `1` error, `2` usage/validation, `3` auth/forbidden/pinned-mode violation, `4` not found, `5` conflict/busy/rate-limited/wait-timeout, `6` `outcome_unknown` (inspect `ramulus receipt get <commandId> --json` before retrying).
- **Locale behavior (`src/i18n.ts`):** Human-facing terminal output localizes to English (`en`, default) or Simplified Chinese (`zh-CN`) from `RAMULUS_LOCALE`, `LC_ALL`, `LC_MESSAGES`, and `LANG`. `--json`, `--quiet`, machine envelopes, error codes, exit codes, and command/flag syntax remain strictly English and deterministic regardless of locale.
- **Pinned Agent Mode.** The CLI binds to the issuing Host using its scoped Agent credential. A remote `--host`, `--hosts`, `--all-hosts` or operator-only command returns exit code `3`. Authorized delegation goes through the issuing Host.
- **Command families** include `settings`, `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion`, `skills`, `profile`, `suite`, `project` (alias `projects`), `workspace`, `worktree`, `git`, `agent`, `assignment`, `graph`, `computer`, `browser`, `genui`, `plan`, `run`, `terminal`, `library`, `executors` (alias `agents`), `extensions`, `cloud`, `host` (`capacity`, `recommend`, `peer`, `pair`, `invite`, `add`, `devices`, service controls), `usage`, `voice`, `companion`, `spec`, and `history`, plus the `vault` extension (`src/commands/auth-vault-software.ts`, alongside `agents`/`executors` software and account subcommands).

`ramulus agent wait` recognizes completed native subagents (`done`) and idle top-level Agents. It checks the snapshot first and opens an event stream only while the requested condition is outstanding.

- Entry: `src/main.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/host-service`, `@ramulus/i18n`, `@ramulus/profile`

[Skill + CLI architecture](../../docs/en/architecture/skill-cli-system.md) · [History and full-stack search](../../docs/en/architecture/history-and-search.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Video Studio

Run `ramulus computer studio --workspace <id> --input request.json --json`. Inspect the request shape offline with `ramulus schema computer studio --json`. Use `{"action":"get","id":"<project-id>"}` for a known project. Use `list` only when project discovery is needed. Use `import` with a workspace-relative screen path or `scan` to process completed manifests under `Video Studio/Inbox`. The [Studio skill](../../builtins/skills/ramulus-video-studio/SKILL.md) includes edit and batch examples. Rendering requires FFmpeg and FFprobe on the Host PATH. A processing response means that the job was queued. Read the final status and warnings before using the file.

For `get` and `list`, `--workspace` also accepts `current` or a unique `branch:<name>`. Use the assigned workspace or an exact workspace ID for writes. Text shows a summary by default. When the schema advertises `summaryVersion: 2`, use `--json --output-version 2` for status checks. `list` returns `data.items` with `scope`, `total`, `truncated` and `omittedAttention`. It shows up to ten projects by default, prioritizing failed projects and those awaiting review. Only `list` accepts `--limit`. Other actions return `data.projects` with status, duration, counts and available outputs. `scan` retains all newly imported IDs and `data.scan` counts. Plain `--json` preserves full data by default. Always use `get` with `--full --json` before editing to retrieve takes, speech and the complete timeline even when `RAMULUS_CLI_OUTPUT_VERSION=2`.

Specify the action only in `--input`. Extra positional arguments and repeated `--input`, `--workspace`, `--host` or `--limit` options fail before contacting the Host. Summaries show export paths only for `complete` or `review` projects. A full read may still contain an earlier export during a new analysis. Check the current status and revision before sharing a file.

Use Studio for requested edits and explicit Studio assignments. Read-only Agents may inspect projects. Writable workspace Agents can import, analyze, save and render authorized media. Recording controls require a local operator. Agents cannot set `agentId`. Companion and Spec-fenced sessions cannot call Studio.
