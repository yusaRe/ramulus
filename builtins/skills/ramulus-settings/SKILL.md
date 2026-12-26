---
name: ramulus-settings
version: "1.1.0"
description: "Inspect or change Workbench appearance, wallpaper, typography, editing preferences and Agent session settings."
domain: core
---

# Workbench and conversation settings

Use the session-bound `"$RAMULUS_CLI_BIN"` and its current Host. Start with the user's requested object and scope. A question about settings calls for reads only.

## Workbench

1. Discover the key and supported values with `settings list --search background --json` or `settings describe appearance.backdrop --target current --json`. Use only the originating window. The target identifies the receiving window. `device` fields like mode and backdrop can affect other windows in the same storage partition. `window` fields like translucency preserve other windows' active values. `portable` follows the user's sync policy. Never infer window-only impact from `local_only`.
   A remote-only window can opt in to a single paired Host from Sync & data. The user reviews each remote change. If the target is missing, explain the connection or version requirement. Never switch Hosts, select an unrelated window, change the access switch or request credentials.
2. Read only relevant keys. Preview a requested change with `settings set appearance.backdrop=botanical --target current --dry-run --json`. Check the scope, system overrides and synchronization. If the impact exceeds the request, stop before writing.
3. Apply exactly the reviewed values with `settings set appearance.backdrop=botanical --target current --if-version <version> --json`. Use `settings reset <key>` for a factory default and `settings undo <commandId>` for the most recent reversible change. Verify the response and distinguish the saved value from the effective value.
4. For a new photo use only a user-selected image from this turn via `settings wallpaper set --attachment <id>`. The user confirms the image in the Workbench. Selecting `none` keeps the image on the device. Leave system transparency and other appearance slots unchanged unless requested.

For current values, pass one or more keys together, for example `settings get appearance.mode appearance.backdrop appearance.glass.dark --target current --json`. Use `settings list --target current --json` to discover available keys. A pending confirmation can block other commands on that window. Wait for its result before submitting another change.

Follow `operations` in `settings describe` and check `settings actions <kind> --json` for each action’s schema and access. An item may mix Agent and operator actions. Use `settings controls --group agent --json` for available executor IDs. Leave account, native software, system permission and synchronization choices with the user. A handoff means the user still needs to complete the step. If a Host returns `unsupported`, explain the version or platform requirement. When a preference is hidden by the current layout or system accessibility setting, report the stored and effective values without changing the overriding setting.

## Changes across domains

1. For a request combining ordinary preferences, workspace Library assignments and conversation effort or Fast, inspect `schema settings plan --json`. For the current conversation, set `session.agentId` from `RAMULUS_AGENT_ID`. Pipe the request as JSON to `settings plan --input - --json`.
2. Review `data.plan.request` for targets and values, `data.plan.revisions` and `data.impact` for resources. A successful preview leaves each `data.steps[].status` at `not_started`. No change has run. For a local change, `data.windowPreview.sync` of `local_only` keeps preferences local and `data.nativeSync` of `false` means Library Native Sync is off. Check both when applicable.
3. Pipe only the unchanged `data.plan` object as JSON to `settings apply-plan --input - --json`. Check each returned `data.steps[]` status and command ID. Report partial results separately. Check an unknown step using its command ID. Never recreate the plan to bypass a conflict or proceed after an unresolved effect.

## Agent configuration

- Read `agent config <agentId> --explain --json` and `executors models <executor> --json`. Use `agent resolve --workspace <id> --executor <executor> --json` to inspect preferences for a future launch. Match `--surface` to the launch path. Include `--from-agent` for a fork or to explain inheritance in a handoff, graph or delegation. Check the effective permission and reason.
- For a requested single-session edit, preview `agent configure <agentId> --fast off --dry-run --json`, then use the returned `--if-version` to commit. Report which effects apply on the next turn. If `observedTurn.model.effort` is null, the runtime has not confirmed that turn's effort through this interface. Report `stored.effort` separately. Changing executors is a separate action.
- For workspace role defaults use `agent workspace-defaults --workspace <id>` and preview a requested role change with `--profile <name> --dry-run`. Use the reviewed version for the actual change. Leave Host-wide defaults to the operator.
- For Library assignments, use ramulus-library. A saved assignment may differ from an existing session's adoption.

On exit 3 respect the authority boundary. Never open another target or use operator credentials. For `workbench_unavailable` (exit 4), the window did not return a read or preview. Reconnect the original window and review the values again. On conflict read the current values again. On exit 6 query `receipt get <commandId> --json` before considering a retry. Never claim a write succeeded solely because it was requested.
