---
name: ramulus-library
version: "1.2.0"
description: "Create and manage Skills and Profiles. Validate, assign, import or export Library packages and Suites."
domain: library
---

# Ramulus Library

Use the session-bound `"$RAMULUS_CLI_BIN"` on the current Host for Library operations. Use its `--help` for the installed command surface. Respect the Host's permission and scope checks.

## Create from a description

For a clear request to create a reusable resource, write it to Library in the same turn. A request for ideas, an example or a draft alone does not authorize a save.

1. Follow the requested kind. Otherwise choose a **Skill** for a repeatable task, a **Profile** for a single role, or a **Suite** for a team. Infer ordinary defaults, choose a concise unique slug and use the user's language for the description. Ask only about missing decisions that materially affect the outcome.
2. Read [Creation recipes](references/create.md). Check the inventory for conflicts. Turn the description into concrete instructions with boundaries, expected output and verification. For a Suite include the roles, entry point and handoffs. Never run the described workflow as part of creating it.
3. Submit one bare resource object via `"$RAMULUS_CLI_BIN" library add --input - --command-id <unique-id> --json`. Leave it unassigned. Do not change projects, native files, settings, credentials or existing entries. Assign only as a distinct, explicitly requested action.
4. Confirm the accepted receipt and verify the returned entry ID and kind in Library. On an uncertain result check `receipt get <command-id> --json` before retrying. Report the saved name and where to use it, or the specific failure. Never report a draft or a started chat as a saved resource.

## Manage existing entries

Resolve the exact entry and Host before changes. Use `library list --search <text>` for ID, name, group or note, and `library references <entryId>` for dependencies and reverse references before renaming or removing a resource. Use `library metadata` to edit a reviewed group or note. Use `library list --kind <kind> --json` and `library effective --workspace <wsId> --executor <exec> --json`. State the scope before modifying assignments. Native Sync can write files on assignment. Hook approvals, credential access and Native Sync settings remain operator decisions.

| Operation | Arguments after the CLI binary |
| --- | --- |
| Assign or disable | `library target <entryId> --executor <exec> --workspace <wsId> [--disable]` |
| Restore inheritance | `library target <entryId> --executor <exec> --workspace <wsId> --inherit` |
| Change the global default | Replace `--workspace <wsId>` with `--global` only when requested |
| Pause or resume | `library pause <entryId>` or `library resume <entryId>` |
| Remove | `library remove <entryId> [--put-back]` |
| Read a Skill | `skills get <name> [--ref <file.md>]` |
| Check Suite routing | `suite preview <name> --workspace <wsId>` |

With the originating Agent and workspace bound, `library effective --json` defaults to this session's executor. For a read in that workspace, `--workspace current` is supported. Use the exact workspace ID for writes. If authentication or Native Sync needs attention, name the affected item and let the operator review it. Never supply an approval revision for a Hook, share sign-in links or request credential values. Suites are selected at launch. Do not assign them as individual resources. Verify changes against the Library and the affected target. Use `library effective --workspace <wsId> --executor <exec> --compare-agent <agentId> --json` to compare scoped assignments and the recorded adoption. Use `adoptedRevision` and `comparison` for the frozen assignment. Older sessions can return `unknown`. A native write timestamp confirms delivery to a managed file. Name matches and file writes cannot prove which version a running native process has loaded. On older Hosts use `agent context <agentId> --json` for adoption alone. For edits inspect `library show <entryId>`, preview `library update <entryId> --if-revision <n> --input - --dry-run`, then commit only the requested fields at the reviewed revision. Treat native file management, history restoration and Hook approval as operator actions.

If the question concerns other consumers, ask the operator to inspect `library consumers <entryId>`. A plan assignment or Companion binding describes eligibility. A session capture describes what that session adopted. Keep plugin replacement, tool probing, sign-in and account switching with the operator. A connection marked `serverRedacted` omits protected settings. Never write the summary back as a server configuration. If the tool inventory is unknown, say so. Never start a probe or login to answer a status question. An old connected account does not confirm a reconnect. Ask the operator to check the matching entry and login flow before relying on new assignments.

Validate portable packages before import. If a manifest digest differs, review the changed files and obtain a fresh export from the source. For operator-only Skill file edits, the operator previews `library skill write` or `library skill delete-file` with `--dry-run` and supplies the reviewed `--hash` for replacement or deletion. A conflict needs a fresh read.

Use the [packaging guide](references/packaging-guide.md) for portable import, validation and export and [Library management](references/library-management.md) for inspecting native files.
