# Design: Codex native fork writer handoff

## Current failure path

```mermaid
sequenceDiagram
  participant Host
  participant Parent as Parent Codex session
  participant Child as Child Codex session
  Host->>Parent: thread/fork
  Parent-->>Host: child native thread ID
  Host->>Host: persist child Agent
  Host->>Child: thread/resume(child ID)
  Child-->>Host: already has an active writer
```

The warm path returns only a `NativeRef`. It does not transfer a usable child session or prove that the creating process released the child thread writer. The cold path creates a detached fork session, but the current background close permits child startup to race with process shutdown.

## Target flow

```mermaid
sequenceDiagram
  participant Host
  participant Forker as Detached Codex fork session
  participant Child as Child Codex session
  Host->>Forker: thread/fork
  Forker-->>Host: child native thread ID
  Host->>Forker: await close and process exit
  Forker-->>Host: writer released
  Host->>Host: persist child Agent
  Host->>Child: thread/resume(child ID)
  Child-->>Host: resumed independent thread
```

## Decisions

1. Codex does not use `tryWarmFork` until the adapter can declare safe writer ownership transfer. This keeps the fix scoped to a known unsafe protocol path without changing other adapters.
2. Eager native fork must await cleanup of the detached fork session before the child Agent becomes runnable. A background close is insufficient for the ownership boundary.
3. The existing distinct-native-ID invariant remains mandatory.
4. `mode: context_carry` remains the explicit user fallback. Automatic fallback for a writer conflict is a separate recovery enhancement and is not required for the first fix.

## Compatibility and recovery

Existing Agents and persisted native references remain unchanged. New native forks use the cold handoff path. If the detached fork cannot be closed or Codex reports a session-expired error, the existing error and context-carry fallback rules remain authoritative.
