# Ramulus Computer (`native/computer/`)

[简体中文](README.zh-CN.md)

Cross-platform native desktop observation and background input daemon for Ramulus, licensed under the **MIT License**.

## Standalone endpoints

`ramulus-computer-nightly` uses a separate `ramulus-computer-nightly` socket and PID file namespace. Stable and Beta keep `ramulus-computer`. Older standalone Nightly daemons used the shared default. To reconnect to one, pass its verified path with `--socket`. Check the owning process before stopping it. Desktop and Host continue to pass explicit per-profile endpoints.

## Browser input and snapshots

The native CDP adapter compares `semantic_v2` layout bounds with the viewport in CSS pixels. It derives the scale from the document and CSS content widths when both are available. Snapshot selection counts include nodes without actionable references.

`browser_type` uses the field's native selection to replace email and number values. For readable text controls it checks whether the requested text was absent before delivery and present afterward. The action record includes the result without the field value. Submission, pre-existing text, sanitized values and unavailable readback leave the effect unverifiable. Inspect the field before retrying a suspected no-op.

## Agent cursors

The Host sends optional `cursor.configure` notifications before input on the same control connection. Task cursors use the minimal badge by default, keeping the name hidden while moving and revealing it on hover. A detailed badge can still show action context, and the label can be explicitly hidden. Each session has its own badge mode, idle timeout, halo, rotation and float settings. A null presentation or disconnect removes the overlay. Display metadata never replaces the session key. Older daemons ignore this notification.

## Architecture

- `ramulus-computer-contract` — Shared tool and wire contract schemas, including `live_ipc.rs` (`BlackoutMode`/`PrivacyBlackoutSyncParams`, `LiveAnnotation`/`OverlayAnnotationsUpsertParams`/`OverlayAnnotationsClearParams`, `FrameAnchor`/`StaleFrameNack`, `ObserveAfterParams`/`ObserveAfterResult`, and `GlobalSafetyEvent`).
- `ramulus-computer-core` — Platform-independent session, authorization, capture, browser CDP, sandboxed script engine, and Live Co-Presence subsystems: `global_safety.rs` (`RAMULUS_INJECT_TAG`, `DoubleEscDetector`, `PhysicalPreemptMonitor`, `GlobalSafetyCoordinator`), `lease_fastpath.rs` (human fast-path plus tracked autonomous agent leases strictly for sub-millisecond cutoff and held-key release), `blackout.rs` (`BlackoutMasker` in-place BGRA/RGBA/NV12 physical pixel masking), `ai_vision.rs` (`AiVisionHub`/`AiVisionSubscriber` depth-2 ring + `DisplayFrameFence` stale-frame guard), and `ax_prune.rs` (9-step semantic AX pruning and `AxTreeDiff`).
- `ramulus-computer-macos` — macOS Accessibility, ScreenCaptureKit, CoreGraphics, SkyLight background focus, and AppKit overlay.
- `ramulus-computer-windows` — Windows Win32, UI Automation, Windows.Graphics.Capture, and layered overlay.
- `ramulus-computer-linux` — Linux X11/MIT-SHM, AT-SPI over D-Bus (`zbus`), Wayland, and xdg-desktop-portal + libei.
- `ramulus-computer-uia` — Windows UI Automation helper binary.
- `ramulus-computer-overlay` & `ramulus-computer-motion` — Agent cursor motion curves and vector overlay rendering (`annotations.rs` adds thread-safe `AnnotationRegistry` and capture-excluded `tiny-skia` rendering for `circle`, `rect`, `arrow`, `label`, `highlight`, and `confirm_ring` live guide overlays; runtime OS system font lookup with no embedded OFL fonts).
- `ramulus-computer-runtime` — Pure-Rust driver runtime (no UniFFI / MPL-2.0 bindings).
- `ramulus-media-core` — Zero-copy `bytes::Bytes` `MediaFrame` hub, `RMC2 v2` 64-byte header framing (v1 32B compatible), unified `BweController`, `RenditionGraph`, `ResolutionFpsScheduler`, and pure-Rust `rusty-opus` 48 kHz Opus encoder.
- `ramulus-media-rtc` — Native Rust WebRTC media plane (`str0m` + `dimpl` + `str0m-rust-crypto`, H.264/HEVC RTP + Leaky-Bucket Pacing + TWCC/NACK/PLI + Opus track + `control`/`telemetry`/`detail` SCTP DataChannels + strict `LanOnly`/`PublicDirect`/`ManagedTurnRelayOnly` ICE driver + `sei.rs` H.264 Annex-B `user_data_unregistered` SEI frame-anchor injection/parsing with ITU-T EPB escaping).
- `ramulus-media-transport` — Direct binary WebSocket server (Loopback + LAN + Tailscale private-NIC binding, Host-minted 30s single-use SHA-256 tickets, `ramulus-computer-flow-v2` dual `frame_ack`, instant device/session revocation).
- `ramulus-media-browser` — Native Rust Browser media pipeline (`headless_cdp` direct single-pass decode + SOF/IHDR size probe and Electron `beginFrameSubscription` binary ingest).
- `ramulus-relay-core` — Host-side outbound Relay WSS client, libp2p-compatible `Noise_XX_25519_ChaChaPoly_SHA256`, exact 9-byte `RelayMux`, and 4-tier pre-encryption priority scheduler with zero-UDS-copy media stream injection.
- `ramulus-computer` — Single self-contained daemon and CLI binary (`serve`, `status`, `stop`, `permissions`, `call`, `list-tools`, `describe`, `revoke`, `manifest`) preserving macOS TCC responsibility attribution.
- `helpers/` — Optional MIT-licensed Linux compositor helpers (KWin, GNOME Shell Wayland, Hyprland).

Model image pulls mask pixels before scaling and encoding on a blocking worker. Only the validated anchor is kept for target checks. The viewer retains its own stream cache. With a window stream, `lookupUs` includes conversion and checks for a recent protected frame. `acquireUs` covers any additional capture. The development profile optimizes the image crate to keep the same Lanczos filter and encoding parameters in debug builds.

On macOS, Live JPEG requests can downscale interleaved RGBA pixels with Accelerate after the mask check. Images with newly masked pixels, PNG output and native scaling failures use the portable resizer. The requested bounds and JPEG quality stay the same. Resampling can change individual pixels and encoded bytes.

On macOS, ScreenCaptureKit startup and teardown run on dedicated threads. Up to four native starts may be pending independently of screenshot capture. The caller waits at most five seconds for startup. A timed-out worker holds its slot until it exits. A late stream is discarded and stopped. Stream closure reports success only when the source confirms shutdown.

After startup, an active viewer can recover from a ScreenCaptureKit application connection interruption. The source retries on the same target up to three times with increasing delays, revalidating ownership, capture permission and privacy masks. User stops, denied permission and other errors do not trigger recovery.

On macOS, streams targeting 60 FPS or higher keep ScreenCaptureKit at the source cadence and pace frames before encoding. A live stream can raise its capture cadence on demand. The Host can set `dynamicSmooth120` during a temporary rate reduction to preserve the high-refresh H.264 resolution budget and avoid rebuilding the encoder. Capture uses the existing display mode and never changes monitor layout or refresh rate.

On macOS 14+, `daemon.hello` advertises `capabilities.targetedRecording` when the required ScreenCaptureKit controls are available. For targeted MP4 capture, `start_recording` accepts `record_video: true` and `video_options` with `target` (`{kind: "display", display_id}` or `{kind: "window", window_id, pid}`), `fps` (30, 60, 120), `codec` (`h264`, `hevc`) and `quality` (`standard`, `high`). ScreenCaptureKit captures the selected surface at backing resolution. AVAssetWriter preserves source timestamps and the final still interval. This mode produces a silent MP4 and a manifest without recording desktop cursor logs or per-action traces. An unavailable target or encoder fails the request. Omitting `video_options` preserves the trajectory recorder and its optional default-display video (macOS 15+).

When the macOS 15+ driver advertises `studioRecording`, an explicitly authorized `video_options.studio` request can add independent `mic.wav` and `system.wav` files aligned to the screen clock. The microphone uses the default input. System audio is device-wide and requires a full display without active application or rectangle protections. When the driver advertises `studioApplicationAudio`, use `application_audio` only after explicit opt-in on a single eligible window. This captures the entire owning application, including its other windows. The driver verifies the owner and sensitive-app exclusions and rejects crop or device-wide audio combinations. `region` uses display-local logical points. `excluded_window_ids` excludes visible recorder windows. When `studioCursorEvents` is available, `cursor_events` samples normalized movement and primary-button transitions over a verified window only. Sampling may miss brief clicks. Events outside that window or without reliable geometry are omitted. Use `hide_cursor` only with this option and a renderer that draws the pointer. Only successful finalization publishes `studio.json` in the fresh output directory. Device permissions, the selected window owner and display geometry are checked independently of advertised capabilities.

Video Studio selects frames on the requested output clock using the timestamps from ScreenCaptureKit. At 30 fps, Studio samples changes at up to 60 Hz to avoid both a competing 30 Hz timer and excess work on high-refresh displays. At 120 fps, Studio limits single-window sampling to 144 Hz to reduce repeated updates during startup while allowing for timing jitter. Display capture at 120 fps and all 60 fps captures follow the native cadence. At 60 and 120 fps, Studio prepares the writer in parallel with the target check and stream setup. It supplies the pixel format and dimensions before capture and keeps the first protected frame as the time origin. Idle periods and interruptions retain their elapsed time without a burst of duplicate frames.

Studio samples can carry an optional `shape` of `arrow`, `hand` or `text`. Classification runs only on verified window samples. A shape change can produce a move at unchanged coordinates. Unknown and custom cursors use the arrow category. The sidecar never stores cursor images.

Targeted recordings on macOS write MP4 fragments during capture. Studio also updates the WAV header after the first packet and about once per second. An interruption may leave a playable prefix. The last samples or a short recording with no completed fragment may be lost. A partial file does not indicate a successful stop.

An unmodified single click from the interactive desktop viewer uses a short pointer-settle and button gap. It checks the protected-prompt boundary before moving the pointer. Modifier clicks, multi-clicks, and cursor-restoring actions use their existing pacing.

Live window clicks, scrolls, and drags translate coordinates using the current WindowServer frame. A single unmodified Viewer left click uses shorter activation and pointer preparation intervals on the standard macOS background route for non-Chromium windows. The target gate and focus restoration still apply.

An unmodified Viewer left drag uses the short activation interval and a shorter replay on the same macOS background route. Short paths use fewer intermediate replay points and keep the settling interval at the exact drop point. The route checks the target, watches window IDs at the native dragging layer through drop, and restores focus.

These click and drag paths reuse focus when WindowServer and Accessibility confirm the exact target is already frontmost and key. Background pixel scrolling with deferred observation retains the intervals between notches and returns without a pause after the final notch. Focus protection still applies.

The macOS stream reports capture, encoder submissions, completed encodes and encoder turnaround in `stream.stats.pipeline`. Window geometry fallback and static PNG compression run outside the capture callback and video delivery loop, respectively. A static refresh is discarded when motion resumes before it is ready.

When capture pacing defers a sample, the media loop wakes for its deadline. This delivers the last visual change before an idle period without waiting for the next media poll. A newer live sample can supersede the deferred sample.

When the macOS encoder output queue fills, the callback skips packaging unusable frames and resumes delivery at a keyframe. Rate changes update only the affected VideoToolbox settings.

Each media subscriber has a bounded queue. If its queue drops a video frame, that subscriber resumes at a keyframe once it has capacity. Other subscribers can keep receiving the same stream.

PCM audio has its own queue and frame sequence. Delayed or dropped audio does not interrupt the video decoder's prediction chain. Optional region refreshes include an 8-byte little-endian header with the crop origin and the full source dimensions, followed by the cropped PNG.

The Linux video source dynamically probes system `libva.so.2`, `libnvidia-encode.so.1`, and `libopenh264.so.7` via `libloading` (advertising `"h264"` only after a runtime encoder self-test succeeds), uses `XDamage` dirty-rect ROI cropping on X11, encodes PipeWire audio to 48 kHz Opus, and falls back cleanly to lossless frames. On Windows, `ramulus-computer-windows` provides D3D11 single-texture dual-rendition GPU scaling, original-pixel BGRA ROI crops, WASAPI Loopback → Opus, and `StreamPipelineStats`.

### Live Co-Presence Safety, Blackout & Vision Pipeline

For opt-in Live Co-Presence (`mode: "live"`), the native daemon enforces safety, privacy, and frame-locking invariants directly in Rust:

- **Synthetic Event Tagging & Global Kill-Switch (`global_safety.rs`, `lease_fastpath.rs`):** Synthetic events injected by Ramulus carry `RAMULUS_INJECT_TAG` (`0x5241_4D55_4C55_5301`) so OS event monitors distinguish real human input. `DoubleEscDetector` (400 ms window) and `PhysicalPreemptMonitor` (default `16` px pointer displacement, mouse clicks, or key presses) revoke tracked autonomous agent leases immediately in Rust (`revoke_all_agent_leases` / `preempt_lease`) and release only the keys/buttons held by those revoked leases, without waiting on Host IPC.
- **Physical Pixel Blackout (`blackout.rs`):** Host syncs `BlackoutMode` (`exclude_and_mask` default, `mask_only`, or `off`), sensitive app blocklists, and normalized `customRects` via `privacy.blackout.sync`. `BlackoutMasker` physically overwrites BGRA/RGBA and NV12 buffers (including every overlapping 2×2 UV chroma block set to neutral `(128, 128)`) before video encoding, screenshots, `AiVisionHub` taps, or MP4 recording.
- **Capture-Excluded Live Guide Overlay (`ramulus-computer-overlay/src/annotations.rs`):** `AnnotationRegistry` manages up to 64 TTL-bounded annotations per session (`circle`, `rect`, `arrow`, `label`, `highlight`, `confirm_ring`) painted onto the capture-excluded physical overlay so human guidance never leaks into captured frames. A guide uses normalized coordinates from the selected window or display. The driver checks the window owner, resolves the target frame and translates it into each intersecting display tile at its backing scale. A window capture keeps its window ID and PID together. If either is missing, the capture fails.
- **AI Vision Tap, Stale-Frame Fence & H.264 SEI (`ai_vision.rs`, `sei.rs`, `ax_prune.rs`):** `AiVisionSubscriber` buffers the latest 2 post-blackout frames (gated by damage, `max_fps`, `max_edge`, and `heartbeat_ms`) with monotonic `FrameAnchor`s; `DisplayFrameFence` rejects outdated anchors with structured `StaleFrameNack`; `ramulus-media-rtc/src/sei.rs` embeds 25-byte `SeiFrameAnchor` payloads into H.264 `user_data_unregistered` SEI NAL units (UUIDv5 `4abd1049-99e9-5d8c-a341-6546d2927bcb`); and `ax_prune.rs` computes compact pruned AX trees and `AxTreeDiff`s.

A daemon advertising `scopedVisionFrames` can reuse a complete protected PNG or JPEG refresh. On macOS it can also copy the current window sample before video compression. It checks the owner, geometry, privacy generation and 180 ms age limit. If reuse is unavailable it captures the selected target on demand. Explicit post-action observations request a fresh image. Partial regions and compressed video deltas never serve as model images.

The macOS targeted recorder advertises `protectedRecording`. It applies the capture policy before retaining or encoding each video sample and discards deferred buffers after policy changes.

## Build & Verification Tiers

Run `pnpm verify:local` and check PR CI first. Use `pnpm verify:remote run --scope rust` for separate Rust coverage. The local steps below are for reproduction or native checks.

```sh
# 1. Scoped unit tests (always pass -p <crate>; add a filter when iterating)
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. Fast compile check of the daemon binary
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug daemon build (only when daemon / IPC / runtime / OS-backend code changed)
pnpm computer:build
# Pin debug output explicitly when running isolated Host/Desktop tests
# (default lookup prefers target/release over target/debug):
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. License audit (only when Cargo.toml, Cargo.lock, or deny.toml changed)
pnpm computer:check-licenses
```

- **TS-only Computer edits** (`native/computer/` untouched): skip all Cargo commands and license checks; reuse an existing binary (`RAMULUS_COMPUTER_BIN` or `--skip-cargo` when staging bundles).
- **Pure-logic Rust edits** (`contract`, `motion`, `overlay`, pure logic in `core`, `uia` policy): run scoped `cargo test -p <crate>` + `cargo check -p ramulus-computer` (T0); skip `--workspace`, `--release`, and live T3 sessions.
- **Hardware / display-server `#[ignore]` tests**: run selectively (`-- --ignored <test_name>`) only when modifying the matching OS capture, overlay, or input path on that target OS. Non-host OS crates compile stubs only and never prove native OS behavior.
- **Full workspace & release builds** (`cargo test --workspace`, `cargo build --release`, Desktop release packaging): reserve for cross-crate refactors, Rust toolchain/workspace dependency upgrades, or release packaging. See [Verification](../../docs/en/engineering/verification.md).

## License & Attribution

The [MIT license](LICENSE.md) applies to this fork of the [Cua Rust driver](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust). Retain the copyright lines, license text and [third-party notices](../../THIRD_PARTY_NOTICES.md) when redistributing it. The upstream Hyprland packaging examples target the original Cua checkout and are outside the Ramulus Desktop build.
