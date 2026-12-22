# Specification: Codex native fork writer handoff

## Requirements

1. When the source executor is Codex, native eager Fork must not call the warm in-session fork fast path.
2. A cold native fork must not persist or expose the new child Agent until the detached fork session has completed shutdown.
3. A successful native fork must still return a native ID distinct from the source native ID.
4. Codex head and turn-level fork options, including `lastTurnId`, must remain unchanged.
5. Existing non-Codex warm fork behavior must remain unchanged unless a shared contract test demonstrates a separate ownership issue.
6. Tests must cover the ordering between native fork, detached session close, child Agent persistence, and child resume.

## Acceptance Criteria

- [ ] [#T1] Codex native Fork bypasses the unsafe warm fork path.
- [ ] [#T2] Cold fork cleanup is awaited before the fork result can start the child Agent.
- [ ] [#T3] Codex head and turn-level fork parameters and distinct-ID guards still pass.
- [ ] [#T4] A regression test fails if child resume is attempted before writer release.
- [ ] [#T5] Focused Host and Agents checks pass, with the exact commands and deferred checks recorded in the PR.
