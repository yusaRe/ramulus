# @ramulus/core

[简体中文](README.zh-CN.md)

[Trusted device management](../../docs/en/architecture/remote-device-access.md) — The optional `DeviceGrant.management` contract keeps trusted domains separate from pairing capabilities and maintenance. `ManagementRequest` and `ManagementReview` distinguish device tasks from owner decisions.

The optional `wakeParent` field on `agent.delegate` and `assignment.apply` requests asynchronous follow-up. The Host records `Assignment.parentWake` as `armed` or `pending` for eligible requests. An absent field preserves the previous behavior. Pending follow-ups may carry `delegationUpdates` with assignment IDs, statuses and report IDs for batching.

Workspace downloads support up to 4 GiB when writing to disk. The 100 MiB buffer limit applies to whole-file transfers through Desktop IPC. Each preview format keeps its own size limit.

`Routes.genuiAssetDownloadTicket` addresses the original media of one GenUI surface and asset key. It uses the same download limit and ticket shape as workspace files.

`HostProofRelayCapabilities.unmeteredReprDigest` is an optional signal for a paired, unmetered Relay session. On an eligible suffix GET, `RELAY_RESUME_DIGEST_PREFERENCE` requests the SHA-256 `Repr-Digest` of the complete representation. The bounds apply to the whole file (1–5 MiB). A prefix must have arrived and more than one quarter must remain.

`HostProofRelayCapabilities.peerRelayUdpRtc` advertises the native UDP pilot on a verified session. The `RPD1` datagram role identifies the local leg on each hop. Each direction has its own 256-packet duplicate window. A gap leaves the binding intact and the inner transport handles recovery. The Relay and each endpoint sign distinct challenges. A signed close retires a binding until expiry.

`peerRelayIce` advertises browser relay support separately. `peerIceSdp` strips gathered candidates and replaces connection addresses before adding one approved IPv4 UDP endpoint locally. `DirectAnswer.maxReceiveFrameBytes` is optional. Without it, DTLS-bound senders use 16 KiB chunks.

`skill-guidance.ts` shares tool selection guidance across the environment header, `ramulus-env` index and retained engine. It only produces text. Host permissions still apply.

`Routes.filePlayback` supports optional segmented workspace previews. `MediaPlaybackInfo` describes the source version, size, duration and audio presence. A part covers 3.2 seconds and is limited to 2 MiB. Clients may fall back to the original preview when the Host lacks this route.

`BrowserCursorEvent` describes an Agent action at normalized viewport coordinates for one session and control lease. `agentCursorLabel` prefers an explicit task title and excludes default prompt-derived Agent titles. `ComputerCursorSettings.idle` is optional. Omission means 30 seconds, `short` means 15 seconds and `control` keeps the cursor visible until control ends.

The optional `CompanionWorkerSession.originMessageId` identifies the public message at dispatch on a chat or CLI Main turn. Legacy records, manually started Workers and background launches can omit it.

`companion.matter.update` accepts an optional `expectedVersion` from a complete Companion file read. A supporting Host rejects a stale edit with `conflict`. Existing callers may omit the field. The `notes` field contains the Markdown body only.

Library assignments are keyed by executor and optional workspace. The `library.assign` command commits multiple changes to a single entry in one revision. Hook approval still requires the current revision. The `changeLibraryTarget` projection preserves unrelated assignments. The optional `shared` flag in native write records distinguishes files in shared directories from direct assignments.

`NativeSyncStatus.supportsInstructionProtection` identifies Hosts that report `instructionIssue` and `affectedExecutors` for project files. The optional `nativeSync.followWorktrees` list contains Host workspace IDs. Each `nativeSync.localInstructionFiles` entry pairs a workspace ID with a relative file name. Omitted settings preserve existing choices.

Hosts advertising `NativeSyncStatus.supportsBatchEdit` accept `library.editBatch` for a single disabled, local availability or group change. The command takes 1–200 unique entry IDs with their reviewed revisions. `library.targetBatch` accepts a revision map for assignment changes and checks supplied revisions before modifying the selection.

Library previews carry optional entry IDs and revisions. Native delivery status can include verified instruction paths, withdrawn files and the supported project MCP filename. The version on `library.switchInstructionSet` binds the requested set, assignments and current file contents. Older Hosts can omit the preview capabilities. `portableMcpServer` builds a restricted configuration using distinct per-service variable references and rejects unsafe values or ambiguous keys.

`AgentCapabilities.fastTier` and `ModelOption.supportsFast` describe Fast availability. `ModelSelection.fast` is the single speed setting. Native speed identifiers stay inside Agent adapters.

`EXECUTOR_DISPLAY_ORDER` includes `kilo`, `factory-droid` and `minimax-code`. `AgentCapabilities.readOnlyEnforcement` describes the adapter's protection for read-only tasks. Treat missing values as unknown. `AuthSessionView.requiresLogin` can signal a separate native account requirement after a gateway is saved. Custom ACP definitions can opt into `isolateHome`. The optional `HostCredential.gatewayAuth` hint distinguishes anonymous catalogs from gateway or Agent keys without exposing values. Older records may omit these fields.

An adapter can set `PermissionOption.requiresUserInput` on a native confirmation such as completing a sign-in. `automaticApprovalOption` selects only an `allow_once` option without that flag. Older options without the field remain readable.

The optional `QuestionMode` on `question.requested` and conversation questions distinguishes blocking native requests (the default), `non_blocking` requests and `message` replies. The latter carry a Host-bound `replyTo` native reference. All three use the same human-only `agent.answer` command.

`projectQuestionAnswer` builds the question history shared by the Host and Client. It masks secret values and preserves skipped fields. The Host validates answers before saving them. The Client can use the same projection after a successful command receipt.

`skipPolicy` on a question or blocking preview advertises whole-request skipping (`request`) or whole and per-question skipping (`individual`). Omission preserves the original behavior. A question answer with `answers: null` explicitly skips the request. An empty map still submits an empty form. In a partial answer, `[]` marks an explicitly skipped ID. History uses `status: "cancelled"` with `skipped: true` for a user skip and keeps partial skips in the answer map.

`RemoteAccessStatus.relaySetupPending` permits first-use enrollment only when explicitly true. `RelayProvisionInput.onlyIfPending` asks the Host to reject stale enrollment. `RemoteAccessConfigUpdate.declineRelaySetup` records a refusal without modifying any active route. Older Hosts omit the status flag and retain manual setup.

`RemoteAccessConfig.allowNatTraversal` and `RemoteHostBinding.allowNatTraversal` control the Host and device ends of the automatic application path. Each defaults to on when unset. `PendingRedemption` stores the local choice during registration. `RedeemInvite` stays unchanged on the wire. A device needs an affirmative `HostProof.natTraversal` inside its verified Relay session before sending a data-only `DirectOffer` to `HostAccessRoutes.directOffer`.

`NotificationPushTarget` adds a strict channel-neutral Agent, Companion, or Plan destination to redacted Host push payloads. Mobile resolves it to the receiving app's URL scheme. The legacy `deepLink`, `hostId` and `agentId` fields remain for older clients and Hosts.

A paired device can request `pathHints=1` on its Relay event subscription. `RELAY_PATH_HINT` is a droppable SSE comment without an event ID, address or credential. It only suggests another Direct check. Older clients omit the parameter and older Hosts ignore it.

On Relay, an identity request can specify `Routes.snapshot` or `Routes.events` in `RELAY_INITIAL_READ`. The response carries the UTF-8 JSON of `HostProof` as unpadded base64url in `RELAY_INITIAL_PROOF`. Older Hosts send a standalone proof. Older clients omit the request header.

`CloudBindingStatus.heartbeatFailure` optionally distinguishes a sign-in problem, a temporary network failure and a rejected directory update. `CloudAccountRoutes.localAccess` accepts a local operator’s `CloudLocalSessionRequest` and returns `CloudLocalAccess` without a refresh token, or `null` for a separate session.

With `routes=1`, an authenticated identity response can include `HostProof.tailscale`. Its separate signature covers the Host identity, instance, challenge, grant ID and current HTTPS origin or `null`. The original identity proof remains unchanged. Older clients ignore the extension and older Hosts omit it. Only the operator may request `UpdateDeviceGrant.addTailscale` when the device list offers `canAddTailscale`.

An authenticated `routes=1` proof can also carry `HostProof.lan` for a grant that already allows LAN. A separate signature binds the Host identity and instance, nonce, grant ID and up to eight LAN origins. A signed `null` withdraws previously learned origins. Omission leaves them unchanged, including with older Hosts. The optional `RemoteHostBinding.syncedLanOrigins` tracks this state without changing the grant.

[Release policy](src/release-policy.ts) defines the signed, versioned allowlist shared by release tooling, the supervisor and Workbench. Consumers supply the installed version, channel, platform and local rollout bucket. A verified policy has no authority to change permissions. Clients built with the policy key verify against the same pinned public key as the publisher. A fresh signature is required before an update handoff.

`HostMaintenanceCommand` limits [Host maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance) to status, release lookup, review, confirmation and cancellation. `HostMaintenanceStatus` v1 omits paths, process IDs, credentials and raw diagnostics. A device grant can carry `hostMaintenance` only after pairing. Missing or false means disabled. Full scope and `admin` remain mandatory.

The optional `aiSharing` flag in `HostBindingsDocument` records a device-wide sharing choice. A pending redemption can carry the initial decision until pairing succeeds. This preference grants no Host capabilities.

`AgentAccessSummary.depth` and `Assignment.depth` record delegation depth. The Host imposes no fixed limit on depth, direct children or total tree size.

The optional `Assignment.fromCompanionId` records the initiating Companion on the source Host and data epoch in `fromAgent`. This field is for display only and grants no Agent privileges.

`model-selection.ts` resolves unambiguous catalog aliases, supported effort levels and scoped model preferences. A matching pin takes priority over workspace and global history. A tier belongs to one executor and model.

`companionExecutorSettings` resolves the role and explicit overrides before looking up a pin for the resulting executor. Changing executors clears the previous model, and changing models clears the previous effort and Fast unless the caller supplies them. Optional `mainFast` and `workerFast` distinguish a speed override from an unset preference.

`ModelOption.nativeDefaultEffort` optionally identifies the configured tier when following a native default. An explicit model pick still uses the catalog recommendation.

The optional `AgentSession.updateTurnEffort` targets one native turn ID. An applied update affects later steps only. It cannot confirm a new inference or change future turn defaults.

An adapter that reads session settings between steps can instead implement `AgentSession.updateSessionEffort`. It changes only the effort in the active native session, including its default for later prompts. Return `false` without writing if the change cannot be applied live. Reject an unconfirmed write so the Host can recover before dispatch.

Optional `runtimeModel` on native anchors, imported history, turns and Companion turns records the observed model and effort. Clients keep it separate from model selection and treat missing observations as unknown.

The optional `Agent.nativeTasks` snapshot and `tasks.updated` adapter event identify live background work by native session, task ID and optional originating tool call ID. They carry no command text or output. An empty list clears the snapshot.

`Agent.nativeGoal` holds the last confirmed goal for its native thread. The optional `goals` capability requires `AgentSession.updateGoal` and `goal.updated` events. A slash command alone cannot supply this contract.

`goalState` allows observation independently of `goals`. A `SlashCommand` may supply verified `goalActions` and mark `goalRequiresTools` when activation depends on tools excluded in read-only mode.

`Readiness.catalogExpiresAt` records when the Host should revalidate a populated catalog on use. `executorCatalogNeedsRefresh` distinguishes native discovery from client hydration of `modelsOmitted` entries and skips sign-in, installation and unsupported states.

Adapters can implement `probeBackground` for unattended inventory. A selection can supersede this check with `probe`. The optional `background` flag on `auth.readRateLimits` lets an adapter decline passive quota reads that might prompt for credentials.

`Readiness.probeFailure` distinguishes a failed native check from a successfully read empty catalog. `modelRevision` identifies the full catalog even on compact projections. `ExecutorModelsCatalog.revisions` lets a client match each hydrated list to its projection.

`Readiness.catalogFallback` carries a reason and the last verified timestamp when the Host rechecks a list, encounters a failure or empty result, or awaits confirmation of a shorter list. It conveys no authorization or runtime readiness. The optional `configRevision` on a credential or profile changes with its launch configuration and survives routine verification.

`AgentEventQueue` preserves event order while exposing producer backpressure to process-backed sessions and built-in tool streams. Consumers drain queued records before observing the end of a session.

`ContextUsageSummary.compaction` marks the latest compaction. Its `tokensBefore` records the previous window size. A null `contextTokens` at this boundary means the new size is pending.

Optional `frameStyle` on presets and `crop.mask` on image packs keep the version-one frame enum compatible. `crop.focus` is one normalized seed. `crop.outline` is a non-empty polygon of 3–128 normalized vertices and takes precedence. `crop.sourceThumb` distinguishes uncropped thumbnails. A versioned `crop.subjectThumb` describes a centered cutout in the existing thumbnail slot. Its rectangle maps normalized source coordinates to the preview. The selection tag invalidates stale geometry. Older clients can show the underlying frame and may drop new fields when saving. Keep the exported pack to restore them after upgrading.

An optional `pivots.portraitEyes` pair on a still Companion avatar or version-one avatar pack gives the two pupil centers as `[x, y]` fractions of the original width and height, measured from the top left before framing. Existing layered SVG pivots retain their original units. Older Hosts can discard the optional points. The image remains usable and the user can mark the eyes again after upgrading.

Companion settings and Host dispatch share the executor selection rules in `companion.ts`. Worker execution applies the Companion’s main override to the Host worker defaults before applying the Companion’s worker override.

The Companion executor defaults to Full access at first setup on a new Host. Saved Host modes and individual Companion overrides take precedence. Existing Hosts keep Ask when the permission field is missing or the defaults need to be rebuilt. Workspace grants stay independent. Untrusted trigger input and read-only triage always run with read-only permissions.

Voice contracts cover Host models for local offline speech-to-text (`VoiceSttProvider`, `VoiceTranscribeResult`, `VoiceRoutes.transcribe`) and reply synthesis.

Hosts can advertise `LocalVoiceStatus.incrementalDictation`. Clients that see this flag can call `VoiceRoutes.prepare` before sending speech segments. A missing flag keeps single-upload dictation available with older Hosts.

`VoiceConfig.terms` is a Host vocabulary of up to 500 unique terms, each with up to 10 dictation aliases and an optional pronunciation. Each field accepts up to 64 UTF-16 code units. `VOICE_VOCABULARY_ACCEPT` negotiates these limits and `LocalVoiceStatus.extendedVocabulary` signals Host support. A missing value uses developer presets. An explicit empty list stays empty. `LocalVoiceStatus.livePreviewReady` advertises the managed X-ASR bridge. Clients negotiate the extended model catalog with `VOICE_CATALOG_ACCEPT` so older SDKs can still parse status and results.

New model selections must use IDs from the current catalog. When reading older Host responses, `LocalVoiceStatus` filters retired models and `VoiceConfig` and `VoiceTranscribeResult` map their IDs to `null`, preserving the transcript.

`VoiceConfig` supplies defaults when loading settings. `VoiceConfigUpdate` carries only the fields being changed, so adjusting a playback preference preserves the active transcription model.

New voice configurations select `local_neural`. With both Kokoro packs installed, the language defaults are v1.1 speaker 3 (`zf_001`) for Mandarin and v1.0 speaker 3 (`af_heart`) for English. `ttsKokoroAuto: false` pins one model and speaker. Without the flag, existing non-default speakers and other models retain their selection.

The Host advertises supported offline TTS models in `LocalVoiceStatus.ttsModels`. Qwen CustomVoice uses a named speaker from the shared preset list and an optional delivery instruction saved in the Host voice configuration. The opt-in keep-warm preference applies while Qwen is the selected, enabled local model. The Qwen streaming media type specifies mono signed 16-bit network-order samples at 24 kHz.

Pure domain rules, contract schemas (zod), identity and ownership model.

`Host.compatibility` optionally reports the local Host protocol, minimum client protocol and supported features. `Host.buildSha` optionally carries the full lowercase 40- or 64-character build revision; older Host summaries may omit both fields. CLI install status identifies its selected executable as `ramulus`, `ramulus-nightly` or `ramulus-computer`.

`permission-settings.ts` defines Host Agent permission defaults (including `agentProjectScope`: `"all_projects"` by default and in `smooth`/`unrestricted`, or `"current_project"` in `safe`, exposed on `ActorContext.scope.projectScope` and `AgentAccessSummary.projectScope`), workspace memory, Full access confirmation state, and revisioned updates. The snapshot and event decoders carry those settings to consumers, and older stored settings omitting `agentProjectScope` default to `"all_projects"`.

`resolvePermission` shares the preference order between the Workbench and Host. `approval.ts` classifies the original request before shortening literal shell setup for display. The command field retains the full command with recognized credentials masked. The preview and the Agent’s reason are informational and grant no permission.

The optional `linkedAgentId` on workspaces and worktree entries identifies a linked top-level session. `worktree.linkAgent` accepts an active session from a different checkout on the same Host, project and repository. Pass `agentId: null` to clear the link. The creator (`createdByAgentId`) and session workspace (`workspaceId`) remain unchanged.

`normalizeGitCloneInput` accepts pasted `git.exe clone` commands, including a quoted executable path with the PowerShell call operator. Worktree discovery normalizes separators while preserving the two leading slashes of UNC shares.

`HostWorktreeDiscoverySettings` defaults to live discovery and automatic registration of Git worktrees, including those with a detached HEAD. The Host uses these defaults for missing fields and preserves saved choices and ignored paths.

Scheduling contracts describe Workspace-bound automations, run records and their mutations. The calendar module computes deterministic occurrences for a cadence, reference instant and IANA time zone.

Manual and automatic Plan runs carry the turn origin `schedule`. An adapter can use `StartOptions.turnOrigin` and `AgentSession.needsResumeForTurn` when an existing native thread needs different launch options for a scheduled turn.

Account summaries in `McpHealthReport` cover the server’s MCP OAuth accounts and configured header accounts.

`ProfileProbeResult` carries an isolated Agent profile's authentication state and account summary over the Host API.

`accounts.ts`, `model.ts`, `commands.ts` and `events.ts` define local multi-account discovery and safe credential/RT import contracts (`DiscoveredAccountCandidate`, `ProfileImportPreviewResult`, `ProfileImportResult`, `AccountVaultRoutes.profileDiscover`/`profileImportPreview`/`profileImport`) and single-executor account pools (`AccountPool`, `AccountPoolMember`, `AccountPoolMemberHealth`, `ExecutorBindingTarget` / `AgentAuthOverride` `"account_pool"`, per-conversation sticky `Agent.poolLease`, `AgentNativeSession.authTargetKey`, `agent.switchAccount`, `Snapshot.accountPools`, and `pools.updated`).

`UsageExecutorQuota` describes a single account, profile or gateway entry. The quota list and usage summary share this contract.

[Browser streaming](src/browser-stream.ts) uses an eight-byte big-endian header followed by a JPEG. The header carries a 32-bit payload length and two 16-bit viewport dimensions in CSS pixels. Zero length signals a heartbeat. `BrowserFrameReader` accepts fragmented or consecutive packets and rejects payloads above 8 MiB before allocation. [Image probes](src/image-dimensions.ts) read the encoded size separately.

The [viewer clock](src/viewer-timing.ts) keeps frame deadlines on the same cadence through small timing variations. It starts a fresh schedule after a stall or rate change. A complete single-frame WebSocket message can supply its payload directly to `BrowserFrameReader.pushMessage`.

`ComputerOpenSession` requires an existing target ID. `ComputerTargetKind` accepts windows and displays, and `BrowserBackendKind` identifies the Desktop bridge, headless CDP or an unavailable backend. Legacy `smart` input resolves to `background_only`. See [target selection and upgrades](../../docs/en/architecture/computer-control.md#target-selection-and-upgrades).

Computer contracts include binary media framing and the direct WebSocket frame acknowledgment used to bound the receive window. A v1 acknowledgment can carry the viewer's 60 or 90 FPS playback limit. The native v2 socket accepts a 60, 90 or 120 Hz display rate.

The Computer statistics envelope can carry capture and encoder measurements alongside the daemon's outgoing frame rate.

A human `ComputerSession.controller` can include `liveGesture: true` for temporary Viewer input in Act. The lease ID still identifies the only writer. A missing flag keeps the original lease semantics.

Only the Host sends `live.status.changed` on the session’s control channel. It carries no run ID, transcript or metrics. The viewer can refresh the current status with its own credentials.

The optional Live generation fields distinguish a Computer session from a specific model connection. `ComputerLiveInstruction` binds text to a run and command ID. The `live.audio.*` control messages carry a channel ID and run ID. Audio packet sequences are independent of video. Measured Live timings report recent sample counts, P50 and P95. A missing series means there were no samples. The optional action speed controls automated pacing independently of per-click confirmation.

The optional `timings.readyToStart` series measures time from a ready realtime tool call entering the Host queue until its handler starts. Calls cancelled before execution contribute no sample. The existing `tool` series measures execution separately. Neither series confirms that the application rendered the result.

The optional `ComputerVisionCaptureMetrics` describes one successful image pull. The source distinguishes recent window pixels (`window_stream`), a complete encoded still (`stream_still`) and a new capture (`fresh`). Durations use microseconds and each process measures its own intervals. The Host IPC round trip includes the native stages.

Standard Live timing series are optional and use milliseconds. `steerWait` covers waiting for the active turn before capture. `attachmentSave` covers attachment creation. `sessionReady` and `attachmentResolve` overlap. `nativeSend` and `nativeSteer` end at adapter acknowledgment. `steerEcho` starts at correction dispatch and ends when the native session echoes the input ID. The echo may arrive before the acknowledgment. `steerFirstText` measures from that echo to the first nonblank text in a linked root assistant message. Both series require a matching echo. `turnFirstText` and `turnElapsed` start at the original send and describe the entire turn, even after a correction. The input-level `feedback` clock starts before capture and includes admission waits. Do not add overlapping intervals.

Optional `feedbackCoverage` counts inputs over the current run. Subtract `estimated` from `matched` to count exact matches. The other inputs are pending, missing or cancelled. The feedback timing window contains the last 64 matches, including estimates. Read coverage alongside the percentiles to identify incomplete samples.

A Live receipt can include the user message `itemId` for a new turn or a correction. Sessions that signal `expectsSteerEcho` require a matching `turn.steerEcho` in addition to acceptance before the Host allows automated input to resume after a correction. An adapter can accept `inputItemId` with `steer`, emit `turn.steerEcho` on a matching native echo and report `afterInputId` on assistant text. A null value indicates an unverified boundary. The Host can project a verified link as `computerLiveInputId` on the assistant message. All fields are optional.

A stop can include a request ID. Only a matching request, target and confirmed state in `ComputerEmergencyStopResult` establish success. The optional `computerLiveInput` marker on a user message prevents automatic recovery from replaying a protected turn. Older messages remain readable.

[Computer recording](src/computer.ts) defines `ComputerRecordingOptions` for the MP4 destination, frame rate, codec and bitrate preset. `ComputerRecordingStats` separates the requested frame rate from complete source frames, encoded frames, measured FPS and encoder drops. Live viewer presets are independent.

`probeSeq` identifies fresh RTT observations. `allowPublicDirect` and `allowManagedTurn` default to false independently. The managed allocation validates distinct short-lived credentials and relay-only ICE.

No UI, Host, SQLite or provider sessions. Shared by both client and Host sides.

Archive controls can query a single Agent or build one schedule-blocker index for a complete Agent list. Both use the nearest unarchived scheduled descendant, with sibling ties resolved in input order.

GenUI contracts (`genui.ts`, `genui-stream.ts`) define Host-owned inline visual surface metadata, limits (`512 KiB`, max 8 surfaces per message), offline library IDs (`chart`, `d3`, `katex`, `marked`, `react`, `three`), `::genui{...}` directive formatting and parsing, linear streaming HTML/CSS/SVG stabilization (`stabilizeStreamingHtml`, `stabilizeStreamingSvg`, `extractCompleteCssPrefix`), and structural completeness validation (`checkGenuiCompleteness`).

Workspace, project, coordination, terminal, browser, computer, Spec, plan and run URIs preserve an explicit `hostId` in the `host` query parameter. Links without a Host keep their original form. A copied resource ID is local to its Host. Directory epochs and grant IDs stay out of shared links.

File and diff links preserve the workspace and optional Host. A file fragment such as `#L18C7-L26` carries the starting line and column and the last line. Artifact links preserve the Companion ID. Encoded spaces, parentheses and non-ASCII characters round-trip as path data.

Unified identifier and markup rules (`identifiers.ts`) define built-in executor IDs, multi-Host `<source>~<encoded>` scoping helpers, Ramulus & Native Session ID parsing/formatting (including `custom:<slug>` executors and colons/slashes), prefixed entity classification, canonical `ramulus://` / `artifact:` URI parsing/formatting, generic `::directive{...}` parsing, fence-safe protocol envelope scanning (`<ramulus-*>`, `<carried_context>`, `<system-reminder>`, `<!-- ramulus:human:start -->`), and single-source plain-text/speech/preview/rich-export degradation. See [Identifiers and references](../../docs/en/architecture/identifiers-and-references.md).

Resilient read-model decoding (`text-bounds.ts`, `resilience.ts`) provides UTF-16 surrogate-safe bounded display clamping for Host-projected metadata (`AssignmentBlockerDetail`, `CompanionStreamPhase`, `ComputerTarget`, `CompanionPendingPermission`, `CompanionTurn`, `NotificationRecord`, `BrowserSession`, `Agent.pendingNativeTitle`) and layered fault-isolated decoders (`parseSnapshotResilient`, `parseHostEventResilient`, `parseConversationResilient`) that salvage or quarantine individual malformed records while keeping strict validation on Tier-A structural identity/cursor fields and caller write commands.

- Entry: `src/index.ts`
- Workspace dependencies: none

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Video Studio

Studio capture and timeline clocks accept 30, 60 and 120 fps. The optional `capabilities.fps120` flag advertises 120 fps support. The selected rate is a target. Display refresh, camera delivery and encoder throughput may each limit the actual rate.

The optional `capabilities.pointingHand` carries the Host’s standard PNG and normalized hotspot for the current session. `studioHandFrame` accounts for transparent margins and aligns the same fingertip in the preview and export.

Optional timeline `cursorEffects` controls system shapes, smoothing strength, rotation, blur and ending. A clip can set `cursorHidden` to remove the independent glyph and visual click effects or `cursorRaw` for unfiltered movement. All times for these effects are resolved on the output clock. Legacy samples without a `shape` keep the chosen style.

The Host and draft preview use the same event parser, clip masks, output-frame sampler and cursor sizing rules in `src/studio-pointer.ts`. Seeking backward recomputes the pointer from the requested frame. A leave event or a covered area breaks the path. Free movement uses nearby samples on both sides of the output time. Verified presses keep the original movement during a drag. A completed hold stays visible even when the idle timer would otherwise hide the pointer.

Studio clients send `controlsWindowId` only when the Host advertises `controlsExclusion`. The optional `cameraCutout` capability allows camera capture to request the same flag on a take. Missing flags preserve the overlay layout. Clients may send H.264 camera tracks in MP4 when the Host advertises `cameraMp4`. Older Hosts receive WebM.

Studio validates source intervals, layout and requests in `src/studio.ts`. Source times are milliseconds and half-open. Zoom times are relative to the clip in output time. Use `studioSourceAt` for reverse mapping and `studioTimelineValid` to check references against a project.

The preview and renderer share Studio framing, backdrop and continuous zoom parameters. Optional focus end coordinates support a pan within a zoom interval.

The curves and colors for built-in Studio backgrounds live in `src/studio-art.ts`. Cursor appearance, smoothing and idle hiding are optional timeline fields. Existing timelines keep their original behavior when these fields are absent.

## Configuration contracts

`settings.ts` defines the explicit preference keys, scopes, allowed values and target message contracts. Add each new writable key with its settings item and validation rule. `configuration.ts` defines limited session, launch and Library views. Keep credential content and native instruction text out of these views.

The operator views `SessionIdentity` and `LibraryConsumers` distinguish a proposed account from a lease and a recorded adoption from a future assignment. `PluginImpact` carries an opaque review version. `McpHealthReport` keeps the observed tool list separate from the enabled subset. An unknown enabled subset is nullable. The optional `LibraryEntry.serverRedacted` marks a partial, read-only projection of protected connection settings. `McpLoginStatus` exposes the flow ID, state and expiry only.

The `AccountChange` contract distinguishes resolution from a reviewed binding or pool edit. `AccountImpact` reports affected scopes, fallback bindings and active lease references. The version binds the proposal to the Host and the relevant records. `selectExecutorBinding` uses workspace, project and executor scope in that order. Session overrides take precedence at launch.

Use `agentPreferenceOperation` to check action eligibility before applying the Host's live authorization rules. `ComposioOAuthInput` and `ComposioApiKeyInput` share assignment validation. `AccountReadback` distinguishes observed, mismatched and unknown native outcomes. `AccountImpact` separates identity changes, launch settings and active leases.

`SkillFileChange` distinguishes preview (omit `expectedHash`), creation (write with `null`) and replacement or deletion (supply the reviewed hash). `SkillFileResult` reports the previous and current hashes, byte count and outcome without including the file contents.
