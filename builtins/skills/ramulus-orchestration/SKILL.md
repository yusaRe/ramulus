---
name: ramulus-orchestration
version: "1.0.0"
description: "Delegate, coordinate or hand off work. Compact context, track dependencies and report results."
domain: orchestration
---

# Coordinate work

Use this workflow when delegation is authorized. Follow the session's Suite roles, worktree policy, approval gates and any Spec planning boundary. A worker with a finished result can go straight to [reporting](references/reporting-and-escalation.md).

## Continue a session

For a request to move this conversation to a different checkout, use `worktree transfer` in a writable Git workspace. For parallel writes give each writer a separate checkout.

- To compact the current context, run `"$RAMULUS_CLI_BIN" agent compact` (optional `--instructions` describes what to preserve). A queued receipt means compaction runs **after this turn ends**. If asked to keep working, queue one concrete next step with `"$RAMULUS_CLI_BIN" agent send "$RAMULUS_AGENT_ID" --mode queue --text "<next step>"`. Check both receipts, then end this turn without waiting on yourself or doing that step here. Compaction alone does not schedule another turn.
- When a fresh session is requested or authorized and needed (e.g. compaction is unsupported), run `"$RAMULUS_CLI_BIN" agent handoff --workspace "$RAMULUS_WORKSPACE_ID" --summary "<goal, progress, constraints, files and next action>"` without `--target`. This starts a new Agent without switching tabs. Check the returned Agent and turn IDs, link `[Continue](ramulus://agent/<hostId>/<agentId>)` and leave the work to the successor.
- Report failures or partial success. Recover unknown receipts before retrying. A notes file alone does not perform either operation.

Use `agent resolve --surface delegate --from-agent <id> --workspace <workspaceId> --profile <role> --json` for a read-only routing and permission preview. For graphs use `--surface graph` and check the complete graph for dependency-specific choices. A preview does not authorize delegation.

## One task

For a bound parent Agent and workspace, use the objective as the prompt. This example requires a CLI advertising `agent delegate --wait` and permission to delegate.

```sh
"$RAMULUS_CLI_BIN" agent delegate "Review the login change and report findings" --permission-mode read-only --wait --json
```

For a Suite, supply its selected role with `--profile`. Leave executor, model and effort to the configured routing unless explicitly requested. Give concurrent writers separate worktrees. Pass focused file or diff references.

For asynchronous work, omit `--wait`. If the CLI advertises `--no-wake` and the Host returns `parentWake` on the assignment, a report can start or queue a parent turn. Use `--no-wake` for card-only delivery. On an automatic update, inspect the referenced reports, verify outcomes against the user’s original request and avoid delegating the same work again.

## Use the result

- Keep the command, assignment, coordination and Agent IDs that were returned. A staged graph awaits human review. Summarize it and stop before launch.
- Use a complete inline report directly. A summary view may omit findings and artifacts. Use the report ID to fetch missing evidence. A pending question or approval needs attention. A timeout leaves the outcome unresolved.
- If support is uncertain, check `"$RAMULUS_CLI_BIN" agent delegate --help` before sending. For an older CLI or a lost acknowledgement, use [compatibility and recovery](references/compatibility-and-recovery.md). Never repeat a write to discover a flag.

## Choose one reference when needed

- [Multiple tasks, dependencies or graph review](references/dag-and-graph-queries.md)
- [Cross-Host work, recursive delegation and role constraints](references/recursive-delegation.md)
- [Worker reports, questions and escalation](references/reporting-and-escalation.md)
