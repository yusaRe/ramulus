---
title: "Codex native fork writer handoff"
status: active
---

# Proposal: Codex native fork writer handoff

## Problem & Motivation

Codex native Agent Fork can create a child thread through `thread/fork` and then fail when the child Agent resumes that thread with `thread/resume`. The creating Codex process can still hold the child thread's writer lock, so the second session receives `already has an active writer`. The Host currently uses a warm in-session fork fast path and closes cold fork sessions asynchronously, leaving no explicit ownership handoff before the child starts.

## Scope

- In scope
  - Make native fork ownership handoff explicit for Codex.
  - Prevent the child Agent from resuming a thread before the creating fork session releases its writer.
  - Preserve native head and turn-level fork semantics where Codex supports them.
  - Add regression coverage for the handoff lifecycle and the Codex-specific warm-fork policy.
- Out of scope
  - Changes to Codex's external writer-lock implementation.
  - Changes to context-carry content or unrelated Agent adapters.
  - Automatic repair of previously failed Agents in existing Host databases.
