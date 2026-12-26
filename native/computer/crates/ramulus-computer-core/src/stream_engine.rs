// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Unified V2 video streaming engine (`StreamEngine`) and platform-independent
//! `NativeVideoSource` abstraction.
//!
//! Binary media frame wire format (`RMC2`, 32-byte little-endian header) matches
//! `packages/core/src/computer.ts` byte-for-byte.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Result};
use async_trait::async_trait;
use bytes::Bytes;
use ramulus_media_core::{
    DemandSummary, EncodedCodec as MediaEncodedCodec, MediaFrame, MediaFrameMeta, MediaSubscription, RenditionGraph,
    RenditionGraphConfig, RenditionId, SourceKind, SubscriberCapabilities, SubscriberHub,
    COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, Mutex, Notify, RwLock};

// ── Binary Media Frame Header (Exact 32-byte Little-Endian Contract) ──────────

/// Magic header bytes `"RMC2"` (`0x524d4332`), written LE on wire (`32 43 4d 52`).
pub const COMPUTER_FRAME_MAGIC: u32 = 0x524d_4332;
pub const COMPUTER_FRAME_VERSION: u8 = 1;
pub const COMPUTER_FRAME_HEADER_BYTES: usize = 32;
pub const COMPUTER_ROI_HEADER_BYTES: usize = 8;
pub const COMPUTER_FRAME_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const COMPUTER_FRAME_MAX_DIMENSION: u16 = 4096;

pub const COMPUTER_FRAME_FLAG_KEYFRAME: u8 = 1 << 0;
pub const COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH: u8 = 1 << 1;
pub const COMPUTER_FRAME_FLAG_ROI_REFRESH: u8 = 1 << 2;
pub const COMPUTER_FRAME_FLAG_CONFIG_CHANGE: u8 = 1 << 3;

pub const DEFAULT_LOSSLESS_DELAY_MS: u64 = 650;
pub const DEFAULT_IDLE_ENCODER_RELEASE_S: u64 = 30;
const SUBSCRIBER_QUEUE_CAPACITY: usize = 16;
const HIGH_REFRESH_SUBSCRIBER_QUEUE_CAPACITY: usize = 24;
const AUDIO_SUBSCRIBER_QUEUE_CAPACITY: usize = 16;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EncodedCodec {
    H264AnnexB = 0,
    HevcAnnexB = 1,
    WebpLossless = 2,
    PngLossless = 3,
    Jpeg = 4,
    AudioPcm16 = 5,
    AudioOpus = 6,
}

impl EncodedCodec {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::H264AnnexB => "h264_annexb",
            Self::HevcAnnexB => "hevc_annexb",
            Self::WebpLossless => "webp_lossless",
            Self::PngLossless => "png_lossless",
            Self::Jpeg => "jpeg",
            Self::AudioPcm16 => "audio_pcm16",
            Self::AudioOpus => "audio_opus",
        }
    }

    pub fn from_wire_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::H264AnnexB),
            1 => Some(Self::HevcAnnexB),
            2 => Some(Self::WebpLossless),
            3 => Some(Self::PngLossless),
            4 => Some(Self::Jpeg),
            5 => Some(Self::AudioPcm16),
            6 => Some(Self::AudioOpus),
            _ => None,
        }
    }

    pub const fn to_media_codec(self) -> MediaEncodedCodec {
        match self {
            Self::H264AnnexB => MediaEncodedCodec::H264AnnexB,
            Self::HevcAnnexB => MediaEncodedCodec::HevcAnnexB,
            Self::WebpLossless => MediaEncodedCodec::WebpLossless,
            Self::PngLossless => MediaEncodedCodec::PngLossless,
            Self::Jpeg => MediaEncodedCodec::Jpeg,
            Self::AudioPcm16 => MediaEncodedCodec::AudioPcm16,
            Self::AudioOpus => MediaEncodedCodec::AudioOpus,
        }
    }

    pub const fn is_audio(self) -> bool {
        matches!(self, Self::AudioPcm16 | Self::AudioOpus)
    }

    pub fn from_preference(pref: &str) -> Self {
        match pref.trim().to_ascii_lowercase().as_str() {
            "hevc" | "hevc_annexb" | "h265" => Self::HevcAnnexB,
            "webp" | "webp_lossless" => Self::WebpLossless,
            "png" | "png_lossless" => Self::PngLossless,
            "jpeg" | "jpg" => Self::Jpeg,
            _ => Self::H264AnnexB,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ComputerBinaryFrameMeta {
    pub version: u8,
    pub codec: EncodedCodec,
    pub flags: u8,
    pub frame_seq: u32,
    pub geometry_epoch: u32,
    pub width: u16,
    pub height: u16,
    pub payload_len: u32,
    pub capture_ts_us: u64,
}

/// Encode the exact 32-byte `RMC2` little-endian header matching `packages/core/src/computer.ts`.
pub fn encode_frame_header(meta: &ComputerBinaryFrameMeta) -> Result<[u8; COMPUTER_FRAME_HEADER_BYTES]> {
    if meta.version != COMPUTER_FRAME_VERSION {
        bail!("unsupported computer frame version: {}", meta.version);
    }
    if meta.width < 1 || meta.width > COMPUTER_FRAME_MAX_DIMENSION {
        bail!("invalid computer frame width: {}", meta.width);
    }
    if meta.height < 1 || meta.height > COMPUTER_FRAME_MAX_DIMENSION {
        bail!("invalid computer frame height: {}", meta.height);
    }
    if meta.payload_len as usize > COMPUTER_FRAME_MAX_BYTES {
        bail!("invalid computer frame payload_len: {}", meta.payload_len);
    }

    let mut out = [0u8; COMPUTER_FRAME_HEADER_BYTES];
    out[0..4].copy_from_slice(&COMPUTER_FRAME_MAGIC.to_le_bytes());
    out[4] = meta.version;
    out[5] = meta.codec as u8;
    out[6] = meta.flags;
    out[7] = 0;
    out[8..12].copy_from_slice(&meta.frame_seq.to_le_bytes());
    out[12..16].copy_from_slice(&meta.geometry_epoch.to_le_bytes());
    out[16..18].copy_from_slice(&meta.width.to_le_bytes());
    out[18..20].copy_from_slice(&meta.height.to_le_bytes());
    out[20..24].copy_from_slice(&meta.payload_len.to_le_bytes());
    out[24..32].copy_from_slice(&meta.capture_ts_us.to_le_bytes());
    Ok(out)
}

/// Decode a 32-byte `RMC2` little-endian header.
pub fn decode_frame_header(buf: &[u8]) -> Option<ComputerBinaryFrameMeta> {
    if buf.len() < COMPUTER_FRAME_HEADER_BYTES {
        return None;
    }
    let magic = u32::from_le_bytes(buf[0..4].try_into().ok()?);
    if magic != COMPUTER_FRAME_MAGIC {
        return None;
    }
    let version = buf[4];
    if version != COMPUTER_FRAME_VERSION {
        return None;
    }
    let codec = EncodedCodec::from_wire_id(buf[5])?;
    let flags = buf[6];
    let frame_seq = u32::from_le_bytes(buf[8..12].try_into().ok()?);
    let geometry_epoch = u32::from_le_bytes(buf[12..16].try_into().ok()?);
    let width = u16::from_le_bytes(buf[16..18].try_into().ok()?);
    let height = u16::from_le_bytes(buf[18..20].try_into().ok()?);
    let payload_len = u32::from_le_bytes(buf[20..24].try_into().ok()?);
    if !(1..=COMPUTER_FRAME_MAX_DIMENSION).contains(&width)
        || !(1..=COMPUTER_FRAME_MAX_DIMENSION).contains(&height)
        || payload_len as usize > COMPUTER_FRAME_MAX_BYTES
    {
        return None;
    }
    let capture_ts_us = u64::from_le_bytes(buf[24..32].try_into().ok()?);
    Some(ComputerBinaryFrameMeta {
        version,
        codec,
        flags,
        frame_seq,
        geometry_epoch,
        width,
        height,
        payload_len,
        capture_ts_us,
    })
}

/// Encode `[32-byte RMC2 Header] + [payload]`.
pub fn encode_frame_packet(meta: &ComputerBinaryFrameMeta, payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() != meta.payload_len as usize {
        bail!(
            "payload length {} does not match meta.payload_len {}",
            payload.len(),
            meta.payload_len
        );
    }
    let header = encode_frame_header(meta)?;
    let mut packet = Vec::with_capacity(COMPUTER_FRAME_HEADER_BYTES + payload.len());
    packet.extend_from_slice(&header);
    packet.extend_from_slice(payload);
    Ok(packet)
}

/// Prefix a cropped ROI image payload with its 8-byte little-endian placement header
/// `[roi_x: u16, roi_y: u16, full_width: u16, full_height: u16]` so receivers can composite
/// the lossless patch onto the exact region of the full video frame.
pub fn encode_roi_payload(roi_x: u16, roi_y: u16, full_width: u16, full_height: u16, image_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(COMPUTER_ROI_HEADER_BYTES + image_bytes.len());
    out.extend_from_slice(&roi_x.to_le_bytes());
    out.extend_from_slice(&roi_y.to_le_bytes());
    out.extend_from_slice(&full_width.to_le_bytes());
    out.extend_from_slice(&full_height.to_le_bytes());
    out.extend_from_slice(image_bytes);
    out
}

/// Decode the 8-byte little-endian ROI placement header from a `COMPUTER_FRAME_FLAG_ROI_REFRESH` payload.
pub fn decode_roi_header(payload: &[u8]) -> Option<(u16, u16, u16, u16)> {
    if payload.len() < COMPUTER_ROI_HEADER_BYTES {
        return None;
    }
    let x = u16::from_le_bytes(payload[0..2].try_into().ok()?);
    let y = u16::from_le_bytes(payload[2..4].try_into().ok()?);
    let full_w = u16::from_le_bytes(payload[4..6].try_into().ok()?);
    let full_h = u16::from_le_bytes(payload[6..8].try_into().ok()?);
    (full_w > 0 && full_h > 0).then_some((x, y, full_w, full_h))
}

pub fn monotonic_now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

// ── NativeVideoSource Trait ───────────────────────────────────────────────────

fn default_audio_opus() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecondaryRenditionConfig {
    pub width: u32,
    pub height: u32,
    pub max_fps: u32,
    pub max_bitrate_bps: u32,
    pub preferred_codec: EncodedCodec,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoSourceConfig {
    pub width: u32,
    pub height: u32,
    pub max_fps: u32,
    pub max_bitrate_bps: u32,
    pub preferred_codec: EncodedCodec,
    pub exclude_overlay: bool,
    pub hide_system_cursor: bool,
    #[serde(default)]
    pub sharp_text: bool,
    /// Opt-in hardware high-chroma HEVC (4:4:4 / 4:2:2 10-bit on Apple Silicon) when both
    /// `sharp_text` is enabled and the viewer confirms HEVC Range Extensions decode support.
    #[serde(default)]
    pub hevc_high_chroma: bool,
    #[serde(default)]
    pub audio_enabled: bool,
    #[serde(default = "default_audio_opus")]
    pub audio_opus: bool,
    #[serde(default)]
    pub dynamic_smooth_120: bool,
    #[serde(default)]
    pub secondary_rendition: Option<SecondaryRenditionConfig>,
}

impl Default for VideoSourceConfig {
    fn default() -> Self {
        Self {
            width: 1440,
            height: 900,
            max_fps: 60,
            max_bitrate_bps: 8_000_000,
            preferred_codec: EncodedCodec::H264AnnexB,
            exclude_overlay: true,
            hide_system_cursor: true,
            sharp_text: false,
            hevc_high_chroma: false,
            audio_enabled: false,
            audio_opus: true,
            dynamic_smooth_120: false,
            secondary_rendition: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EncodedUnit {
    pub codec: EncodedCodec,
    pub is_keyframe: bool,
    pub is_config_change: bool,
    /// True when `data` is prefixed with the 8-byte ROI placement header (`encode_roi_payload`),
    /// allowing native sources to emit automatic dirty-region lossless crops for static refreshes.
    pub is_roi: bool,
    pub width: u16,
    pub height: u16,
    pub capture_ts_us: u64,
    pub encode_us: u64,
    pub geometry_epoch: u32,
    pub data: Vec<u8>,
}

/// Read an already protected, full window sample without borrowing the encoder.
/// The reader must retain neither the stream nor a second queue of frames.
pub struct WindowFrameRequest {
    pub owner_pid: i64,
    pub geometry_epoch: u32,
    pub after_us: u64,
}

pub struct WindowFrame {
    pub pixels: crate::image_utils::RgbaFrame,
    pub capture_ts_us: u64,
}

pub type WindowFrameReader = Arc<dyn Fn(WindowFrameRequest) -> Option<WindowFrame> + Send + Sync>;

const MAX_VISION_FRAME_AGE_US: u64 = 180_000;

#[async_trait]
pub trait NativeVideoSource: Send + Sync {
    async fn start(&mut self, config: VideoSourceConfig) -> Result<()>;
    async fn reconfigure(&mut self, config: VideoSourceConfig) -> Result<()>;
    /// Only called with an active subscriber. A source can request a bounded recovery
    /// using its pinned target and the most recent negotiated configuration.
    fn recovery_due(&self) -> bool {
        false
    }
    /// Wait for next dirty frame or timeout; returns `None` if unchanged (VFR 0 FPS).
    async fn next_unit(&mut self, timeout: Duration) -> Result<Option<EncodedUnit>>;
    /// Drain an available secondary observer rendition unit (if hardware dual-rendition is active).
    fn try_recv_observer_unit(&mut self) -> Option<EncodedUnit> {
        None
    }
    /// Capture a single crisp lossless frame (WebP/PNG) for static 250ms sharpen or ROI refresh.
    async fn capture_lossless(&mut self, roi: Option<[f32; 4]>) -> Result<EncodedUnit>;
    /// Prepare a lossless refresh without preventing the stream from reading new video.
    fn start_lossless_refresh(&self, _roi: Option<[f32; 4]>) -> Option<tokio::task::JoinHandle<Result<EncodedUnit>>> {
        None
    }
    fn request_keyframe(&mut self);
    fn current_geometry_epoch(&self) -> u32;
    fn window_frame_reader(&self) -> Option<WindowFrameReader> {
        None
    }
    fn take_pipeline_stats(&mut self, _seconds: f64) -> Option<StreamPipelineStats> {
        None
    }
    async fn stop(&mut self) -> Result<()>;
}

/// Factory that creates a platform [`NativeVideoSource`] for a `target_id`.
#[async_trait]
pub trait VideoSourceFactory: Send + Sync {
    async fn open_source(&self, target_id: &str) -> Result<Box<dyn NativeVideoSource>>;
}

// ── StreamEngine Types & Notifications ────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOpenParams {
    pub target_id: String,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub max_fps: Option<u32>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default)]
    pub max_bitrate_bps: Option<u32>,
    #[serde(default)]
    pub lossless_delay_ms: Option<u64>,
    #[serde(default)]
    pub chroma_mode: Option<String>,
    #[serde(default)]
    pub hevc_high_chroma: Option<bool>,
    #[serde(default)]
    pub audio_enabled: Option<bool>,
    #[serde(default)]
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub media_channel_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOpenInfo {
    pub stream_id: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub geometry_epoch: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamConfigUpdate {
    #[serde(default)]
    pub max_fps: Option<u32>,
    /// Preserve the high-refresh capture budget when only the viewer's rate is capped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dynamic_smooth_120: Option<bool>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default)]
    pub max_bitrate_bps: Option<u32>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub lossless_delay_ms: Option<u64>,
    #[serde(default)]
    pub chroma_mode: Option<String>,
    #[serde(default)]
    pub hevc_high_chroma: Option<bool>,
    #[serde(default)]
    pub audio_enabled: Option<bool>,
    #[serde(default)]
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub roi: Option<[f32; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStatsEvent {
    pub stream_id: String,
    pub fps: f64,
    pub encode_us: u64,
    pub bitrate_bps: u64,
    pub geometry_epoch: u32,
    pub dropped_frames: u64,
    pub idle_paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pipeline: Option<StreamPipelineStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamPipelineStats {
    pub capture_fps: f64,
    pub submitted_fps: f64,
    pub encoded_fps: f64,
    pub encode_latency_us: u64,
}

const DAMAGE_NOTIFICATION_INTERVAL: Duration = Duration::from_millis(33);
const REGION_REFRESH_SETTLE: Duration = Duration::from_millis(100);
const STREAM_KEYFRAME_REQUEST_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DamageRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DamageEvent {
    pub target_id: String,
    pub geometry_epoch: u32,
    pub dirty_rects: Vec<DamageRect>,
}

#[derive(Debug, Clone)]
pub enum StreamEngineEvent {
    Stats(StreamStatsEvent),
    Damage(DamageEvent),
}

/// Complete framed media packet ready to send verbatim on the binary Media Pipe.
#[derive(Debug, Clone)]
pub struct StreamFramePacket {
    pub meta: ComputerBinaryFrameMeta,
    pub packet_bytes: Arc<Vec<u8>>,
}

struct SubscriberSlot {
    id: u64,
    video_tx: mpsc::Sender<StreamFramePacket>,
    audio_tx: mpsc::Sender<StreamFramePacket>,
    recovery: SubscriberRecovery,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SubscriberRecovery {
    Continuous,
    WaitingForCapacity,
    KeyframeRequested,
}

struct StreamShared {
    stream_id: String,
    target_id: String,
    config: RwLock<VideoSourceConfig>,
    lossless_delay_ms: AtomicU64,
    idle_encoder_release_s: AtomicU64,
    geometry_epoch: AtomicU32,
    generation: AtomicU32,
    frame_seq: AtomicU32,
    last_video_frame_seq: AtomicU32,
    region_rev: AtomicU32,
    audio_seq: AtomicU32,
    dropped_frames: AtomicU64,
    idle_paused: AtomicBool,
    closed: AtomicBool,
    keyframe_requested: AtomicBool,
    pending_reconfigure: AtomicBool,
    pending_roi: Mutex<Option<[f32; 4]>>,
    subscribers: std::sync::Mutex<Vec<SubscriberSlot>>,
    subscriber_count: AtomicUsize,
    next_subscriber_id: AtomicU64,
    media_hub: Arc<SubscriberHub>,
    ai_vision_hub: Arc<crate::ai_vision::AiVisionHub>,
    /// Pulling an image briefly retains full-frame refreshes from the active
    /// viewer. It never starts a new stream or keeps an idle viewer awake.
    vision_pull_until_us: AtomicU64,
    window_reader: std::sync::Mutex<Option<WindowFrameReader>>,
    rendition_graph: std::sync::Mutex<RenditionGraph>,
    wake: Arc<Notify>,
}

impl StreamShared {
    fn total_subscriber_count(&self) -> usize {
        self.subscriber_count.load(Ordering::Acquire)
            + self.media_hub.subscriber_count()
            + self.ai_vision_hub.subscriber_count()
    }

    /// True iff at least one active UDS Media Pipe subscriber or in-process `SubscriberHub`
    /// subscriber actually consumes static lossless refreshes.
    fn any_subscriber_wants_lossless(&self) -> bool {
        if self.subscriber_count.load(Ordering::Acquire) > 0 {
            return true;
        }
        let snap = self.media_hub.capabilities_snapshot();
        DemandSummary::from_subscribers(snap.values(), false).needs_lossless
    }

    async fn fan_out_async(&self, packet: StreamFramePacket, media_frame: Option<MediaFrame>) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        if !packet.meta.codec.is_audio() {
            let anchor = crate::ai_vision::FrameAnchor {
                frame_seq: u64::from(packet.meta.frame_seq),
                capture_ts_us: packet.meta.capture_ts_us,
                geometry_epoch: packet.meta.geometry_epoch,
                display_id: self.ai_vision_hub.fence().display_id(),
                cursor_nx: None,
                cursor_ny: None,
            };
            let full_still = packet.meta.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH == 0
                && matches!(packet.meta.codec, EncodedCodec::Jpeg | EncodedCodec::PngLossless);
            let retain_still = full_still
                && media_frame.is_some()
                && self.vision_pull_until_us.load(Ordering::Acquire) > monotonic_now_us();
            if (self.ai_vision_hub.subscriber_count() > 0 || retain_still)
                && packet.meta.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH == 0
            {
                let bytes = media_frame
                    .as_ref()
                    .map(|f| f.payload.clone())
                    .unwrap_or_else(|| Bytes::copy_from_slice(&packet.packet_bytes));
                let ai_frame = crate::ai_vision::AiVisionFrame {
                    anchor,
                    payload: crate::ai_vision::AiVisionFramePayload::Encoded {
                        codec: packet.meta.codec,
                        width: u32::from(packet.meta.width),
                        height: u32::from(packet.meta.height),
                        bytes,
                    },
                    digest: None,
                    is_heartbeat: false,
                };
                self.ai_vision_hub.push_frame(ai_frame, true);
            } else {
                self.ai_vision_hub.record_anchor_only(&anchor);
            }
        }
        if let Some(frame) = media_frame {
            let report = self.media_hub.dispatch(&frame);
            if report.request_keyframe_primary || report.request_keyframe_observer {
                self.keyframe_requested.store(true, Ordering::Release);
            }
            if report.dropped > 0 {
                self.dropped_frames.fetch_add(report.dropped as u64, Ordering::Relaxed);
            }
        }
        let mut subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
        Self::deliver(
            &mut subs,
            &self.dropped_frames,
            &self.subscriber_count,
            &self.keyframe_requested,
            packet,
        );
    }

    fn deliver(
        subs: &mut Vec<SubscriberSlot>,
        dropped_frames: &AtomicU64,
        subscriber_count: &AtomicUsize,
        keyframe_requested: &AtomicBool,
        packet: StreamFramePacket,
    ) {
        subs.retain(|slot| !slot.video_tx.is_closed());
        subscriber_count.store(subs.len(), Ordering::Release);
        if packet.meta.codec.is_audio() {
            // Audio rides its own bounded channel so bursty audio packets can never
            // displace video frames or trigger video IDR recovery storms.
            for slot in subs.iter_mut() {
                let _ = slot.audio_tx.try_send(packet.clone());
            }
            return;
        }
        let video = matches!(packet.meta.codec, EncodedCodec::H264AnnexB | EncodedCodec::HevcAnnexB);
        let keyframe = video && packet.meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME != 0;
        for slot in subs.iter_mut() {
            if video && !keyframe && slot.recovery != SubscriberRecovery::Continuous {
                if slot.recovery == SubscriberRecovery::WaitingForCapacity && slot.video_tx.capacity() > 0 {
                    keyframe_requested.store(true, Ordering::Release);
                    slot.recovery = SubscriberRecovery::KeyframeRequested;
                }
                dropped_frames.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            match slot.video_tx.try_send(packet.clone()) {
                Ok(()) => {
                    if keyframe {
                        slot.recovery = SubscriberRecovery::Continuous;
                    }
                }
                Err(mpsc::error::TrySendError::Full(_)) => {
                    if video {
                        slot.recovery = SubscriberRecovery::WaitingForCapacity;
                    }
                    dropped_frames.fetch_add(1, Ordering::Relaxed);
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {}
            }
        }
    }
}

/// Active media subscription for one subscriber. Dropping it decrements the
/// ref-count and triggers the idle timer when the last viewer leaves.
pub struct StreamSubscription {
    pub stream_id: String,
    sub_id: u64,
    shared: Arc<StreamShared>,
    video_rx: mpsc::Receiver<StreamFramePacket>,
    audio_rx: mpsc::Receiver<StreamFramePacket>,
}

impl StreamSubscription {
    pub async fn recv(&mut self) -> Option<StreamFramePacket> {
        tokio::select! {
            pkt = self.video_rx.recv() => pkt,
            pkt = self.audio_rx.recv() => match pkt {
                Some(p) => Some(p),
                None => self.video_rx.recv().await,
            },
        }
    }
}

impl Drop for StreamSubscription {
    fn drop(&mut self) {
        let sub_id = self.sub_id;
        // Close receivers immediately and deterministically update subscriber_count
        // under the synchronous lock so `subs.len()` is always authoritative.
        self.video_rx.close();
        self.audio_rx.close();
        let mut subs = self.shared.subscribers.lock().unwrap_or_else(|p| p.into_inner());
        subs.retain(|s| s.id != sub_id && !s.video_tx.is_closed());
        self.shared.subscriber_count.store(subs.len(), Ordering::Release);
        drop(subs);
        self.shared.wake.notify_one();
    }
}

struct ManagedStream {
    shared: Arc<StreamShared>,
    // True only when the source confirmed shutdown.
    task: tokio::task::JoinHandle<bool>,
}

impl ManagedStream {
    fn close(&self) {
        self.shared.closed.store(true, Ordering::Release);
        // There is one run loop. Preserve a wake even if it has not yet
        // parked after dropping an idle encoder.
        self.shared.wake.notify_one();
    }

    async fn finish(mut self, timeout: Duration) -> bool {
        match tokio::time::timeout(timeout, &mut self.task).await {
            Ok(result) => result.unwrap_or(false),
            Err(_) => {
                self.task.abort();
                false
            }
        }
    }
}

async fn start_source(
    factory: &Arc<dyn VideoSourceFactory>,
    target_id: &str,
    config: VideoSourceConfig,
) -> Result<Box<dyn NativeVideoSource>> {
    let mut source = factory.open_source(target_id).await?;
    source.start(config).await?;
    Ok(source)
}

/// Manages active V2 media streams, ref-counted subscribers, VFR pacing,
/// 250ms static lossless refresh, and 30s idle encoder release.
pub struct StreamEngine {
    factory: Arc<dyn VideoSourceFactory>,
    streams: Mutex<HashMap<String, ManagedStream>>,
    cancel_open: tokio::sync::watch::Sender<()>,
    events_tx: broadcast::Sender<StreamEngineEvent>,
    default_idle_release_s: AtomicU64,
    default_capture_exclusion: AtomicBool,
    base_geometry_epoch: AtomicU32,
}

impl StreamEngine {
    pub fn new(factory: Arc<dyn VideoSourceFactory>) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(256);
        Arc::new(Self {
            factory,
            streams: Mutex::new(HashMap::new()),
            cancel_open: tokio::sync::watch::Sender::new(()),
            events_tx,
            default_idle_release_s: AtomicU64::new(DEFAULT_IDLE_ENCODER_RELEASE_S),
            default_capture_exclusion: AtomicBool::new(true),
            base_geometry_epoch: AtomicU32::new(1),
        })
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<StreamEngineEvent> {
        self.events_tx.subscribe()
    }

    pub fn set_default_idle_encoder_release_s(&self, secs: u64) {
        self.default_idle_release_s.store(secs.clamp(1, 600), Ordering::Relaxed);
    }

    pub fn set_default_capture_exclusion(&self, exclude: bool) {
        self.default_capture_exclusion.store(exclude, Ordering::Relaxed);
    }

    /// Synchronize daemon-wide `geometry_epoch` so RMC2 stream frames and
    /// `targets.list` always share one monotonic epoch counter.
    pub async fn sync_geometry_epoch(&self, epoch: u32) {
        self.base_geometry_epoch.fetch_max(epoch, Ordering::AcqRel);
        let guard = self.streams.lock().await;
        for managed in guard.values() {
            managed.shared.geometry_epoch.fetch_max(epoch, Ordering::AcqRel);
            managed.shared.ai_vision_hub.advance_geometry_epoch(epoch);
        }
    }

    pub async fn open_stream(&self, params: StreamOpenParams) -> Result<StreamOpenInfo> {
        // close_all must also retire sources that have no stream ID yet.
        let mut cancelled = self.cancel_open.subscribe();
        let preferred_codec = params
            .codec
            .as_deref()
            .map(EncodedCodec::from_preference)
            .unwrap_or(EncodedCodec::H264AnnexB);
        let config = VideoSourceConfig {
            width: params
                .max_width
                .unwrap_or(1440)
                .clamp(64, u32::from(COMPUTER_FRAME_MAX_DIMENSION)),
            height: params
                .max_height
                .unwrap_or(900)
                .clamp(64, u32::from(COMPUTER_FRAME_MAX_DIMENSION)),
            max_fps: params.max_fps.unwrap_or(60).clamp(1, 120),
            max_bitrate_bps: params.max_bitrate_bps.unwrap_or(8_000_000).clamp(100_000, 100_000_000),
            preferred_codec,
            exclude_overlay: self.default_capture_exclusion.load(Ordering::Relaxed),
            hide_system_cursor: true,
            sharp_text: params.chroma_mode.as_deref() == Some("444"),
            hevc_high_chroma: params.hevc_high_chroma.unwrap_or(false),
            audio_enabled: params.audio_enabled.unwrap_or(false),
            audio_opus: params.audio_codec.as_deref() != Some("pcm16"),
            dynamic_smooth_120: params.max_fps.unwrap_or(60) > 60,
            secondary_rendition: None,
        };
        let source = tokio::select! {
            biased;
            _ = cancelled.changed() => bail!("stream closed during startup"),
            opened = start_source(&self.factory, &params.target_id, config.clone()) => opened?,
        };
        // Serialize publication with close_all. Do not spawn a detached task
        // before an interruptible lock acquisition (e.g. JSON-RPC cancellation).
        let mut streams = self.streams.lock().await;
        if cancelled.has_changed().unwrap_or(true) {
            bail!("stream closed during startup");
        }
        let initial_epoch = source
            .current_geometry_epoch()
            .max(self.base_geometry_epoch.load(Ordering::Acquire));
        let stream_id = format!("stream-{}", uuid::Uuid::new_v4().simple());
        let display_id = params
            .target_id
            .strip_prefix("display:")
            .and_then(|s| s.parse::<u32>().ok());
        let wake = Arc::new(Notify::new());
        let ai_vision_hub = crate::ai_vision::AiVisionHub::with_wake(display_id, initial_epoch, Arc::clone(&wake));

        let shared = Arc::new(StreamShared {
            stream_id: stream_id.clone(),
            target_id: params.target_id,
            config: RwLock::new(config.clone()),
            lossless_delay_ms: AtomicU64::new(params.lossless_delay_ms.unwrap_or(DEFAULT_LOSSLESS_DELAY_MS)),
            idle_encoder_release_s: AtomicU64::new(self.default_idle_release_s.load(Ordering::Relaxed)),
            geometry_epoch: AtomicU32::new(initial_epoch),
            generation: AtomicU32::new(1),
            frame_seq: AtomicU32::new(0),
            last_video_frame_seq: AtomicU32::new(0),
            region_rev: AtomicU32::new(0),
            audio_seq: AtomicU32::new(0),
            dropped_frames: AtomicU64::new(0),
            idle_paused: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            keyframe_requested: AtomicBool::new(true),
            pending_reconfigure: AtomicBool::new(false),
            pending_roi: Mutex::new(None),
            subscribers: std::sync::Mutex::new(Vec::new()),
            subscriber_count: AtomicUsize::new(0),
            next_subscriber_id: AtomicU64::new(1),
            media_hub: Arc::new(SubscriberHub::new()),
            ai_vision_hub,
            vision_pull_until_us: AtomicU64::new(0),
            window_reader: std::sync::Mutex::new(source.window_frame_reader()),
            rendition_graph: std::sync::Mutex::new(RenditionGraph::new(RenditionGraphConfig::default())),
            wake,
        });

        let task = tokio::spawn(run_stream_loop(
            Arc::clone(&shared),
            Arc::clone(&self.factory),
            source,
            self.events_tx.clone(),
        ));

        streams.insert(
            stream_id.clone(),
            ManagedStream {
                shared: Arc::clone(&shared),
                task,
            },
        );

        Ok(StreamOpenInfo {
            stream_id,
            width: config.width,
            height: config.height,
            codec: config.preferred_codec.as_str().to_owned(),
            geometry_epoch: initial_epoch,
        })
    }

    /// Subscribe directly in-process via zero-copy `Bytes` (`ramulus-media-core::SubscriberHub`),
    /// bypassing the UDS Media Pipe for `ramulus-media-rtc`, `ramulus-media-transport`, and `ramulus-relay-core`.
    pub async fn subscribe_media(
        &self,
        stream_id: &str,
        caps: SubscriberCapabilities,
        device_grant_id: Option<String>,
        rendition: RenditionId,
    ) -> Result<MediaSubscription> {
        let shared = {
            let guard = self.streams.lock().await;
            guard
                .get(stream_id)
                .map(|m| Arc::clone(&m.shared))
                .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?
        };
        if shared.closed.load(Ordering::Acquire) {
            bail!("stream {stream_id} is closed");
        }
        let assigned = {
            let now_ms = monotonic_now_us() / 1000;
            let cfg = shared.config.read().await.clone();
            let (want_secondary, assigned_rendition) = {
                let mut graph = shared.rendition_graph.lock().unwrap_or_else(|p| p.into_inner());
                graph.update_config(RenditionGraphConfig {
                    source_width: cfg.width,
                    source_height: cfg.height,
                    host_prefers_hevc: cfg.preferred_codec == EncodedCodec::HevcAnnexB,
                    ..RenditionGraphConfig::default()
                });
                let mut snapshot = shared.media_hub.capabilities_map();
                let pending_key = "__pending__".to_owned();
                snapshot.insert(pending_key.clone(), caps.clone());
                let plan = graph.reconcile(&snapshot, now_ms);
                let sec = plan.observer.map(|obs| SecondaryRenditionConfig {
                    width: obs.width,
                    height: obs.height,
                    max_fps: obs.max_fps,
                    max_bitrate_bps: obs.max_bitrate_bps,
                    preferred_codec: match obs.codec {
                        MediaEncodedCodec::HevcAnnexB => EncodedCodec::HevcAnnexB,
                        _ => EncodedCodec::H264AnnexB,
                    },
                });
                let r = if rendition == RenditionId::Primary {
                    plan.assignments
                        .get(&pending_key)
                        .copied()
                        .unwrap_or(RenditionId::Primary)
                } else {
                    rendition
                };
                (sec, r)
            };
            if cfg.secondary_rendition != want_secondary {
                shared.config.write().await.secondary_rendition = want_secondary;
                shared.pending_reconfigure.store(true, Ordering::Release);
            }
            assigned_rendition
        };
        let sub = shared.media_hub.subscribe(caps, device_grant_id, assigned);
        shared.keyframe_requested.store(true, Ordering::Release);
        shared.wake.notify_one();
        Ok(sub)
    }

    /// Instantly revoke every in-process media subscription belonging to `device_grant_id`.
    pub async fn revoke_device_media(&self, device_grant_id: &str) -> usize {
        let guard = self.streams.lock().await;
        let mut total = 0;
        for managed in guard.values() {
            let removed = managed.shared.media_hub.revoke_device(device_grant_id);
            if removed > 0 {
                total += removed;
                managed.shared.wake.notify_one();
            }
        }
        total
    }

    pub async fn subscribe(&self, stream_id: &str) -> Result<StreamSubscription> {
        let shared = {
            let guard = self.streams.lock().await;
            guard
                .get(stream_id)
                .map(|m| Arc::clone(&m.shared))
                .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?
        };
        // Keep generous burst headroom while isolating audio onto its own queue.
        let capacity = if shared.config.read().await.max_fps > 60 {
            HIGH_REFRESH_SUBSCRIBER_QUEUE_CAPACITY
        } else {
            SUBSCRIBER_QUEUE_CAPACITY
        };
        let (video_tx, video_rx) = mpsc::channel(capacity);
        let (audio_tx, audio_rx) = mpsc::channel(AUDIO_SUBSCRIBER_QUEUE_CAPACITY);
        let sub_id = shared.next_subscriber_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut subs = shared.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            if shared.closed.load(Ordering::Acquire) {
                bail!("stream {stream_id} is closed");
            }
            subs.retain(|s| !s.video_tx.is_closed());
            subs.push(SubscriberSlot {
                id: sub_id,
                video_tx,
                audio_tx,
                recovery: SubscriberRecovery::KeyframeRequested,
            });
            shared.subscriber_count.store(subs.len(), Ordering::Release);
        }
        shared.keyframe_requested.store(true, Ordering::Release);
        shared.wake.notify_one();

        Ok(StreamSubscription {
            stream_id: stream_id.to_owned(),
            sub_id,
            shared,
            video_rx,
            audio_rx,
        })
    }

    pub async fn reconfigure(&self, stream_id: &str, update: StreamConfigUpdate) -> Result<()> {
        let shared = {
            let guard = self.streams.lock().await;
            guard
                .get(stream_id)
                .map(|m| Arc::clone(&m.shared))
                .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?
        };
        let config_changed = {
            let mut cfg = shared.config.write().await;
            let previous = cfg.clone();
            if let Some(fps) = update.max_fps {
                cfg.max_fps = fps.clamp(1, 120);
                cfg.dynamic_smooth_120 = cfg.max_fps > 60 || update.dynamic_smooth_120.unwrap_or(false);
            }
            if let Some(w) = update.max_width {
                cfg.width = w.clamp(64, u32::from(COMPUTER_FRAME_MAX_DIMENSION));
            }
            if let Some(h) = update.max_height {
                cfg.height = h.clamp(64, u32::from(COMPUTER_FRAME_MAX_DIMENSION));
            }
            if let Some(bps) = update.max_bitrate_bps {
                cfg.max_bitrate_bps = bps.clamp(100_000, 100_000_000);
            }
            if let Some(codec) = update.codec.as_deref() {
                cfg.preferred_codec = EncodedCodec::from_preference(codec);
            }
            if let Some(chroma) = update.chroma_mode.as_deref() {
                cfg.sharp_text = chroma == "444";
            }
            if let Some(high_chroma) = update.hevc_high_chroma {
                cfg.hevc_high_chroma = high_chroma;
            }
            if let Some(audio) = update.audio_enabled {
                cfg.audio_enabled = audio;
            }
            if let Some(codec) = update.audio_codec.as_deref() {
                cfg.audio_opus = codec != "pcm16";
            }
            *cfg != previous
        };
        let delay_changed = update
            .lossless_delay_ms
            .is_some_and(|delay| shared.lossless_delay_ms.swap(delay, Ordering::AcqRel) != delay);
        if config_changed || delay_changed {
            shared.generation.fetch_add(1, Ordering::AcqRel);
            shared.pending_reconfigure.store(true, Ordering::Release);
        }
        if let Some(roi) = update.roi {
            *shared.pending_roi.lock().await = Some(roi);
        }
        shared.wake.notify_one();
        Ok(())
    }

    pub async fn request_idr(&self, stream_id: &str) -> Result<()> {
        let shared = {
            let guard = self.streams.lock().await;
            guard
                .get(stream_id)
                .map(|m| Arc::clone(&m.shared))
                .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?
        };
        shared.keyframe_requested.store(true, Ordering::Release);
        shared.wake.notify_one();
        Ok(())
    }

    pub async fn close_stream(&self, stream_id: &str) -> Result<bool> {
        let managed = self.streams.lock().await.remove(stream_id);
        let Some(managed) = managed else {
            return Ok(false);
        };
        managed.close();
        Ok(managed.finish(Duration::from_secs(2)).await)
    }

    pub async fn close_all(&self) {
        let entries = {
            let mut streams = self.streams.lock().await;
            self.cancel_open.send_replace(());
            std::mem::take(&mut *streams)
        };
        // Fence every stream before waiting for the first shutdown.
        for stream in entries.values() {
            stream.close();
        }
        for stream in entries.into_values() {
            stream.finish(Duration::from_secs(1)).await;
        }
    }

    pub async fn current_geometry_epoch(&self, stream_id: &str) -> Option<u32> {
        let guard = self.streams.lock().await;
        guard
            .get(stream_id)
            .map(|m| m.shared.geometry_epoch.load(Ordering::Acquire))
    }

    pub async fn is_idle_paused(&self, stream_id: &str) -> Option<bool> {
        let guard = self.streams.lock().await;
        guard
            .get(stream_id)
            .map(|m| m.shared.idle_paused.load(Ordering::Acquire))
    }

    /// Access the [`crate::ai_vision::AiVisionHub`] bound to an open stream.
    pub async fn ai_vision_hub(&self, stream_id: &str) -> Option<Arc<crate::ai_vision::AiVisionHub>> {
        let guard = self.streams.lock().await;
        guard.get(stream_id).map(|m| Arc::clone(&m.shared.ai_vision_hub))
    }

    /// Copy on demand, outside the stream registry and off the media runtime.
    /// Reject the result if the window, stream or configuration changed mid-copy.
    pub async fn recent_window_frame(
        &self,
        stream_id: &str,
        target_id: &str,
        owner_pid: i64,
        epoch: u32,
        policy_since_us: u64,
    ) -> Option<WindowFrame> {
        let shared = Arc::clone(&self.streams.lock().await.get(stream_id)?.shared);
        let valid = || {
            !shared.closed.load(Ordering::Acquire)
                && !shared.idle_paused.load(Ordering::Acquire)
                && shared.target_id == target_id
                && shared.geometry_epoch.load(Ordering::Acquire) == epoch
        };
        if !valid() || !target_id.starts_with("window:") || owner_pid <= 0 {
            return None;
        }
        let reader = shared.window_reader.lock().ok()?.clone()?;
        let request = WindowFrameRequest {
            owner_pid,
            geometry_epoch: epoch,
            after_us: policy_since_us.max(monotonic_now_us().saturating_sub(MAX_VISION_FRAME_AGE_US)),
        };
        let read = Arc::clone(&reader);
        let frame = tokio::task::spawn_blocking(move || read(request)).await.ok()??;
        if !valid()
            || frame.capture_ts_us <= policy_since_us
            || monotonic_now_us().checked_sub(frame.capture_ts_us)? > MAX_VISION_FRAME_AGE_US
            || !Arc::ptr_eq(&reader, shared.window_reader.lock().ok()?.as_ref()?)
        {
            return None;
        }
        Some(frame)
    }

    /// Reuse a full protected still only on its own unchanged stream. The
    /// capture timestamp and sequence must both refer to the latest picture.
    pub async fn recent_vision_still(
        &self,
        stream_id: &str,
        target_id: &str,
        epoch: u32,
        display_id: Option<u32>,
        policy_since_us: u64,
    ) -> Option<crate::ai_vision::AiVisionFrame> {
        let streams = self.streams.lock().await;
        let shared = &streams.get(stream_id)?.shared;
        if shared.closed.load(Ordering::Acquire)
            || shared.target_id != target_id
            || shared.geometry_epoch.load(Ordering::Acquire) != epoch
        {
            return None;
        }
        let now = monotonic_now_us();
        shared
            .vision_pull_until_us
            .store(now.saturating_add(4_000_000), Ordering::Release);
        let hub = &shared.ai_vision_hub;
        let latest = hub.latest_frame()?;
        let anchor = &latest.anchor;
        if anchor.geometry_epoch != epoch
            || anchor.display_id != display_id
            || anchor.capture_ts_us <= policy_since_us
            || now.checked_sub(anchor.capture_ts_us)? > MAX_VISION_FRAME_AGE_US
            || hub.fence().latest_frame_seq() != Some(anchor.frame_seq)
            || hub.fence().latest_capture_ts_us() != anchor.capture_ts_us
            || !matches!(
                &latest.payload,
                crate::ai_vision::AiVisionFramePayload::Encoded {
                    codec: EncodedCodec::PngLossless | EncodedCodec::Jpeg,
                    ..
                }
            )
        {
            return None;
        }
        Some(latest)
    }

    /// Subscribe to damage-gated masked AI vision frames on an open stream.
    pub async fn subscribe_ai_vision(
        &self,
        stream_id: &str,
        config: crate::ai_vision::AiVisionConfig,
    ) -> Result<crate::ai_vision::AiVisionSubscriber> {
        let shared = {
            let guard = self.streams.lock().await;
            guard
                .get(stream_id)
                .map(|m| Arc::clone(&m.shared))
                .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?
        };
        if shared.closed.load(Ordering::Acquire) {
            bail!("stream {stream_id} is closed");
        }
        Ok(shared.ai_vision_hub.subscribe(config))
    }

    /// Validate an action's [`crate::ai_vision::FrameAnchor`] against the stream's
    /// live [`crate::ai_vision::DisplayFrameFence`].
    pub async fn validate_frame_anchor(
        &self,
        stream_id: &str,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
    ) -> Result<std::result::Result<(), crate::ai_vision::StaleFrameNack>> {
        let hub = self
            .ai_vision_hub(stream_id)
            .await
            .ok_or_else(|| anyhow!("unknown stream_id: {stream_id}"))?;
        Ok(hub.validate_frame_anchor(observed_seq, expected_epoch, max_age_us))
    }
}

async fn run_stream_loop(
    shared: Arc<StreamShared>,
    factory: Arc<dyn VideoSourceFactory>,
    initial_source: Box<dyn NativeVideoSource>,
    events_tx: broadcast::Sender<StreamEngineEvent>,
) -> bool {
    struct LosslessRefresh {
        requested_for: Instant,
        geometry_epoch: u32,
        roi: Option<[f32; 4]>,
        task: tokio::task::JoinHandle<Result<EncodedUnit>>,
    }

    let mut source: Option<Box<dyn NativeVideoSource>> = Some(initial_source);
    let mut zero_viewers_since: Option<Instant> = None;
    let mut last_dirty_at = Instant::now();
    let mut lossless_sent_for_dirty = false;
    let mut last_video_codec: Option<EncodedCodec> = None;
    let mut lossless_refresh: Option<LosslessRefresh> = None;
    let mut stats_window_start = Instant::now();
    let mut stats_frames: u64 = 0;
    let mut stats_bytes: u64 = 0;
    let mut stats_encode_us_sum: u64 = 0;
    let mut pending_damage = None;
    let mut last_damage_sent = None::<Instant>;
    let mut last_keyframe_request = None::<Instant>;

    'stream: while !shared.closed.load(Ordering::Acquire) {
        if pending_damage.is_some()
            && last_damage_sent.is_none_or(|last| last.elapsed() >= DAMAGE_NOTIFICATION_INTERVAL)
        {
            if let Some((width, height, geometry_epoch)) = pending_damage.take() {
                let _ = events_tx.send(StreamEngineEvent::Damage(DamageEvent {
                    target_id: shared.target_id.clone(),
                    geometry_epoch,
                    dirty_rects: vec![DamageRect {
                        x: 0.0,
                        y: 0.0,
                        width,
                        height,
                    }],
                }));
                last_damage_sent = Some(Instant::now());
            }
        }
        let sub_count = shared.total_subscriber_count();
        if sub_count == 0 {
            let since = *zero_viewers_since.get_or_insert_with(Instant::now);
            let release_after = Duration::from_secs(shared.idle_encoder_release_s.load(Ordering::Relaxed));
            if source.is_some() && since.elapsed() >= release_after {
                if let Some(refresh) = lossless_refresh.take() {
                    refresh.task.abort();
                }
                if let Some(mut active) = source.take() {
                    *shared.window_reader.lock().unwrap_or_else(|p| p.into_inner()) = None;
                    if let Err(err) = active.stop().await {
                        tracing::warn!(stream_id = %shared.stream_id, %err, "idle source stop not confirmed");
                        shared.closed.store(true, Ordering::Release);
                        return false;
                    }
                }
                shared.idle_paused.store(true, Ordering::Release);
                let _ = events_tx.send(StreamEngineEvent::Stats(StreamStatsEvent {
                    stream_id: shared.stream_id.clone(),
                    fps: 0.0,
                    encode_us: 0,
                    bitrate_bps: 0,
                    geometry_epoch: shared.geometry_epoch.load(Ordering::Acquire),
                    dropped_frames: shared.dropped_frames.load(Ordering::Relaxed),
                    idle_paused: true,
                    pipeline: None,
                }));
            }

            // Sleep efficiently (0% GPU / <0.2% CPU) until a subscriber joins, stream closes,
            // or the idle encoder release timer fires.
            if source.is_some() {
                let remaining = release_after.saturating_sub(since.elapsed());
                let remaining = if pending_damage.is_some() {
                    remaining.min(DAMAGE_NOTIFICATION_INTERVAL)
                } else {
                    remaining
                };
                tokio::select! {
                    _ = shared.wake.notified() => {}
                    _ = tokio::time::sleep(remaining) => {}
                }
            } else {
                shared.wake.notified().await;
            }
            continue;
        }

        zero_viewers_since = None;

        // Re-create source if previously released after idle timeout.
        if source.is_none() {
            let cfg = shared.config.read().await.clone();
            let opening = start_source(&factory, &shared.target_id, cfg);
            tokio::pin!(opening);
            let result = loop {
                if shared.closed.load(Ordering::Acquire) {
                    // Cancellation fences publication, but a native worker
                    // can still be unwinding outside the runtime.
                    return false;
                }
                tokio::select! {
                    biased;
                    _ = shared.wake.notified() => continue,
                    result = &mut opening => break result,
                }
            };
            match result {
                Ok(mut reopened) => {
                    if shared.closed.load(Ordering::Acquire) {
                        return reopened.stop().await.is_ok();
                    }
                    *shared.window_reader.lock().unwrap_or_else(|p| p.into_inner()) = reopened.window_frame_reader();
                    shared.idle_paused.store(false, Ordering::Release);
                    shared.keyframe_requested.store(true, Ordering::Release);
                    last_keyframe_request = None;
                    lossless_sent_for_dirty = false;
                    last_dirty_at = Instant::now();
                    source = Some(reopened);
                }
                Err(err) => {
                    tracing::warn!(stream_id = %shared.stream_id, %err, "failed to reopen video source");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            }
        }

        let Some(active) = source.as_mut() else {
            continue;
        };

        // Drain any hardware secondary-rendition observer frames directly into SubscriberHub (RenditionId::Observer)
        // without touching the legacy primary UDS pipe or interrupting the primary controller.
        while let Some(obs_unit) = active.try_recv_observer_unit() {
            let mut obs_flags = 0u8;
            if obs_unit.is_keyframe {
                obs_flags |= COMPUTER_FRAME_FLAG_KEYFRAME;
            }
            if obs_unit.is_config_change {
                obs_flags |= COMPUTER_FRAME_FLAG_CONFIG_CHANGE;
            }
            if let Some((_, obs_frame)) =
                build_stream_packets_for_rendition(&shared, obs_unit, obs_flags, RenditionId::Observer)
            {
                shared.media_hub.dispatch(&obs_frame);
            }
        }

        // Reconcile secondary observer rendition lifecycle (10s idle release after last slow observer disconnects).
        {
            let now_ms = monotonic_now_us() / 1000;
            let cfg_snapshot = shared.config.read().await.clone();
            if cfg_snapshot.secondary_rendition.is_some() {
                let snapshot = shared.media_hub.capabilities_map();
                let plan = {
                    let mut graph = shared.rendition_graph.lock().unwrap_or_else(|p| p.into_inner());
                    graph.update_config(RenditionGraphConfig {
                        source_width: cfg_snapshot.width,
                        source_height: cfg_snapshot.height,
                        host_prefers_hevc: cfg_snapshot.preferred_codec == EncodedCodec::HevcAnnexB,
                        ..RenditionGraphConfig::default()
                    });
                    graph.reconcile(&snapshot, now_ms)
                };
                if plan.observer.is_none() {
                    shared.config.write().await.secondary_rendition = None;
                    shared.pending_reconfigure.store(true, Ordering::Release);
                }
            }
        }

        let recovering = active.recovery_due();
        if shared.pending_reconfigure.swap(false, Ordering::AcqRel) || recovering {
            if recovering {
                if let Some(refresh) = lossless_refresh.take() {
                    refresh.task.abort();
                }
                last_keyframe_request = None;
                shared.keyframe_requested.store(true, Ordering::Release);
            }
            last_dirty_at = Instant::now();
            lossless_sent_for_dirty = false;
            let cfg = shared.config.read().await.clone();
            *shared.window_reader.lock().unwrap_or_else(|p| p.into_inner()) = None;
            let result = if recovering {
                // A native reopen may wait for the system for several seconds. Dropping
                // it cancels publication and leaves late teardown with the native owner.
                let opening = active.reconfigure(cfg);
                tokio::pin!(opening);
                loop {
                    if shared.closed.load(Ordering::Acquire) || shared.total_subscriber_count() == 0 {
                        continue 'stream;
                    }
                    tokio::select! {
                        biased;
                        _ = shared.wake.notified() => continue,
                        result = &mut opening => break result,
                    }
                }
            } else {
                active.reconfigure(cfg).await
            };
            if let Err(err) = result {
                tracing::warn!(stream_id = %shared.stream_id, %err, "video source reconfigure failed");
            } else {
                *shared.window_reader.lock().unwrap_or_else(|p| p.into_inner()) = active.window_frame_reader();
            }
        }

        if last_keyframe_request.is_none_or(|last| last.elapsed() >= STREAM_KEYFRAME_REQUEST_INTERVAL)
            && shared.keyframe_requested.swap(false, Ordering::AcqRel)
        {
            active.request_keyframe();
            last_keyframe_request = Some(Instant::now());
        }

        if lossless_refresh.is_none() && last_dirty_at.elapsed() >= REGION_REFRESH_SETTLE {
            let roi = shared.pending_roi.lock().await.take();
            if let Some(roi) = roi {
                let flags = COMPUTER_FRAME_FLAG_ROI_REFRESH | COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH;
                let geometry_epoch = shared.geometry_epoch.load(Ordering::Acquire);
                if let Some(task) = active.start_lossless_refresh(Some(roi)) {
                    lossless_refresh = Some(LosslessRefresh {
                        requested_for: last_dirty_at,
                        geometry_epoch,
                        roi: Some(roi),
                        task,
                    });
                } else {
                    match active.capture_lossless(Some(roi)).await {
                        Ok(unit) if shared.geometry_epoch.load(Ordering::Acquire) == geometry_epoch => {
                            if let Some((pkt, frame)) = build_stream_packets(&shared, unit, flags) {
                                shared.fan_out_async(pkt, Some(frame)).await;
                            }
                        }
                        Ok(_) => {}
                        Err(err) => tracing::debug!(stream_id = %shared.stream_id, %err, "ROI lossless refresh failed"),
                    }
                }
            }
        }

        let lossless_delay_ms = shared.lossless_delay_ms.load(Ordering::Acquire);
        let already_lossless = matches!(
            last_video_codec,
            Some(EncodedCodec::PngLossless | EncodedCodec::WebpLossless)
        );
        let wait_budget = if lossless_delay_ms > 0 && !already_lossless && !lossless_sent_for_dirty {
            let elapsed = last_dirty_at.elapsed();
            let target = Duration::from_millis(lossless_delay_ms);
            target
                .saturating_sub(elapsed)
                .clamp(Duration::from_millis(5), Duration::from_millis(100))
        } else {
            Duration::from_millis(100)
        };
        let wait_budget = if let (Some(_), Some(sent)) = (&pending_damage, last_damage_sent) {
            wait_budget.min(DAMAGE_NOTIFICATION_INTERVAL.saturating_sub(sent.elapsed()))
        } else {
            wait_budget
        };

        // Wake immediately on subscribe / reconfigure / request_idr / close OR
        // as soon as an async static lossless refresh finishes, rather than stalling
        // behind `next_unit(wait_budget)` on an idle screen.
        enum LoopEvent {
            Unit(Result<Option<EncodedUnit>>),
            Woken,
            LosslessReady(std::result::Result<Result<EncodedUnit>, tokio::task::JoinError>),
        }

        let event = if let Some(refresh) = lossless_refresh.as_mut() {
            tokio::select! {
                biased;
                _ = shared.wake.notified() => LoopEvent::Woken,
                res = active.next_unit(wait_budget) => LoopEvent::Unit(res),
                done = &mut refresh.task => LoopEvent::LosslessReady(done),
            }
        } else {
            tokio::select! {
                biased;
                _ = shared.wake.notified() => LoopEvent::Woken,
                res = active.next_unit(wait_budget) => LoopEvent::Unit(res),
            }
        };

        match event {
            LoopEvent::Woken => {}
            LoopEvent::LosslessReady(done) => {
                let Some(refresh) = lossless_refresh.take() else {
                    continue;
                };
                if shared.geometry_epoch.load(Ordering::Acquire) != refresh.geometry_epoch {
                    continue;
                }
                let unit = match done.map_err(anyhow::Error::from).and_then(|unit| unit) {
                    Ok(unit) => unit,
                    Err(err) => {
                        tracing::debug!(stream_id = %shared.stream_id, %err, "lossless refresh failed");
                        continue;
                    }
                };
                if let Some(roi) = refresh.roi {
                    let mut pending = shared.pending_roi.lock().await;
                    if pending.is_some() {
                        continue;
                    }
                    if refresh.requested_for != last_dirty_at {
                        *pending = Some(roi);
                        continue;
                    }
                } else if refresh.requested_for != last_dirty_at || lossless_delay_ms == 0 {
                    continue;
                }
                let mut flags = COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH;
                if refresh.roi.is_some() || unit.is_roi {
                    flags |= COMPUTER_FRAME_FLAG_ROI_REFRESH;
                }
                let payload_len = unit.data.len() as u64;
                if let Some((pkt, frame)) = build_stream_packets(&shared, unit, flags) {
                    shared.fan_out_async(pkt, Some(frame)).await;
                    stats_frames += 1;
                    stats_bytes += payload_len;
                }
            }
            LoopEvent::Unit(Ok(Some(unit))) => {
                if unit.codec.is_audio() {
                    if let Some((pkt, frame)) = build_stream_packets(&shared, unit, 0) {
                        shared.fan_out_async(pkt, Some(frame)).await;
                    }
                    continue;
                }
                let encode_us = unit.encode_us;
                last_video_codec = Some(unit.codec);
                last_dirty_at = Instant::now();
                lossless_sent_for_dirty = false;
                let mut flags = 0u8;
                if unit.is_keyframe {
                    flags |= COMPUTER_FRAME_FLAG_KEYFRAME;
                }
                if unit.is_config_change {
                    flags |= COMPUTER_FRAME_FLAG_CONFIG_CHANGE;
                }
                let unit_w = f64::from(unit.width);
                let unit_h = f64::from(unit.height);
                let unit_epoch = unit.geometry_epoch;
                let payload_len = unit.data.len() as u64;

                if let Some((pkt, frame)) = build_stream_packets(&shared, unit, flags) {
                    shared.fan_out_async(pkt, Some(frame)).await;
                    stats_frames += 1;
                    stats_bytes += payload_len;
                    stats_encode_us_sum += encode_us;
                    pending_damage = Some((unit_w, unit_h, unit_epoch));
                }
            }
            LoopEvent::Unit(Ok(None)) => {
                // Idle VFR (0 FPS). Trigger static lossless sharpen once the screen settles,
                // ONLY when at least one active subscriber consumes lossless refreshes.
                let mut refresh = None;
                if lossless_delay_ms > 0
                    && !already_lossless
                    && !lossless_sent_for_dirty
                    && lossless_refresh.is_none()
                    && shared.any_subscriber_wants_lossless()
                    && last_dirty_at.elapsed() >= Duration::from_millis(lossless_delay_ms)
                {
                    lossless_sent_for_dirty = true;
                    if let Some(task) = active.start_lossless_refresh(None) {
                        lossless_refresh = Some(LosslessRefresh {
                            requested_for: last_dirty_at,
                            geometry_epoch: shared.geometry_epoch.load(Ordering::Acquire),
                            roi: None,
                            task,
                        });
                    } else {
                        refresh = Some(active.capture_lossless(None).await);
                    }
                }
                if let Some(refresh) = refresh {
                    match refresh {
                        Ok(unit) => {
                            let payload_len = unit.data.len() as u64;
                            let mut flags = COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH;
                            if unit.is_roi {
                                flags |= COMPUTER_FRAME_FLAG_ROI_REFRESH;
                            }
                            if let Some((pkt, frame)) = build_stream_packets(&shared, unit, flags) {
                                shared.fan_out_async(pkt, Some(frame)).await;
                                stats_frames += 1;
                                stats_bytes += payload_len;
                            }
                        }
                        Err(err) => {
                            tracing::debug!(stream_id = %shared.stream_id, %err, "static lossless refresh failed");
                        }
                    }
                }
            }
            LoopEvent::Unit(Err(err)) => {
                tracing::warn!(stream_id = %shared.stream_id, %err, "next_unit failed");
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }

        let stats_elapsed = stats_window_start.elapsed();
        if stats_elapsed >= Duration::from_secs(1) {
            let secs = stats_elapsed.as_secs_f64().max(0.001);
            let _ = events_tx.send(StreamEngineEvent::Stats(StreamStatsEvent {
                stream_id: shared.stream_id.clone(),
                fps: (stats_frames as f64) / secs,
                encode_us: stats_encode_us_sum.checked_div(stats_frames).unwrap_or(0),
                bitrate_bps: ((stats_bytes as f64 * 8.0) / secs) as u64,
                geometry_epoch: shared.geometry_epoch.load(Ordering::Acquire),
                dropped_frames: shared.dropped_frames.load(Ordering::Relaxed),
                idle_paused: false,
                pipeline: active.take_pipeline_stats(secs),
            }));
            stats_window_start = Instant::now();
            stats_frames = 0;
            stats_bytes = 0;
            stats_encode_us_sum = 0;
        }
    }

    if let Some(refresh) = lossless_refresh {
        refresh.task.abort();
    }
    if let Some(mut active) = source.take() {
        return active.stop().await.is_ok();
    }
    true
}

fn build_stream_packets(
    shared: &StreamShared,
    unit: EncodedUnit,
    flags: u8,
) -> Option<(StreamFramePacket, MediaFrame)> {
    build_stream_packets_for_rendition(shared, unit, flags, RenditionId::Primary)
}

fn build_stream_packets_for_rendition(
    shared: &StreamShared,
    unit: EncodedUnit,
    flags: u8,
    rendition_id: RenditionId,
) -> Option<(StreamFramePacket, MediaFrame)> {
    let payload_len = u32::try_from(unit.data.len()).ok()?;
    let effective_epoch = shared
        .geometry_epoch
        .fetch_max(unit.geometry_epoch, Ordering::AcqRel)
        .max(unit.geometry_epoch);
    // Audio uses a separate queue and can arrive out of order relative to
    // video. A dropped audio packet must never look like a broken video chain.
    let sequence = if unit.codec.is_audio() {
        &shared.audio_seq
    } else {
        &shared.frame_seq
    };
    let frame_seq = sequence.fetch_add(1, Ordering::Relaxed);
    let is_video = matches!(unit.codec, EncodedCodec::H264AnnexB | EncodedCodec::HevcAnnexB);
    if is_video {
        shared.last_video_frame_seq.store(frame_seq, Ordering::Release);
    }
    let is_lossless = flags & (COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | COMPUTER_FRAME_FLAG_ROI_REFRESH) != 0;
    let base_frame_seq = if is_lossless {
        shared.last_video_frame_seq.load(Ordering::Acquire)
    } else {
        0
    };
    let region_rev = if is_lossless {
        (shared.region_rev.fetch_add(1, Ordering::Relaxed) + 1) as u16
    } else {
        0
    };
    let generation = shared.generation.load(Ordering::Acquire);
    let width = unit.width.clamp(1, COMPUTER_FRAME_MAX_DIMENSION);
    let height = unit.height.clamp(1, COMPUTER_FRAME_MAX_DIMENSION);
    let meta = ComputerBinaryFrameMeta {
        version: COMPUTER_FRAME_VERSION,
        codec: unit.codec,
        flags,
        frame_seq,
        geometry_epoch: effective_epoch,
        width,
        height,
        payload_len,
        capture_ts_us: unit.capture_ts_us,
    };
    let packet_bytes = encode_frame_packet(&meta, &unit.data).ok()?;
    let mut v2_meta = MediaFrameMeta::new_v2(
        unit.codec.to_media_codec(),
        flags,
        frame_seq,
        effective_epoch,
        width,
        height,
        payload_len,
        unit.capture_ts_us,
    );
    v2_meta.generation = generation;
    v2_meta.base_frame_seq = base_frame_seq;
    v2_meta.region_rev = region_rev;
    v2_meta.rendition_id = rendition_id;
    v2_meta.source_kind = SourceKind::Computer;
    v2_meta.encode_us = u32::try_from(unit.encode_us).unwrap_or(u32::MAX);
    if is_lossless {
        v2_meta.ext_flags |= COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL;
    }
    let media_frame = MediaFrame::new(v2_meta, Bytes::from(unit.data)).ok()?;
    Some((
        StreamFramePacket {
            meta,
            packet_bytes: Arc::new(packet_bytes),
        },
        media_frame,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[test]
    fn a_slow_media_subscriber_resumes_at_a_keyframe_without_interrupting_the_fast_one() {
        let (slow_tx, mut slow) = mpsc::channel(1);
        let (slow_audio_tx, _slow_audio) = mpsc::channel(2);
        let (fast_tx, mut fast) = mpsc::channel(8);
        let (fast_audio_tx, _fast_audio) = mpsc::channel(2);
        let mut slots = vec![
            SubscriberSlot {
                id: 1,
                video_tx: slow_tx,
                audio_tx: slow_audio_tx,
                recovery: SubscriberRecovery::Continuous,
            },
            SubscriberSlot {
                id: 2,
                video_tx: fast_tx,
                audio_tx: fast_audio_tx,
                recovery: SubscriberRecovery::Continuous,
            },
        ];
        let dropped = AtomicU64::new(0);
        let count = AtomicUsize::new(2);
        let idr = AtomicBool::new(false);
        let mut send = |sequence, flags| {
            StreamShared::deliver(
                &mut slots,
                &dropped,
                &count,
                &idr,
                StreamFramePacket {
                    meta: ComputerBinaryFrameMeta {
                        version: COMPUTER_FRAME_VERSION,
                        codec: EncodedCodec::H264AnnexB,
                        flags,
                        frame_seq: sequence,
                        geometry_epoch: 1,
                        width: 800,
                        height: 600,
                        payload_len: 0,
                        capture_ts_us: 0,
                    },
                    packet_bytes: Arc::new(Vec::new()),
                },
            );
        };
        send(1, 0);
        send(2, 0);
        assert!(!idr.load(Ordering::Relaxed));
        assert_eq!(slow.try_recv().unwrap().meta.frame_seq, 1);
        send(3, 0);
        assert!(slow.try_recv().is_err());
        assert!(idr.load(Ordering::Relaxed));
        send(4, COMPUTER_FRAME_FLAG_KEYFRAME);
        assert_eq!(slow.try_recv().unwrap().meta.frame_seq, 4);
        send(5, 0);
        assert_eq!(slow.try_recv().unwrap().meta.frame_seq, 5);
        for sequence in 1..=5 {
            assert_eq!(fast.try_recv().unwrap().meta.frame_seq, sequence);
        }
        assert_eq!(dropped.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn rmc2_header_matches_ts_32_byte_le_contract() {
        let meta = ComputerBinaryFrameMeta {
            version: 1,
            codec: EncodedCodec::H264AnnexB,
            flags: COMPUTER_FRAME_FLAG_KEYFRAME | COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
            frame_seq: 42,
            geometry_epoch: 7,
            width: 1440,
            height: 900,
            payload_len: 12345,
            capture_ts_us: 9_876_543_210,
        };
        let header = encode_frame_header(&meta).unwrap();
        assert_eq!(header.len(), 32);
        // Magic LE: 0x524d4332 -> [0x32, 0x43, 0x4d, 0x52]
        assert_eq!(&header[0..4], &[0x32, 0x43, 0x4d, 0x52]);
        assert_eq!(header[4], 1);
        assert_eq!(header[5], 0);
        assert_eq!(header[6], 0x03);
        assert_eq!(header[7], 0);
        assert_eq!(u32::from_le_bytes(header[8..12].try_into().unwrap()), 42);
        assert_eq!(u32::from_le_bytes(header[12..16].try_into().unwrap()), 7);
        assert_eq!(u16::from_le_bytes(header[16..18].try_into().unwrap()), 1440);
        assert_eq!(u16::from_le_bytes(header[18..20].try_into().unwrap()), 900);
        assert_eq!(u32::from_le_bytes(header[20..24].try_into().unwrap()), 12345);
        assert_eq!(u64::from_le_bytes(header[24..32].try_into().unwrap()), 9_876_543_210);

        let decoded = decode_frame_header(&header).unwrap();
        assert_eq!(decoded, meta);
    }

    struct FakeSource {
        units: Arc<std::sync::Mutex<VecDeque<EncodedUnit>>>,
        starts: Arc<AtomicUsize>,
        stops: Arc<AtomicUsize>,
        lossless_calls: Arc<AtomicUsize>,
        epoch: Arc<AtomicU32>,
        refresh_gate: Option<Arc<Notify>>,
        recovery: Option<mpsc::UnboundedSender<tokio::sync::oneshot::Sender<()>>>,
    }

    #[async_trait]
    impl NativeVideoSource for FakeSource {
        async fn start(&mut self, _config: VideoSourceConfig) -> Result<()> {
            self.starts.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn recovery_due(&self) -> bool {
            self.recovery.is_some()
        }
        async fn reconfigure(&mut self, _config: VideoSourceConfig) -> Result<()> {
            if let Some(recovery) = &self.recovery {
                let (resume, wait) = tokio::sync::oneshot::channel();
                recovery.send(resume).unwrap();
                wait.await?;
                self.recovery = None;
            }
            Ok(())
        }
        async fn next_unit(&mut self, timeout: Duration) -> Result<Option<EncodedUnit>> {
            if let Some(unit) = self.units.lock().unwrap().pop_front() {
                return Ok(Some(unit));
            }
            tokio::time::sleep(timeout.min(Duration::from_millis(15))).await;
            Ok(None)
        }
        async fn capture_lossless(&mut self, _roi: Option<[f32; 4]>) -> Result<EncodedUnit> {
            self.lossless_calls.fetch_add(1, Ordering::SeqCst);
            Ok(fake_lossless(self.epoch.load(Ordering::SeqCst)))
        }
        fn start_lossless_refresh(
            &self,
            _roi: Option<[f32; 4]>,
        ) -> Option<tokio::task::JoinHandle<Result<EncodedUnit>>> {
            let gate = Arc::clone(self.refresh_gate.as_ref()?);
            let epoch = self.epoch.load(Ordering::SeqCst);
            self.lossless_calls.fetch_add(1, Ordering::SeqCst);
            Some(tokio::spawn(async move {
                gate.notified().await;
                Ok(fake_lossless(epoch))
            }))
        }
        fn request_keyframe(&mut self) {}
        fn current_geometry_epoch(&self) -> u32 {
            self.epoch.load(Ordering::SeqCst)
        }
        async fn stop(&mut self) -> Result<()> {
            self.stops.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    struct FakeFactory {
        units: Arc<std::sync::Mutex<VecDeque<EncodedUnit>>>,
        starts: Arc<AtomicUsize>,
        stops: Arc<AtomicUsize>,
        lossless_calls: Arc<AtomicUsize>,
        epoch: Arc<AtomicU32>,
        refresh_gate: Option<Arc<Notify>>,
        recovery: Option<mpsc::UnboundedSender<tokio::sync::oneshot::Sender<()>>>,
    }

    #[async_trait]
    impl VideoSourceFactory for FakeFactory {
        async fn open_source(&self, _target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
            Ok(Box::new(FakeSource {
                units: Arc::clone(&self.units),
                starts: Arc::clone(&self.starts),
                stops: Arc::clone(&self.stops),
                lossless_calls: Arc::clone(&self.lossless_calls),
                epoch: Arc::clone(&self.epoch),
                refresh_gate: self.refresh_gate.clone(),
                recovery: self.recovery.clone(),
            }))
        }
    }

    fn fake_lossless(geometry_epoch: u32) -> EncodedUnit {
        EncodedUnit {
            codec: EncodedCodec::PngLossless,
            is_keyframe: true,
            is_config_change: false,
            is_roi: false,
            width: 800,
            height: 600,
            capture_ts_us: 100,
            encode_us: 500,
            geometry_epoch,
            data: vec![0x89, b'P', b'N', b'G'],
        }
    }

    #[tokio::test]
    async fn fanout_lossless_refresh_and_idle_encoder_release() {
        let units = Arc::new(std::sync::Mutex::new(VecDeque::from([EncodedUnit {
            codec: EncodedCodec::H264AnnexB,
            is_keyframe: true,
            is_config_change: false,
            is_roi: false,
            width: 800,
            height: 600,
            capture_ts_us: 1,
            encode_us: 1200,
            geometry_epoch: 3,
            data: vec![0, 0, 0, 1, 0x65],
        }])));
        let starts = Arc::new(AtomicUsize::new(0));
        let stops = Arc::new(AtomicUsize::new(0));
        let lossless_calls = Arc::new(AtomicUsize::new(0));
        let epoch = Arc::new(AtomicU32::new(3));

        let factory = Arc::new(FakeFactory {
            units,
            starts: Arc::clone(&starts),
            stops: Arc::clone(&stops),
            lossless_calls: Arc::clone(&lossless_calls),
            epoch,
            refresh_gate: None,
            recovery: None,
        });
        let engine = StreamEngine::new(factory);
        engine.set_default_idle_encoder_release_s(1);

        let info = engine
            .open_stream(StreamOpenParams {
                target_id: "window:1".into(),
                codec: None,
                max_fps: Some(60),
                max_width: Some(800),
                max_height: Some(600),
                max_bitrate_bps: None,
                lossless_delay_ms: Some(40),
                chroma_mode: None,
                hevc_high_chroma: None,
                audio_enabled: None,
                audio_codec: None,
                media_channel_id: None,
            })
            .await
            .unwrap();
        assert_eq!(info.geometry_epoch, 3);

        let mut sub1 = engine.subscribe(&info.stream_id).await.unwrap();
        let mut sub2 = engine.subscribe(&info.stream_id).await.unwrap();

        let p1 = tokio::time::timeout(Duration::from_secs(1), sub1.recv())
            .await
            .unwrap()
            .unwrap();
        let p2 = tokio::time::timeout(Duration::from_secs(1), sub2.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(p1.meta.codec, EncodedCodec::H264AnnexB);
        assert_eq!(
            p1.meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME,
            COMPUTER_FRAME_FLAG_KEYFRAME
        );
        assert_eq!(p1.meta.geometry_epoch, 3);
        assert_eq!(p1.packet_bytes, p2.packet_bytes);

        // Wait for static lossless refresh
        let lossless = tokio::time::timeout(Duration::from_secs(1), sub1.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(lossless.meta.codec, EncodedCodec::PngLossless);
        assert_eq!(
            lossless.meta.flags & COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
            COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH
        );

        // Drop all subscribers and verify idle encoder release fires after 1s.
        drop(sub1);
        drop(sub2);
        tokio::time::sleep(Duration::from_millis(1250)).await;
        assert!(stops.load(Ordering::SeqCst) >= 1);
        assert_eq!(engine.is_idle_paused(&info.stream_id).await, Some(true));

        // Re-subscribing restarts the encoder cleanly.
        let _sub3 = engine.subscribe(&info.stream_id).await.unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(starts.load(Ordering::SeqCst) >= 2);
        engine.close_stream(&info.stream_id).await.unwrap();
    }

    #[tokio::test]
    async fn a_static_refresh_yields_to_motion_and_discards_the_old_image() {
        let units = Arc::new(std::sync::Mutex::new(VecDeque::new()));
        let gate = Arc::new(Notify::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let engine = StreamEngine::new(Arc::new(FakeFactory {
            units: Arc::clone(&units),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::clone(&calls),
            epoch: Arc::new(AtomicU32::new(1)),
            refresh_gate: Some(Arc::clone(&gate)),
            recovery: None,
        }));
        let info = engine
            .open_stream(StreamOpenParams {
                target_id: "window:1".into(),
                codec: None,
                max_fps: None,
                max_width: None,
                max_height: None,
                max_bitrate_bps: None,
                lossless_delay_ms: Some(20),
                chroma_mode: None,
                hevc_high_chroma: None,
                audio_enabled: None,
                audio_codec: None,
                media_channel_id: None,
            })
            .await
            .unwrap();
        let mut viewer = engine.subscribe(&info.stream_id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        units.lock().unwrap().push_back(EncodedUnit {
            codec: EncodedCodec::H264AnnexB,
            data: vec![0, 0, 0, 1, 0x65],
            ..fake_lossless(1)
        });
        let video = tokio::time::timeout(Duration::from_secs(1), viewer.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(video.meta.codec, EncodedCodec::H264AnnexB);
        gate.notify_one();
        // The next refresh would need its own gate permit.
        assert!(tokio::time::timeout(Duration::from_millis(80), viewer.recv())
            .await
            .is_err());
        gate.notify_one();
        engine.close_stream(&info.stream_id).await.unwrap();
    }

    #[tokio::test]
    async fn a_region_refresh_retries_after_motion_without_sending_the_stale_patch() {
        let units = Arc::new(std::sync::Mutex::new(VecDeque::new()));
        let gate = Arc::new(Notify::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let engine = StreamEngine::new(Arc::new(FakeFactory {
            units: Arc::clone(&units),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::clone(&calls),
            epoch: Arc::new(AtomicU32::new(1)),
            refresh_gate: Some(Arc::clone(&gate)),
            recovery: None,
        }));
        engine.sync_geometry_epoch(7).await;
        let info = engine
            .open_stream(StreamOpenParams {
                target_id: "window:1".into(),
                codec: None,
                max_fps: None,
                max_width: None,
                max_height: None,
                max_bitrate_bps: None,
                lossless_delay_ms: Some(0),
                chroma_mode: None,
                hevc_high_chroma: None,
                audio_enabled: None,
                audio_codec: None,
                media_channel_id: None,
            })
            .await
            .unwrap();
        let mut viewer = engine.subscribe(&info.stream_id).await.unwrap();
        engine
            .reconfigure(
                &info.stream_id,
                StreamConfigUpdate {
                    roi: Some([0.25, 0.25, 0.5, 0.5]),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let wait_for_capture = async |count| {
            tokio::time::timeout(Duration::from_secs(1), async {
                while calls.load(Ordering::SeqCst) < count {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
        };
        wait_for_capture(1).await;
        units.lock().unwrap().push_back(EncodedUnit {
            codec: EncodedCodec::H264AnnexB,
            data: vec![0, 0, 0, 1, 0x65],
            ..fake_lossless(1)
        });
        let video = tokio::time::timeout(Duration::from_secs(1), viewer.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(video.meta.codec, EncodedCodec::H264AnnexB);

        gate.notify_one();
        wait_for_capture(2).await;
        assert!(tokio::time::timeout(Duration::from_millis(30), viewer.recv())
            .await
            .is_err());
        gate.notify_one();
        let patch = tokio::time::timeout(Duration::from_secs(1), viewer.recv())
            .await
            .unwrap()
            .unwrap();
        assert_ne!(patch.meta.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH, 0);
        assert_eq!(patch.meta.geometry_epoch, 7);
        engine.close_stream(&info.stream_id).await.unwrap();
    }

    #[tokio::test]
    async fn recovery_cancels_when_the_last_viewer_leaves_or_the_stream_closes() {
        let (tx, mut attempts) = mpsc::unbounded_channel();
        let engine = StreamEngine::new(Arc::new(FakeFactory {
            units: Default::default(),
            starts: Default::default(),
            stops: Default::default(),
            lossless_calls: Default::default(),
            epoch: Arc::new(AtomicU32::new(1)),
            refresh_gate: None,
            recovery: Some(tx),
        }));
        let params = serde_json::from_value(serde_json::json!({"targetId":"window:1","maxFps":120})).unwrap();
        let id = engine.open_stream(params).await.unwrap().stream_id;
        let cap = serde_json::from_value(serde_json::json!({"maxFps":60,"dynamicSmooth120":true})).unwrap();
        engine.reconfigure(&id, cap).await.unwrap();
        let shared = Arc::clone(&engine.streams.lock().await.get(&id).unwrap().shared);
        assert!(shared.config.read().await.dynamic_smooth_120);
        tokio::time::timeout(Duration::from_secs(2), async {
            let viewer = engine.subscribe(&id).await.unwrap();
            let mut opening = attempts.recv().await.unwrap();
            drop(viewer);
            opening.closed().await;
            let _viewer = engine.subscribe(&id).await.unwrap();
            let opening = attempts.recv().await.unwrap();
            assert!(engine.close_stream(&id).await.unwrap());
            assert!(opening.is_closed());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn concurrent_subscription_drops_keep_subscriber_count_exact() {
        let factory = Arc::new(FakeFactory {
            units: Arc::new(std::sync::Mutex::new(VecDeque::new())),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::new(AtomicUsize::new(0)),
            epoch: Arc::new(AtomicU32::new(1)),
            refresh_gate: None,
            recovery: None,
        });
        let engine = StreamEngine::new(factory);
        let info = engine
            .open_stream(StreamOpenParams {
                target_id: "window:1".into(),
                codec: None,
                max_fps: Some(60),
                max_width: Some(800),
                max_height: Some(600),
                max_bitrate_bps: None,
                lossless_delay_ms: Some(0),
                chroma_mode: None,
                hevc_high_chroma: None,
                audio_enabled: None,
                audio_codec: None,
                media_channel_id: None,
            })
            .await
            .unwrap();

        let mut subs = Vec::new();
        for _ in 0..8 {
            subs.push(engine.subscribe(&info.stream_id).await.unwrap());
        }
        let shared = {
            let guard = engine.streams.lock().await;
            Arc::clone(&guard.get(&info.stream_id).unwrap().shared)
        };
        assert_eq!(shared.subscriber_count.load(Ordering::Acquire), 8);

        for sub in subs.drain(0..5) {
            drop(sub);
        }
        assert_eq!(shared.subscriber_count.load(Ordering::Acquire), 3);
        drop(subs);
        assert_eq!(shared.subscriber_count.load(Ordering::Acquire), 0);
        engine.close_stream(&info.stream_id).await.unwrap();
    }

    #[test]
    fn audio_backpressure_never_disrupts_video_recovery_and_roi_header_roundtrips() {
        let (v_tx, mut v_rx) = mpsc::channel(2);
        let (a_tx, mut a_rx) = mpsc::channel(1);
        let mut slots = vec![SubscriberSlot {
            id: 1,
            video_tx: v_tx,
            audio_tx: a_tx,
            recovery: SubscriberRecovery::Continuous,
        }];
        let dropped = AtomicU64::new(0);
        let count = AtomicUsize::new(1);
        let idr = AtomicBool::new(false);
        let make_pkt = |codec, seq, flags| StreamFramePacket {
            meta: ComputerBinaryFrameMeta {
                version: COMPUTER_FRAME_VERSION,
                codec,
                flags,
                frame_seq: seq,
                geometry_epoch: 1,
                width: 800,
                height: 600,
                payload_len: 0,
                capture_ts_us: 0,
            },
            packet_bytes: Arc::new(Vec::new()),
        };
        // Overflow audio queue repeatedly.
        StreamShared::deliver(
            &mut slots,
            &dropped,
            &count,
            &idr,
            make_pkt(EncodedCodec::AudioPcm16, 1, 0),
        );
        StreamShared::deliver(
            &mut slots,
            &dropped,
            &count,
            &idr,
            make_pkt(EncodedCodec::AudioPcm16, 2, 0),
        );
        // Video delta must still pass through without triggering keyframe recovery.
        StreamShared::deliver(
            &mut slots,
            &dropped,
            &count,
            &idr,
            make_pkt(EncodedCodec::H264AnnexB, 3, 0),
        );
        assert!(!idr.load(Ordering::Relaxed));
        assert_eq!(v_rx.try_recv().unwrap().meta.frame_seq, 3);
        assert_eq!(a_rx.try_recv().unwrap().meta.frame_seq, 1);

        let payload = encode_roi_payload(120, 80, 1440, 900, &[1, 2, 3, 4]);
        assert_eq!(decode_roi_header(&payload), Some((120, 80, 1440, 900)));
        assert_eq!(&payload[COMPUTER_ROI_HEADER_BYTES..], &[1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn window_vision_pull_is_scoped_to_owner_lifetime_epoch_and_privacy() {
        let factory = Arc::new(FakeFactory {
            units: Arc::new(std::sync::Mutex::new(VecDeque::new())),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::new(AtomicUsize::new(0)),
            epoch: Arc::new(AtomicU32::new(4)),
            refresh_gate: None,
            recovery: None,
        });
        let engine = StreamEngine::new(factory);
        let params = serde_json::from_value(serde_json::json!({"targetId":"window:12","losslessDelayMs":0})).unwrap();
        let info = engine.open_stream(params).await.unwrap();
        let id = &info.stream_id;
        let shared = Arc::clone(&engine.streams.lock().await.get(id).unwrap().shared);
        let pull = || engine.recent_window_frame(id, "window:12", 78, 4, 0);
        assert!(pull().await.is_none());
        let sample = |ts| WindowFrame {
            capture_ts_us: ts,
            pixels: crate::image_utils::RgbaFrame {
                width: 1,
                height: 1,
                rgba: vec![1, 2, 3, 255],
            },
        };
        let ts = monotonic_now_us();
        *shared.window_reader.lock().unwrap() = Some(Arc::new(move |request| {
            (request.owner_pid == 78 && request.geometry_epoch == 4 && ts > request.after_us).then(|| sample(ts))
        }));
        assert_eq!(pull().await.unwrap().pixels.rgba, [1, 2, 3, 255]);
        assert!(engine.recent_window_frame(id, "window:13", 78, 4, 0).await.is_none());
        assert!(engine.recent_window_frame(id, "window:12", 79, 4, 0).await.is_none());
        assert!(engine.recent_window_frame(id, "window:12", 78, 5, 0).await.is_none());
        assert!(engine.recent_window_frame(id, "window:12", 78, 4, ts).await.is_none());
        *shared.window_reader.lock().unwrap() = Some(Arc::new(move |_| Some(sample(ts - 200_000))));
        assert!(pull().await.is_none());
        let weak = Arc::downgrade(&shared);
        *shared.window_reader.lock().unwrap() = Some(Arc::new(move |_| {
            *weak.upgrade()?.window_reader.lock().ok()? = None;
            Some(sample(monotonic_now_us()))
        }));
        assert!(pull().await.is_none(), "reader changed during conversion");
        engine.close_stream(id).await.unwrap();
        assert!(pull().await.is_none());
    }

    #[tokio::test]
    async fn vision_pull_accepts_only_current_full_stills_on_the_selected_stream() {
        let factory = Arc::new(FakeFactory {
            units: Arc::new(std::sync::Mutex::new(VecDeque::new())),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::new(AtomicUsize::new(0)),
            epoch: Arc::new(AtomicU32::new(4)),
            refresh_gate: None,
            recovery: None,
        });
        let engine = StreamEngine::new(factory);
        let params = serde_json::from_value(serde_json::json!({"targetId":"display:2","losslessDelayMs":0})).unwrap();
        let info = engine.open_stream(params).await.unwrap();
        let id = &info.stream_id;
        let shared = Arc::clone(&engine.streams.lock().await.get(id).unwrap().shared);
        let read = || engine.recent_vision_still(id, "display:2", 4, Some(2), 0);
        assert!(read().await.is_none());
        let push = |ts, flags| {
            let mut unit = fake_lossless(4);
            unit.capture_ts_us = ts;
            let (packet, frame) = build_stream_packets(&shared, unit, flags).unwrap();
            shared.fan_out_async(packet, Some(frame))
        };
        push(monotonic_now_us() - 200_000, COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH).await;
        assert!(read().await.is_none());
        let now = monotonic_now_us();
        push(now, COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH).await;
        let valid = read().await.unwrap();
        assert_eq!(valid.anchor.capture_ts_us, now);
        assert_eq!(shared.ai_vision_hub.subscriber_count(), 0);
        assert!(engine
            .recent_vision_still(id, "display:1", 4, Some(2), 0)
            .await
            .is_none());
        assert!(engine
            .recent_vision_still(id, "display:2", 5, Some(2), 0)
            .await
            .is_none());
        assert!(engine
            .recent_vision_still(id, "display:2", 4, Some(3), 0)
            .await
            .is_none());
        assert!(engine
            .recent_vision_still(id, "display:2", 4, Some(2), now)
            .await
            .is_none());
        push(monotonic_now_us(), COMPUTER_FRAME_FLAG_ROI_REFRESH).await;
        assert!(read().await.is_none());
        engine.close_stream(id).await.unwrap();
        assert!(read().await.is_none());
    }

    #[tokio::test]
    async fn ai_vision_subscription_taps_stream_frames_and_enforces_frame_fence() {
        let now = monotonic_now_us();
        let units = Arc::new(std::sync::Mutex::new(VecDeque::from([EncodedUnit {
            codec: EncodedCodec::H264AnnexB,
            is_keyframe: true,
            is_config_change: false,
            is_roi: false,
            width: 800,
            height: 600,
            capture_ts_us: now,
            encode_us: 800,
            geometry_epoch: 4,
            data: vec![0, 0, 0, 1, 0x65],
        }])));
        let factory = Arc::new(FakeFactory {
            units,
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            lossless_calls: Arc::new(AtomicUsize::new(0)),
            epoch: Arc::new(AtomicU32::new(4)),
            refresh_gate: None,
            recovery: None,
        });
        let engine = StreamEngine::new(factory);
        let info = engine
            .open_stream(StreamOpenParams {
                target_id: "display:2".into(),
                codec: None,
                max_fps: Some(60),
                max_width: Some(800),
                max_height: Some(600),
                max_bitrate_bps: None,
                lossless_delay_ms: Some(0),
                chroma_mode: None,
                hevc_high_chroma: None,
                audio_enabled: None,
                audio_codec: None,
                media_channel_id: None,
            })
            .await
            .unwrap();

        let ai_sub = engine
            .subscribe_ai_vision(&info.stream_id, crate::ai_vision::AiVisionConfig::default())
            .await
            .unwrap();
        let frame = ai_sub
            .wait_for_frame(None, Duration::from_secs(1))
            .await
            .expect("ai subscriber should receive tapped frame");
        assert_eq!(frame.anchor.display_id, Some(2));
        assert_eq!(frame.anchor.geometry_epoch, 4);

        // Matching anchor passes fence validation.
        assert_eq!(
            engine
                .validate_frame_anchor(&info.stream_id, frame.anchor.frame_seq, 4, 10_000_000)
                .await
                .unwrap(),
            Ok(())
        );

        // Advancing geometry epoch immediately causes StaleFrameNack on older epoch.
        engine.sync_geometry_epoch(5).await;
        let nack = engine
            .validate_frame_anchor(&info.stream_id, frame.anchor.frame_seq, 4, 10_000_000)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(nack.reason, "geometry_epoch_mismatch");
        assert_eq!(nack.current_geometry_epoch, 5);

        drop(ai_sub);
        engine.close_stream(&info.stream_id).await.unwrap();
    }
}
