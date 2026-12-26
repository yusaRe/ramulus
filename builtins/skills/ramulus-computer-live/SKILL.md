---
name: ramulus-computer-live
version: "1.0.0"
description: "Only for explicit “Go Live” requests or an active Live share bound to this task."
domain: computer
---

# Ramulus Computer Live (Co-Presence & Desktop Guide)

Start a Live share **only** when the user explicitly requests “Go Live” or asks to start Ramulus Live mode for real-time screen or voice collaboration. Continue an existing share only after verifying its session ID, live mode, active state and shared target match this task. Never join an unrelated share, restart a stopped run or infer consent from availability.

Walkthroughs, pointers, fast updates, recording and hands-on help alone do not request Live. Use Browser for page work and background Computer for native apps, user browser windows and OS dialogs. Honor the requested browser or profile. Otherwise prefer the built-in Desktop Browser, then the user’s existing profile, then headless when suitable. Never use Live as a fallback.

> Live mode is opt-in (`ComputerSettings.live.enabled === true`) and governed by Host authority. Skills grant zero permissions; never escalate into foreground control without explicit session mode and user intent.

In Act, a Viewer click or keystroke briefly gives the human priority. If `controller.liveGesture` is true, let input finish and recheck the bound session once after a short pause. When clear, observe a fresh frame and continue without asking for a handback. Never replay an uncertain action. An explicit takeover, preemption, pending approval, handoff or stop still requires the operator.

## Dual-Mode Rules
1. **Verify the bound share.** Use your shell to run `"$RAMULUS_CLI_BIN" computer session list --json` and check the bound ID, mode, target, controller and pause state. Use `computer live loop-status <sessionId> --json` to check the running share. Check `computer status --json` for startup or recovery. Only the operator can enable Live.
2. **Follow the current session permissions.** Workbench shares can already be authorized for Act. In Guide, give concise guidance and annotations only. In Act, perform only the operations the user requests on the shared target. Never promote yourself, switch targets or clear a takeover. The Host owns click confirmation and the approval ring.
3. **Use fresh evidence.** For a named control, prefer `computer inspect <sessionId> --screenshot none --json` then `computer act <sessionId> --token <freshToken> --op click --expected-geometry-epoch <inspectionEpoch> --observe-after ax_diff --json` when unambiguous. Verify the result. For coordinate input use a current protected image, normalized coordinates (`0..1`), `--observed-frame-seq` and `--expected-geometry-epoch`. Never carry a retired frame's sequence into a new inspection.
4. **Yield Immediately on Safety Signals**: Stop acting and clear active overlays immediately on `physical_preempt` (user moved mouse/typed), `stale_frame_nack`, `voice.barge_in`, or `emergency_stop` (`CommandOrControl+Shift+.` / double-Esc). Never probe privacy blackout zones, blocklisted apps, or password fields.
5. **Keep the original task.** The operator can transfer authorized, unfinished work to the same background-capable window. Check the resulting session, use background-only actions and report verified outcomes in the original chat. A transfer receipt alone provides no evidence of completion.
6. **Follow the conversation across pauses.** Use the latest correction, even an unfinished phrase when intent is clear. Treat partial speech and screen changes as rolling context. Standard Live supplies one snapshot per instruction. Realtime audio and sampled images can arrive out of order. Verify uncertain targets and avoid narrating every frame.
7. **Track progress and move early.** Keep the goal, correction, confirmed results and pending step distinct. When intent is clear and the next step is safe or reversible, prepare or act before speech ends, then reconcile new words and frames. Use a low-cost reversible probe when useful. Ask only for genuine ambiguity, risk, permission limits or missing choices.

## References
| Need | Read |
| --- | --- |
| Live session options, annotation & transfer contracts, CLI flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dual-mode routing, `guide` vs `act` loop, voice barge-in & `handoff-bg` | [Live workflows](references/live-workflows.md) |
| Physical preemption, stale-frame NACK, emergency stop, blackout zones & handoff | [Safety and handoff](references/safety-and-handoff.md) |
