---
name: ramulus-core
version: "1.0.0"
description: "Check scope or recover a pending write. Look up the original receipt before retrying."
domain: core
---

# Work in the current session

Use native tools for local edits, search, tests and single-tree Git. Use the CLI at `"$RAMULUS_CLI_BIN"` for Host-owned resources. The Host enforces access. Skills grant no permissions.

For Workbench preferences and conversation configuration, use ramulus-settings when available. Start with `settings list --search <term>` or `agent config <agentId> --explain`.

## Start with the missing fact

- **Known target and supported command** — follow the task Skill. Reuse verified IDs and the current session's binding.
- **Uncertain identity, scope or live session** — run `"$RAMULUS_CLI_BIN" context --json`. Recheck after a change of Host, workspace or authority. Resolve ambiguity before writing.
- **Uncertain syntax** — check the exact command's help, for example `"$RAMULUS_CLI_BIN" agent send --help`. For machine discovery, narrow the catalog to the family with `"$RAMULUS_CLI_BIN" commands agent --json`. Check support before using a version-specific flag.
- **Human reading** — use text. For IDs, receipts, cursors or machine decisions use `--json`. For supported summaries, use `--json --output-version 2` when advertised by the current CLI. Look for `viewVersion: 2`. Check list totals, truncation and omitted attention before drawing conclusions. Request full JSON for all fields. Never replay a write to change output format.

## Keep writes recoverable

Keep the original Host, actor, command ID and returned resource IDs. Acceptance and completion are separate. On exit 6, look up the original receipt before considering any retry. Set `COMMAND_ID` to the exact returned ID.

```sh
"$RAMULUS_CLI_BIN" receipt get "$COMMAND_ID" --json
```

If still unknown, report the uncertainty. Exit 3 requires respecting the access boundary. Never switch credentials, bypass a human decision or change the issuing Host in a pinned session.

## Read only for the matching case

- [Access and pinned sessions](references/identity-and-grants.md)
- [Unknown results and reconciliation](references/recovery-and-receipts.md)
- [IDs and clickable links](references/identifiers-and-links.md)
- [Companion avatar packs](references/avatars.md)
