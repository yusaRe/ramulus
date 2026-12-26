// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! macOS hardware-accelerated live video source (`ScreenCaptureKit` -> `VideoToolbox`).
//!
//! Architecture:
//! - Opens a **single persistent `SCStream`** per capture session, configured with
//!   `PixelFormat::YCbCr_420v` (NV12 bi-planar), GPU-scaled directly to target width/height,
//!   `showsCursor = false`, and excluding Ramulus overlay windows.
//! - Unifies with [`crate::damage_watch`] for display captures so `damage_watch` shares
//!   the active `SCStream`'s `DamageSignal` and never creates two concurrent `SCStream`s
//!   on the same display target.
//! - Zero-copy feeds `CVPixelBufferRef` directly from `CMSampleBuffer::image_buffer()`
//!   into VideoToolbox `VTCompressionSession` (`RealTime = true`, `AllowFrameReordering = false`),
//!   converting output AVCC/HVCC length-prefixed NALUs into Annex-B (`0x00000001`) with
//!   SPS/PPS/VPS prepended on keyframes.
//! - Retains the latest `CVPixelBuffer` (via `CFRetain`/`CFRelease`) so IDR refresh
//!   on static scenes and 250ms lossless static sharpen / ROI crops (`capture_lossless`) work
//!   without opening a second stream or waiting for screen damage.

mod startup;

use std::ffi::c_void;
use std::io::Cursor;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use async_trait::async_trait;
use image::{
    codecs::png::{CompressionType, FilterType, PngEncoder},
    ColorType, ImageEncoder,
};
use ramulus_computer_core::blackout::{
    mask_bgra_in_place, mask_nv12_planes_in_place, BlackoutConfig, BlackoutMasker, BlackoutRegion,
};
use ramulus_computer_core::damage_settle::{frame_digest, DamageSignal, Region};
use ramulus_computer_core::stream_engine::{
    encode_roi_payload, monotonic_now_us, EncodedCodec, EncodedUnit, NativeVideoSource, StreamPipelineStats,
    VideoSourceConfig, VideoSourceFactory, WindowFrame, WindowFrameReader,
};
use screencapturekit::cm::SCFrameStatus;
use screencapturekit::prelude::{
    CMSampleBuffer, CMSampleBufferExt, CMSampleBufferSCExt, CMTime as SCKTime, ErrorHandler, PixelFormat,
    SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutputType,
};
use screencapturekit::stream::configuration::SCCaptureResolutionType;
use tokio::sync::{mpsc, Notify};

// ── CoreFoundation / CoreVideo / CoreMedia / VideoToolbox FFI ─────────────────

type CFTypeRef = *const c_void;
type CFAllocatorRef = *const c_void;
type CFStringRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFArrayRef = *const c_void;
type CFNumberRef = *const c_void;
type CFBooleanRef = *const c_void;

type CVPixelBufferRef = *mut c_void;
type CVImageBufferRef = *mut c_void;
type CMSampleBufferRef = *mut c_void;
type CMFormatDescriptionRef = *const c_void;
type CMBlockBufferRef = *mut c_void;
type VTCompressionSessionRef = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

const K_CM_TIME_INVALID: CMTime = CMTime {
    value: 0,
    timescale: 0,
    flags: 0,
    epoch: 0,
};

const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
const K_CV_PIXEL_BUFFER_LOCK_READ_ONLY: u64 = 1;

const K_CM_VIDEO_CODEC_TYPE_H264: u32 = u32::from_be_bytes(*b"avc1");
const K_CM_VIDEO_CODEC_TYPE_HEVC: u32 = u32::from_be_bytes(*b"hvc1");
const K_CV_PIXEL_FORMAT_420F: u32 = u32::from_be_bytes(*b"420f");

type VTCompressionOutputCallback = unsafe extern "C" fn(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    info_flags: u32,
    sample_buffer: CMSampleBufferRef,
);

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFAllocatorDefault: CFAllocatorRef;
    static kCFBooleanTrue: CFBooleanRef;
    static kCFBooleanFalse: CFBooleanRef;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    static kCFTypeArrayCallBacks: c_void;

    fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
    fn CFRelease(cf: CFTypeRef);
    fn CFNumberCreate(allocator: CFAllocatorRef, the_type: isize, value_ptr: *const c_void) -> CFNumberRef;
    fn CFArrayCreate(
        allocator: CFAllocatorRef,
        values: *const *const c_void,
        num_values: isize,
        callbacks: *const c_void,
    ) -> CFArrayRef;
    fn CFDictionaryCreate(
        allocator: CFAllocatorRef,
        keys: *const *const c_void,
        values: *const *const c_void,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFDictionaryRef;
    fn CFDictionaryGetValueIfPresent(dict: CFDictionaryRef, key: *const c_void, value: *mut *const c_void) -> u8;
    fn CFArrayGetCount(array: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFArrayRef, idx: isize) -> *const c_void;
    fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
    fn CFStringCreateWithCString(
        allocator: CFAllocatorRef,
        c_str: *const std::ffi::c_char,
        encoding: u32,
    ) -> CFStringRef;
}

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    static kCVImageBufferColorPrimaries_ITU_R_709_2: CFStringRef;
    static kCVImageBufferTransferFunction_sRGB: CFStringRef;
    static kCVImageBufferYCbCrMatrix_ITU_R_709_2: CFStringRef;

    fn CVPixelBufferGetPixelFormatType(pixel_buffer: CVPixelBufferRef) -> u32;
    fn CVPixelBufferLockBaseAddress(pixel_buffer: CVPixelBufferRef, lock_flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(pixel_buffer: CVPixelBufferRef, unlock_flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddress(pixel_buffer: CVPixelBufferRef) -> *mut u8;
    fn CVPixelBufferGetBytesPerRow(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetWidth(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetHeight(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetPlaneCount(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetBaseAddressOfPlane(pixel_buffer: CVPixelBufferRef, plane_index: usize) -> *mut u8;
    fn CVPixelBufferGetBytesPerRowOfPlane(pixel_buffer: CVPixelBufferRef, plane_index: usize) -> usize;
    fn CVPixelBufferGetWidthOfPlane(pixel_buffer: CVPixelBufferRef, plane_index: usize) -> usize;
    fn CVPixelBufferGetHeightOfPlane(pixel_buffer: CVPixelBufferRef, plane_index: usize) -> usize;
}

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
    static kCMSampleAttachmentKey_NotSync: CFStringRef;

    fn CMSampleBufferGetFormatDescription(sbuf: CMSampleBufferRef) -> CMFormatDescriptionRef;
    fn CMSampleBufferGetDataBuffer(sbuf: CMSampleBufferRef) -> CMBlockBufferRef;
    fn CMSampleBufferGetSampleAttachmentsArray(sbuf: CMSampleBufferRef, create_if_necessary: u8) -> CFArrayRef;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        video_desc: CMFormatDescriptionRef,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> i32;
    fn CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
        video_desc: CMFormatDescriptionRef,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> i32;
    fn CMBlockBufferGetDataPointer(
        the_buffer: CMBlockBufferRef,
        offset: usize,
        length_at_offset_out: *mut usize,
        total_length_out: *mut usize,
        data_pointer_out: *mut *mut u8,
    ) -> i32;
}

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    static kVTCompressionPropertyKey_RealTime: CFStringRef;
    static kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality: CFStringRef;
    static kVTCompressionPropertyKey_MaxFrameDelayCount: CFStringRef;
    static kVTCompressionPropertyKey_AllowFrameReordering: CFStringRef;
    static kVTVideoEncoderSpecification_EnableLowLatencyRateControl: CFStringRef;
    static kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: CFStringRef;
    static kVTCompressionPropertyKey_AverageBitRate: CFStringRef;
    static kVTCompressionPropertyKey_DataRateLimits: CFStringRef;
    static kVTCompressionPropertyKey_ColorPrimaries: CFStringRef;
    static kVTCompressionPropertyKey_TransferFunction: CFStringRef;
    static kVTCompressionPropertyKey_YCbCrMatrix: CFStringRef;
    static kVTCompressionPropertyKey_MaxKeyFrameInterval: CFStringRef;
    static kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: CFStringRef;
    static kVTCompressionPropertyKey_ExpectedFrameRate: CFStringRef;
    static kVTCompressionPropertyKey_ProfileLevel: CFStringRef;
    static kVTProfileLevel_H264_High_AutoLevel: CFStringRef;
    static kVTProfileLevel_HEVC_Main_AutoLevel: CFStringRef;
    static kVTEncodeFrameOptionKey_ForceKeyFrame: CFStringRef;

    fn VTCompressionSessionCreate(
        allocator: CFAllocatorRef,
        width: i32,
        height: i32,
        codec_type: u32,
        encoder_specification: CFDictionaryRef,
        source_image_buffer_attributes: CFDictionaryRef,
        compressed_data_allocator: CFAllocatorRef,
        output_callback: Option<VTCompressionOutputCallback>,
        output_callback_ref_con: *mut c_void,
        compression_session_out: *mut VTCompressionSessionRef,
    ) -> i32;
    fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> i32;
    fn VTSessionSetProperty(
        session: VTCompressionSessionRef,
        property_key: CFStringRef,
        property_value: CFTypeRef,
    ) -> i32;
    fn VTCompressionSessionEncodeFrame(
        session: VTCompressionSessionRef,
        image_buffer: CVImageBufferRef,
        presentation_time_stamp: CMTime,
        duration: CMTime,
        frame_properties: CFDictionaryRef,
        source_frame_ref_con: *mut c_void,
        info_flags_out: *mut u32,
    ) -> i32;
    fn VTCompressionSessionCompleteFrames(
        session: VTCompressionSessionRef,
        complete_until_presentation_time_stamp: CMTime,
    ) -> i32;
    fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
}

// ── Process-wide Privacy Blackout Masker ──────────────────────────────────────

static GLOBAL_BLACKOUT: std::sync::OnceLock<Arc<BlackoutMasker>> = std::sync::OnceLock::new();
static BLACKOUT_GEN: AtomicU64 = AtomicU64::new(0);

/// Access the process-wide macOS [`BlackoutMasker`] shared by `SCStream` video
/// pipelines, lossless detail refreshes, and single-frame screenshots.
pub fn global_blackout_masker() -> &'static Arc<BlackoutMasker> {
    GLOBAL_BLACKOUT.get_or_init(|| Arc::new(BlackoutMasker::default()))
}

/// Synchronize the active [`BlackoutConfig`] across all running macOS capture
/// pipelines and bump the filter generation so active `SCStream`s dynamically
/// refresh their `SCContentFilter`.
pub fn sync_blackout_config(config: BlackoutConfig) {
    global_blackout_masker().update_config(config);
    BLACKOUT_GEN.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn blackout_generation() -> u64 {
    BLACKOUT_GEN.load(Ordering::Acquire)
}

const BLACKOUT_WINDOW_CACHE_TTL: Duration = Duration::from_millis(120);

#[derive(Default)]
struct BlackoutWindowCache {
    gen: u64,
    refreshed_at: Option<Instant>,
    blocked_rects: Vec<(f64, f64, f64, f64)>,
    target_window_blocked: bool,
}

/// Map a logical screen rectangle `(wx, wy, ww, wh)` into pixel-space
/// [`BlackoutRegion`] coordinates within a `(frame_w, frame_h)` frame whose
/// logical screen rect is `(fx, fy, fw, fh)`.
pub(crate) fn project_logical_rect_to_pixels(
    window_rect: (f64, f64, f64, f64),
    surface_rect: (f64, f64, f64, f64),
    frame_w: u32,
    frame_h: u32,
    label: Option<String>,
) -> Option<BlackoutRegion> {
    let (wx, wy, ww, wh) = window_rect;
    let (fx, fy, fw, fh) = surface_rect;
    if frame_w == 0 || frame_h == 0 || fw <= 0.0 || fh <= 0.0 || ww <= 0.0 || wh <= 0.0 {
        return None;
    }
    let ix0 = wx.max(fx);
    let iy0 = wy.max(fy);
    let ix1 = (wx + ww).min(fx + fw);
    let iy1 = (wy + wh).min(fy + fh);
    if ix1 <= ix0 || iy1 <= iy0 {
        return None;
    }
    let sx = f64::from(frame_w) / fw;
    let sy = f64::from(frame_h) / fh;
    let px0 = (((ix0 - fx) * sx).floor().max(0.0) as u32).min(frame_w);
    let py0 = (((iy0 - fy) * sy).floor().max(0.0) as u32).min(frame_h);
    let px1 = (((ix1 - fx) * sx).ceil().max(0.0) as u32).min(frame_w);
    let py1 = (((iy1 - fy) * sy).ceil().max(0.0) as u32).min(frame_h);
    if px1 <= px0 || py1 <= py0 {
        return None;
    }
    Some(BlackoutRegion::new(px0, py0, px1 - px0, py1 - py0, label))
}

/// Overwrite all blackout `regions` in-place inside a BGRA8 or bi-planar NV12
/// `CVPixelBuffer` BEFORE VideoToolbox encoding, lossless extraction, or AI
/// vision tapping. Returns total pixel/luma writes performed.
unsafe fn mask_pixel_buffer_in_place(
    raw_ptr: CVPixelBufferRef,
    pb_w: u32,
    pb_h: u32,
    regions: &[BlackoutRegion],
) -> usize {
    if raw_ptr.is_null() || pb_w == 0 || pb_h == 0 || regions.is_empty() {
        return 0;
    }
    if CVPixelBufferLockBaseAddress(raw_ptr, 0) != 0 {
        return 0;
    }
    let planes = CVPixelBufferGetPlaneCount(raw_ptr);
    let written = if planes == 0 {
        let base = CVPixelBufferGetBaseAddress(raw_ptr);
        let stride = CVPixelBufferGetBytesPerRow(raw_ptr);
        if !base.is_null() && stride >= (pb_w as usize).saturating_mul(4) {
            let len = stride.saturating_mul(pb_h as usize);
            let slice = std::slice::from_raw_parts_mut(base, len);
            mask_bgra_in_place(slice, pb_w, pb_h, stride, regions)
        } else {
            0
        }
    } else if planes >= 2 {
        let y_ptr = CVPixelBufferGetBaseAddressOfPlane(raw_ptr, 0);
        let y_stride = CVPixelBufferGetBytesPerRowOfPlane(raw_ptr, 0);
        let y_h = CVPixelBufferGetHeightOfPlane(raw_ptr, 0);
        let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(raw_ptr, 1);
        let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(raw_ptr, 1);
        let uv_h = CVPixelBufferGetHeightOfPlane(raw_ptr, 1);
        if !y_ptr.is_null() && !uv_ptr.is_null() && y_stride >= pb_w as usize && uv_stride > 0 && y_h > 0 && uv_h > 0 {
            let y_slice = std::slice::from_raw_parts_mut(y_ptr, y_stride.saturating_mul(y_h));
            let uv_slice = std::slice::from_raw_parts_mut(uv_ptr, uv_stride.saturating_mul(uv_h));
            mask_nv12_planes_in_place(y_slice, y_stride, uv_slice, uv_stride, pb_w, pb_h, regions)
        } else {
            0
        }
    } else {
        0
    };
    let _ = CVPixelBufferUnlockBaseAddress(raw_ptr, 0);
    written
}

pub(crate) fn build_display_content_filter(
    content: &SCShareableContent,
    display_id: u32,
    exclude_overlay: bool,
    blackout_cfg: &BlackoutConfig,
) -> Result<(SCContentFilter, screencapturekit::cg::CGRect)> {
    build_recording_display_filter(content, display_id, exclude_overlay, blackout_cfg, &[])
}

pub(crate) fn build_recording_display_filter(
    content: &SCShareableContent,
    display_id: u32,
    exclude_overlay: bool,
    blackout_cfg: &BlackoutConfig,
    excluded_windows: &[u32],
) -> Result<(SCContentFilter, screencapturekit::cg::CGRect)> {
    let display = content
        .displays()
        .into_iter()
        .find(|d| d.display_id() == display_id)
        .ok_or_else(|| anyhow!("ScreenCaptureKit does not list display {display_id}"))?;
    let df = display.frame();
    let own_pid = std::process::id() as i32;
    let exclude_blocked_apps = blackout_cfg.should_exclude_capture() && !blackout_cfg.blocked_apps.is_empty();

    let excluded_apps: Vec<_> = content
        .applications()
        .into_iter()
        .filter(|app| {
            let is_own = exclude_overlay && app.process_id() == own_pid;
            let is_blocked = exclude_blocked_apps
                && (blackout_cfg.matches_app(&app.application_name())
                    || blackout_cfg.matches_app(&app.bundle_identifier()));
            is_own || is_blocked
        })
        .collect();
    let excluded_refs: Vec<_> = excluded_apps.iter().collect();
    // ScreenCaptureKit *includes* exception windows of excluded apps.
    // Never pass such windows, even if explicitly excluded a second time.
    let mut exceptions = Vec::new();
    if !excluded_windows.is_empty() {
        let windows = content.windows();
        for &id in excluded_windows {
            let window = windows
                .iter()
                .find(|window| window.window_id() == id)
                .ok_or_else(|| anyhow!("excluded recorder window {id} is unavailable"))?;
            let owner = window
                .owning_application()
                .ok_or_else(|| anyhow!("cannot verify excluded window owner"))?;
            if !excluded_apps.iter().any(|app| app.process_id() == owner.process_id()) {
                exceptions.push(window.clone());
            }
        }
    }
    let exception_refs: Vec<_> = exceptions.iter().collect();
    let filter = SCContentFilter::create()
        .with_display(&display)
        .with_excluding_applications(&excluded_refs, &exception_refs)
        .build();
    Ok((filter, df))
}

/// Full-display masks must be clipped to the selected source rectangle.
pub(crate) struct DisplayCrop {
    pub full_pixels: (u32, u32),
    pub source_pixels: (f64, f64, f64, f64),
}

impl DisplayCrop {
    fn project(&self, mask: BlackoutRegion, width: u32, height: u32) -> Option<BlackoutRegion> {
        project_logical_rect_to_pixels(
            (
                f64::from(mask.x),
                f64::from(mask.y),
                f64::from(mask.width),
                f64::from(mask.height),
            ),
            self.source_pixels,
            width,
            height,
            mask.label,
        )
    }
}

/// A live viewer and a targeted recorder own different ScreenCaptureKit
/// streams. Apply the same policy to each surface before it leaves capture.
pub(crate) struct CapturePrivacy {
    pub display_crop: Option<DisplayCrop>,
    target: ResolvedTarget,
    display_frame: Option<(u32, (f64, f64, f64, f64))>,
    window_owner: Option<i64>,
    blackout_window_cache: Mutex<BlackoutWindowCache>,
}

impl CapturePrivacy {
    pub(crate) fn window(id: u32, owner: Option<i64>) -> Self {
        Self {
            target: ResolvedTarget::Window { id },
            display_crop: None,
            display_frame: None,
            window_owner: owner,
            blackout_window_cache: Mutex::default(),
        }
    }

    pub(crate) fn display(id: u32, frame: (f64, f64, f64, f64)) -> Self {
        Self {
            target: ResolvedTarget::Display { id },
            display_crop: None,
            display_frame: Some((id, frame)),
            window_owner: None,
            blackout_window_cache: Mutex::default(),
        }
    }

    pub(crate) fn protect(&self, buffer: &screencapturekit::CVPixelBuffer, generation: u64) -> bool {
        let raw = buffer.as_ptr();
        // SAFETY: the sample owns this buffer for the duration of the call.
        // The write lock in mask_pixel_buffer_in_place is released before
        // either presentation or recording can retain it.
        let (width, height) = unsafe { (CVPixelBufferGetWidth(raw) as u32, CVPixelBufferGetHeight(raw) as u32) };
        if width == 0 || height == 0 || generation != blackout_generation() {
            return false;
        }
        let regions = resolve_stream_blackout_regions(self, width, height);
        if !regions.is_empty() && unsafe { mask_pixel_buffer_in_place(raw, width, height, &regions) } == 0 {
            return false;
        }
        generation == blackout_generation()
    }
}

fn resolve_stream_blackout_regions(state: &CapturePrivacy, pb_w: u32, pb_h: u32) -> Vec<BlackoutRegion> {
    let cfg = global_blackout_masker().config();
    if !cfg.should_mask_pixels() {
        return Vec::new();
    }
    let display_id = match state.target {
        ResolvedTarget::Display { id } => Some(id),
        ResolvedTarget::Window { .. } => None,
    };
    let mut regions = if let Some(crop) = &state.display_crop {
        // Custom masks were selected on the whole display. Resolve those first,
        // then clip to the captured surface. Blocked apps use global points.
        cfg.resolve_custom_regions(crop.full_pixels.0, crop.full_pixels.1, display_id)
            .into_iter()
            .filter_map(|mask| crop.project(mask, pb_w, pb_h))
            .collect()
    } else {
        cfg.resolve_custom_regions(pb_w, pb_h, display_id)
    };

    let needs_window_lookup = !cfg.blocked_apps.is_empty();
    if !needs_window_lookup {
        return regions;
    }

    let cur_gen = blackout_generation();
    let mut cache = state.blackout_window_cache.lock().unwrap_or_else(|p| p.into_inner());
    let stale = cache.gen != cur_gen
        || cache
            .refreshed_at
            .is_none_or(|ts| ts.elapsed() >= BLACKOUT_WINDOW_CACHE_TTL);
    if stale {
        cache.gen = cur_gen;
        cache.refreshed_at = Some(Instant::now());
        cache.blocked_rects.clear();
        cache.target_window_blocked = false;
        match state.target {
            ResolvedTarget::Window { id } => {
                cache.target_window_blocked = crate::windows::describe_window(id).is_none_or(|desc| {
                    state.window_owner.is_some_and(|owner| owner != i64::from(desc.pid))
                        || cfg.matches_app(&desc.app_name)
                });
            }
            ResolvedTarget::Display { .. } => {
                let own_pid = std::process::id() as i32;
                for w in crate::windows::visible_windows_without_spaces() {
                    if w.pid != own_pid && cfg.matches_app(&w.app_name) {
                        cache
                            .blocked_rects
                            .push((w.bounds.x, w.bounds.y, w.bounds.width, w.bounds.height));
                    }
                }
            }
        }
    }

    if cache.target_window_blocked {
        regions.push(BlackoutRegion::new(0, 0, pb_w, pb_h, Some("blocked_app".to_owned())));
        return regions;
    }

    if let Some((_, surface_rect)) = state.display_frame {
        for &wrect in &cache.blocked_rects {
            if let Some(reg) =
                project_logical_rect_to_pixels(wrect, surface_rect, pb_w, pb_h, Some("blocked_app".to_owned()))
            {
                regions.push(reg);
            }
        }
    }
    regions
}

// ── Retained CVPixelBuffer wrapper ────────────────────────────────────────────

#[derive(Debug)]
struct RetainedPixelBuffer(NonNull<c_void>);

unsafe impl Send for RetainedPixelBuffer {}
unsafe impl Sync for RetainedPixelBuffer {}

impl RetainedPixelBuffer {
    unsafe fn retain_raw(ptr: CVPixelBufferRef) -> Option<Self> {
        let nn = NonNull::new(ptr)?;
        CFRetain(ptr as CFTypeRef);
        Some(Self(nn))
    }

    fn as_ptr(&self) -> CVPixelBufferRef {
        self.0.as_ptr()
    }
}

impl Clone for RetainedPixelBuffer {
    fn clone(&self) -> Self {
        unsafe { CFRetain(self.0.as_ptr() as CFTypeRef) };
        Self(self.0)
    }
}

impl Drop for RetainedPixelBuffer {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0.as_ptr() as CFTypeRef) };
    }
}

// ── VideoToolbox Encoder Session ──────────────────────────────────────────────

struct PendingFrameMeta {
    width: u16,
    height: u16,
    capture_ts_us: u64,
    geometry_epoch: u32,
    is_config_change: bool,
    submitted_at: Instant,
}

#[derive(Default)]
struct PipelineState {
    captured: AtomicU64,
    submitted: AtomicU64,
    encoded: Mutex<(u64, u64)>,
    force_idr: AtomicBool,
}

#[derive(Default, PartialEq, Eq)]
enum EncoderOutputRecovery {
    #[default]
    Continuous,
    WaitingForCapacity,
    KeyframeRequested,
}

#[derive(Default)]
struct EncoderOutputState {
    recovery: EncoderOutputRecovery,
    pending_config_change: bool,
}

struct VtCallbackCtx {
    codec: EncodedCodec,
    unit_tx: mpsc::Sender<EncodedUnit>,
    pipeline: Arc<PipelineState>,
    output: Mutex<EncoderOutputState>,
}

/// Active HEVC chroma profile selected for Apple Silicon VideoToolbox encoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HevcChromaProfile {
    /// Apple Silicon hardware HEVC Main 4:4:4 (full-resolution chroma for razor-sharp UI/code text).
    Main444,
    /// Apple Silicon hardware HEVC Main 4:2:2 10-bit (2× horizontal chroma resolution).
    Main42210,
    /// Standard HEVC Main 8-bit 4:2:0 (universal hardware decode compatibility).
    Main420,
}

impl HevcChromaProfile {
    fn vt_profile_cstr(self) -> Option<&'static std::ffi::CStr> {
        match self {
            Self::Main444 => Some(c"HEVC_Main444_AutoLevel"),
            Self::Main42210 => Some(c"HEVC_Main42210_AutoLevel"),
            Self::Main420 => None,
        }
    }
}

/// Probe Apple Silicon hardware VideoToolbox for the highest supported HEVC chroma profile
/// (`HEVC_Main444_AutoLevel` -> `HEVC_Main42210_AutoLevel` -> `HEVC_Main_AutoLevel`), cached once per process.
pub fn probe_hevc_high_chroma_profile() -> HevcChromaProfile {
    static CACHED: std::sync::OnceLock<HevcChromaProfile> = std::sync::OnceLock::new();
    *CACHED.get_or_init(|| {
        for candidate in [HevcChromaProfile::Main444, HevcChromaProfile::Main42210] {
            if probe_vt_hevc_profile_supported(candidate) {
                tracing::info!(profile = ?candidate, "Apple Silicon VideoToolbox hardware high-chroma HEVC supported");
                return candidate;
            }
        }
        HevcChromaProfile::Main420
    })
}

fn probe_vt_hevc_profile_supported(profile: HevcChromaProfile) -> bool {
    let Some(cstr) = profile.vt_profile_cstr() else {
        return true;
    };
    unsafe {
        let keys = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder];
        let values = [kCFBooleanTrue as CFTypeRef];
        let spec = CFDictionaryCreate(
            kCFAllocatorDefault,
            keys.as_ptr(),
            values.as_ptr(),
            1,
            ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
            ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
        );
        let mut session: VTCompressionSessionRef = ptr::null_mut();
        let create_st = VTCompressionSessionCreate(
            kCFAllocatorDefault,
            320,
            240,
            K_CM_VIDEO_CODEC_TYPE_HEVC,
            spec,
            ptr::null(),
            kCFAllocatorDefault,
            None,
            ptr::null_mut(),
            &mut session,
        );
        if !spec.is_null() {
            CFRelease(spec as CFTypeRef);
        }
        if create_st != 0 || session.is_null() {
            return false;
        }
        let cf_profile = CFStringCreateWithCString(kCFAllocatorDefault, cstr.as_ptr(), K_CF_STRING_ENCODING_UTF8);
        let ok = if cf_profile.is_null() {
            false
        } else {
            let set_st = VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel, cf_profile as CFTypeRef);
            CFRelease(cf_profile as CFTypeRef);
            set_st == 0 && VTCompressionSessionPrepareToEncodeFrames(session) == 0
        };
        VTCompressionSessionInvalidate(session);
        CFRelease(session as CFTypeRef);
        ok
    }
}

/// Race-free ScreenCaptureKit dirty-rectangle accumulator for automatic zero-copy ROI
/// static lossless refreshes. When a full-frame crisp baseline has already been delivered
/// and subsequent screen changes occupy <= 45% of the frame area (typing, terminal output,
/// cursor/hover updates), static lossless refreshes crop ONLY the changed IOSurface region
/// directly from the retained BGRA `CVPixelBuffer`.
#[derive(Debug, Default)]
struct DirtyRectTracker {
    generation: u64,
    bounds: Option<[f32; 4]>,
    has_full_baseline: bool,
}

impl DirtyRectTracker {
    const AA_PAD_PX: f32 = 8.0;
    const DEFAULT_MAX_ROI_AREA_RATIO: f32 = 0.45;

    fn record_pixel_rects(&mut self, rects: &[(f64, f64, f64, f64)], frame_w: u32, frame_h: u32) {
        self.generation = self.generation.wrapping_add(1);
        if frame_w == 0 || frame_h == 0 || rects.is_empty() {
            // If SCK omitted dirty-rect metadata, conservatively mark full-frame dirty
            // so we never skip refreshing a modified region.
            self.bounds = Some([0.0, 0.0, 1.0, 1.0]);
            return;
        }
        let fw = frame_w as f32;
        let fh = frame_h as f32;
        let pad_x = Self::AA_PAD_PX / fw;
        let pad_y = Self::AA_PAD_PX / fh;
        let mut min_x = 1.0_f32;
        let mut min_y = 1.0_f32;
        let mut max_x = 0.0_f32;
        let mut max_y = 0.0_f32;
        let mut any = false;

        for &(x, y, w, h) in rects {
            if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
                continue;
            }
            // Guard against coordinate-space scale mismatches by falling back to full frame.
            if x + w > f64::from(fw) * 1.05 || y + h > f64::from(fh) * 1.05 {
                self.bounds = Some([0.0, 0.0, 1.0, 1.0]);
                return;
            }
            let x0 = ((x as f32) / fw - pad_x).clamp(0.0, 1.0);
            let y0 = ((y as f32) / fh - pad_y).clamp(0.0, 1.0);
            let x1 = (((x + w) as f32) / fw + pad_x).clamp(0.0, 1.0);
            let y1 = (((y + h) as f32) / fh + pad_y).clamp(0.0, 1.0);
            if x1 > x0 && y1 > y0 {
                min_x = min_x.min(x0);
                min_y = min_y.min(y0);
                max_x = max_x.max(x1);
                max_y = max_y.max(y1);
                any = true;
            }
        }
        if !any {
            self.bounds = Some([0.0, 0.0, 1.0, 1.0]);
            return;
        }
        if let Some([bx, by, bw, bh]) = self.bounds {
            min_x = min_x.min(bx);
            min_y = min_y.min(by);
            max_x = max_x.max((bx + bw).min(1.0));
            max_y = max_y.max((by + bh).min(1.0));
        }
        self.bounds = Some([
            min_x,
            min_y,
            (max_x - min_x).clamp(0.0, 1.0),
            (max_y - min_y).clamp(0.0, 1.0),
        ]);
    }

    fn snapshot_for_static_refresh(&self, max_area_ratio: f32) -> (u64, Option<[f32; 4]>) {
        if !self.has_full_baseline {
            return (self.generation, None);
        }
        let Some([x, y, w, h]) = self.bounds else {
            return (self.generation, None);
        };
        if w > 0.0 && h > 0.0 && (w * h) <= max_area_ratio {
            (self.generation, Some([x, y, w, h]))
        } else {
            (self.generation, None)
        }
    }

    fn acknowledge_captured(&mut self, snapshot_gen: u64, full_frame: bool) {
        if self.generation == snapshot_gen {
            self.bounds = None;
            if full_frame {
                self.has_full_baseline = true;
            }
        }
    }

    fn reset_baseline(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.bounds = None;
        self.has_full_baseline = false;
    }
}

struct VtEncoder {
    session: VTCompressionSessionRef,
    #[allow(dead_code)]
    codec: EncodedCodec,
    #[allow(dead_code)]
    hevc_profile: HevcChromaProfile,
    width: u32,
    height: u32,
    last_live_sample: Option<Instant>,
    _ctx: Box<VtCallbackCtx>,
}

unsafe impl Send for VtEncoder {}
unsafe impl Sync for VtEncoder {}

impl VtEncoder {
    #[allow(clippy::too_many_arguments)]
    fn new(
        width: u32,
        height: u32,
        codec: EncodedCodec,
        bitrate_bps: u32,
        max_fps: u32,
        hevc_high_chroma: bool,
        unit_tx: mpsc::Sender<EncodedUnit>,
        pipeline: Arc<PipelineState>,
    ) -> Result<Self> {
        let normalized_codec = match codec {
            EncodedCodec::HevcAnnexB => EncodedCodec::HevcAnnexB,
            _ => EncodedCodec::H264AnnexB,
        };
        let vt_codec = match normalized_codec {
            EncodedCodec::HevcAnnexB => K_CM_VIDEO_CODEC_TYPE_HEVC,
            _ => K_CM_VIDEO_CODEC_TYPE_H264,
        };
        let desired_hevc_profile = if normalized_codec == EncodedCodec::HevcAnnexB && hevc_high_chroma {
            probe_hevc_high_chroma_profile()
        } else {
            HevcChromaProfile::Main420
        };
        let w = (width.max(2) & !1) as i32;
        let h = (height.max(2) & !1) as i32;
        let mut ctx = Box::new(VtCallbackCtx {
            codec: normalized_codec,
            unit_tx,
            pipeline,
            output: Mutex::new(EncoderOutputState::default()),
        });
        let ctx_ptr = &mut *ctx as *mut VtCallbackCtx as *mut c_void;
        let prepare = |specification, hevc_profile: HevcChromaProfile| unsafe {
            let mut session: VTCompressionSessionRef = ptr::null_mut();
            let status = VTCompressionSessionCreate(
                kCFAllocatorDefault,
                w,
                h,
                vt_codec,
                specification,
                ptr::null(),
                kCFAllocatorDefault,
                Some(vt_output_callback),
                ctx_ptr,
                &mut session,
            );
            if status != 0 || session.is_null() {
                return Err(anyhow!(
                    "VTCompressionSessionCreate({w}x{h}, {normalized_codec:?}) failed with OSStatus {status}"
                ));
            }

            let _ = VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue as CFTypeRef);
            // Keep encoding quality high on Apple Silicon hardware media engines;
            // setting speed-over-quality softens UI text edges unnecessarily.
            let _ = VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                kCFBooleanFalse as CFTypeRef,
            );
            // Zero frame delay: emit frame N immediately without holding it in a
            // compression reorder window (prevents Chromium hardware VideoDecoder
            // from waiting on sparse desktop updates).
            set_cf_i32(session, kVTCompressionPropertyKey_MaxFrameDelayCount, 0);
            let _ = VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_AllowFrameReordering,
                kCFBooleanFalse as CFTypeRef,
            );
            // Tag VUI color metadata explicitly (BT.709 primaries + sRGB transfer + BT.709 matrix)
            // so WebCodecs/WebRTC frames match lossless sRGB PNG refreshes with zero color pop.
            let _ = VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_ColorPrimaries,
                kCVImageBufferColorPrimaries_ITU_R_709_2 as CFTypeRef,
            );
            let _ = VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_TransferFunction,
                kCVImageBufferTransferFunction_sRGB as CFTypeRef,
            );
            let _ = VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_YCbCrMatrix,
                kCVImageBufferYCbCrMatrix_ITU_R_709_2 as CFTypeRef,
            );
            let mut actual_hevc_profile = HevcChromaProfile::Main420;
            match normalized_codec {
                EncodedCodec::HevcAnnexB => {
                    let mut applied = false;
                    if let Some(cstr) = hevc_profile.vt_profile_cstr() {
                        let cf_prof =
                            CFStringCreateWithCString(kCFAllocatorDefault, cstr.as_ptr(), K_CF_STRING_ENCODING_UTF8);
                        if !cf_prof.is_null() {
                            if VTSessionSetProperty(
                                session,
                                kVTCompressionPropertyKey_ProfileLevel,
                                cf_prof as CFTypeRef,
                            ) == 0
                            {
                                actual_hevc_profile = hevc_profile;
                                applied = true;
                            }
                            CFRelease(cf_prof as CFTypeRef);
                        }
                    }
                    if !applied {
                        let _ = VTSessionSetProperty(
                            session,
                            kVTCompressionPropertyKey_ProfileLevel,
                            kVTProfileLevel_HEVC_Main_AutoLevel as CFTypeRef,
                        );
                    }
                }
                _ => {
                    let _ = VTSessionSetProperty(
                        session,
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_H264_High_AutoLevel as CFTypeRef,
                    );
                }
            }
            let clamped_bps = bitrate_bps.clamp(100_000, 100_000_000);
            set_cf_i32(session, kVTCompressionPropertyKey_AverageBitRate, clamped_bps as i32);
            set_data_rate_limits(session, clamped_bps);
            let fps = max_fps.clamp(1, 120);
            set_cf_i32(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (fps * 4) as i32);
            set_cf_f64(session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 4.0);
            set_cf_f64(session, kVTCompressionPropertyKey_ExpectedFrameRate, f64::from(fps));

            let prep = VTCompressionSessionPrepareToEncodeFrames(session);
            if prep != 0 {
                VTCompressionSessionInvalidate(session);
                CFRelease(session as CFTypeRef);
                return Err(anyhow!(
                    "VTCompressionSessionPrepareToEncodeFrames failed with OSStatus {prep}"
                ));
            }
            Ok((session, actual_hevc_profile))
        };

        // Enable low-latency rate control for BOTH H.264 and HEVC (with clean fallback
        // to standard HEVC Main 4:2:0 or non-low-latency if an encoder rejects a spec).
        let try_open = |hevc_profile: HevcChromaProfile| -> Result<(VTCompressionSessionRef, HevcChromaProfile)> {
            let low_latency = unsafe {
                let keys = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl];
                let values = [kCFBooleanTrue as CFTypeRef];
                let specification = CFDictionaryCreate(
                    kCFAllocatorDefault,
                    keys.as_ptr(),
                    values.as_ptr(),
                    1,
                    ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
                    ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
                );
                if specification.is_null() {
                    None
                } else {
                    let result = prepare(specification, hevc_profile);
                    CFRelease(specification as CFTypeRef);
                    match result {
                        Ok(pair) => Some(pair),
                        Err(error) => {
                            tracing::debug!(%error, codec = ?normalized_codec, profile = ?hevc_profile, "VideoToolbox low-latency mode unavailable");
                            None
                        }
                    }
                }
            };
            match low_latency {
                Some(pair) => Ok(pair),
                None => prepare(ptr::null(), hevc_profile),
            }
        };

        let (session, active_hevc_profile) = match try_open(desired_hevc_profile) {
            Ok(pair) => pair,
            Err(err) if desired_hevc_profile != HevcChromaProfile::Main420 => {
                tracing::debug!(
                    %err,
                    desired = ?desired_hevc_profile,
                    "VideoToolbox high-chroma HEVC unavailable for geometry; falling back to Main 4:2:0"
                );
                try_open(HevcChromaProfile::Main420)?
            }
            Err(err) => return Err(err),
        };

        Ok(Self {
            session,
            codec: normalized_codec,
            hevc_profile: active_hevc_profile,
            width: w as u32,
            height: h as u32,
            last_live_sample: None,
            _ctx: ctx,
        })
    }

    fn update_rate(&self, previous: &VideoSourceConfig, config: &VideoSourceConfig) {
        unsafe {
            if previous.max_bitrate_bps != config.max_bitrate_bps {
                let clamped_bps = config.max_bitrate_bps.clamp(100_000, 100_000_000);
                set_cf_i32(
                    self.session,
                    kVTCompressionPropertyKey_AverageBitRate,
                    clamped_bps as i32,
                );
                set_data_rate_limits(self.session, clamped_bps);
            }
            if previous.max_fps != config.max_fps {
                let fps = config.max_fps.clamp(1, 120);
                set_cf_i32(
                    self.session,
                    kVTCompressionPropertyKey_MaxKeyFrameInterval,
                    (fps * 4) as i32,
                );
                set_cf_f64(self.session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 4.0);
                set_cf_f64(
                    self.session,
                    kVTCompressionPropertyKey_ExpectedFrameRate,
                    f64::from(fps),
                );
            }
        }
    }

    fn encode(
        &self,
        pixel_buffer: CVPixelBufferRef,
        pts_us: u64,
        duration_us: u64,
        force_keyframe: bool,
        meta: PendingFrameMeta,
    ) -> Result<()> {
        self._ctx.pipeline.submitted.fetch_add(1, Ordering::Relaxed);
        let pts = CMTime {
            value: pts_us as i64,
            timescale: 1_000_000,
            flags: 1,
            epoch: 0,
        };
        let duration = if duration_us > 0 {
            CMTime {
                value: duration_us as i64,
                timescale: 1_000_000,
                flags: 1,
                epoch: 0,
            }
        } else {
            K_CM_TIME_INVALID
        };
        let meta_ptr = Box::into_raw(Box::new(meta)) as *mut c_void;
        let frame_props = if force_keyframe {
            unsafe { make_force_keyframe_dict() }
        } else {
            ptr::null()
        };
        let status = unsafe {
            let mut flags = 0u32;
            let st = VTCompressionSessionEncodeFrame(
                self.session,
                pixel_buffer,
                pts,
                duration,
                frame_props,
                meta_ptr,
                &mut flags,
            );
            if !frame_props.is_null() {
                CFRelease(frame_props as CFTypeRef);
            }
            st
        };
        if status != 0 {
            unsafe {
                drop(Box::from_raw(meta_ptr as *mut PendingFrameMeta));
            }
            return Err(anyhow!("VTCompressionSessionEncodeFrame failed: OSStatus {status}"));
        }
        Ok(())
    }

    fn flush(&self) {
        unsafe {
            let _ = VTCompressionSessionCompleteFrames(self.session, K_CM_TIME_INVALID);
        }
    }
}

impl Drop for VtEncoder {
    fn drop(&mut self) {
        if !self.session.is_null() {
            unsafe {
                VTCompressionSessionInvalidate(self.session);
                CFRelease(self.session as CFTypeRef);
            }
            self.session = ptr::null_mut();
        }
    }
}

unsafe fn set_cf_i32(session: VTCompressionSessionRef, key: CFStringRef, value: i32) {
    let num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_SINT32_TYPE,
        &value as *const i32 as *const c_void,
    );
    if !num.is_null() {
        let _ = VTSessionSetProperty(session, key, num as CFTypeRef);
        CFRelease(num as CFTypeRef);
    }
}

unsafe fn set_cf_f64(session: VTCompressionSessionRef, key: CFStringRef, value: f64) {
    let num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_FLOAT64_TYPE,
        &value as *const f64 as *const c_void,
    );
    if !num.is_null() {
        let _ = VTSessionSetProperty(session, key, num as CFTypeRef);
        CFRelease(num as CFTypeRef);
    }
}

/// Cap 1-second peak burst rate at 1.5x average bitrate so IDR spikes and VBR QP
/// pumping do not overwhelm LAN/WAN/WebRTC links.
unsafe fn set_data_rate_limits(session: VTCompressionSessionRef, bitrate_bps: u32) {
    let peak_bytes_per_sec = ((f64::from(bitrate_bps) * 1.5) / 8.0).max(32_768.0);
    let window_secs: f64 = 1.0;
    let bytes_num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_FLOAT64_TYPE,
        &peak_bytes_per_sec as *const f64 as *const c_void,
    );
    let window_num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_FLOAT64_TYPE,
        &window_secs as *const f64 as *const c_void,
    );
    if !bytes_num.is_null() && !window_num.is_null() {
        let values = [bytes_num, window_num];
        let arr = CFArrayCreate(
            kCFAllocatorDefault,
            values.as_ptr(),
            2,
            ptr::addr_of!(kCFTypeArrayCallBacks),
        );
        if !arr.is_null() {
            let _ = VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, arr as CFTypeRef);
            CFRelease(arr as CFTypeRef);
        }
    }
    if !bytes_num.is_null() {
        CFRelease(bytes_num as CFTypeRef);
    }
    if !window_num.is_null() {
        CFRelease(window_num as CFTypeRef);
    }
}

unsafe fn make_force_keyframe_dict() -> CFDictionaryRef {
    let keys = [kVTEncodeFrameOptionKey_ForceKeyFrame];
    let vals = [kCFBooleanTrue];
    CFDictionaryCreate(
        kCFAllocatorDefault,
        keys.as_ptr(),
        vals.as_ptr(),
        1,
        &kCFTypeDictionaryKeyCallBacks as *const c_void,
        &kCFTypeDictionaryValueCallBacks as *const c_void,
    )
}

unsafe extern "C" fn vt_output_callback(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    _info_flags: u32,
    sample_buffer: CMSampleBufferRef,
) {
    let meta = if !source_frame_ref_con.is_null() {
        Some(Box::from_raw(source_frame_ref_con as *mut PendingFrameMeta))
    } else {
        None
    };

    if status != 0 || sample_buffer.is_null() || output_callback_ref_con.is_null() {
        tracing::warn!(
            status,
            sample_null = sample_buffer.is_null(),
            "VideoToolbox output callback dropped frame"
        );
        return;
    }
    let ctx = &*(output_callback_ref_con as *const VtCallbackCtx);
    let Some(meta) = meta else {
        return;
    };
    let encode_us = meta.submitted_at.elapsed().as_micros() as u64;
    {
        let mut encoded = ctx.pipeline.encoded.lock().unwrap_or_else(|p| p.into_inner());
        encoded.0 += 1;
        encoded.1 += encode_us;
    }

    let is_keyframe = sample_is_keyframe(sample_buffer);
    let mut output = ctx.output.lock().unwrap_or_else(|p| p.into_inner());
    output.pending_config_change |= meta.is_config_change;
    // Skip Annex-B conversion when there is no room for the result. A dropped
    // encoded frame breaks the prediction chain before the stream assigns sequences.
    let permit = match ctx.unit_tx.try_reserve() {
        Ok(permit) => permit,
        Err(mpsc::error::TrySendError::Full(_)) => {
            if is_keyframe || output.recovery == EncoderOutputRecovery::Continuous {
                output.recovery = EncoderOutputRecovery::WaitingForCapacity;
            }
            return;
        }
        Err(mpsc::error::TrySendError::Closed(_)) => return,
    };
    if !is_keyframe && output.recovery != EncoderOutputRecovery::Continuous {
        if output.recovery == EncoderOutputRecovery::WaitingForCapacity {
            ctx.pipeline.force_idr.store(true, Ordering::Release);
            output.recovery = EncoderOutputRecovery::KeyframeRequested;
        }
        return;
    }
    let mut annex_b = Vec::new();

    if is_keyframe {
        let fmt = CMSampleBufferGetFormatDescription(sample_buffer);
        if !fmt.is_null() {
            append_parameter_sets(fmt, ctx.codec, &mut annex_b);
        }
    }

    let block = CMSampleBufferGetDataBuffer(sample_buffer);
    if block.is_null() {
        tracing::warn!("VideoToolbox sample_buffer has null CMBlockBuffer");
        return;
    }
    let mut length_at_offset: usize = 0;
    let mut total_len: usize = 0;
    let mut data_ptr: *mut u8 = ptr::null_mut();
    let ptr_st = CMBlockBufferGetDataPointer(block, 0, &mut length_at_offset, &mut total_len, &mut data_ptr);
    if ptr_st != 0 || data_ptr.is_null() || total_len == 0 {
        tracing::warn!(
            ptr_st,
            total_len,
            length_at_offset,
            "CMBlockBufferGetDataPointer failed"
        );
        return;
    }
    let raw_owned;
    let raw = if length_at_offset >= total_len {
        std::slice::from_raw_parts(data_ptr, total_len)
    } else {
        let mut buf = vec![0u8; total_len];
        extern "C" {
            fn CMBlockBufferCopyDataBytes(
                the_source_buffer: CMBlockBufferRef,
                offset_to_data: usize,
                data_length: usize,
                destination: *mut u8,
            ) -> i32;
        }
        let copy_st = CMBlockBufferCopyDataBytes(block, 0, total_len, buf.as_mut_ptr());
        if copy_st != 0 {
            tracing::warn!(copy_st, total_len, "CMBlockBufferCopyDataBytes failed");
            return;
        }
        raw_owned = buf;
        raw_owned.as_slice()
    };
    annex_b.reserve(total_len);
    if !avcc_to_annex_b(raw, &mut annex_b) || annex_b.is_empty() {
        tracing::warn!(raw_len = raw.len(), "avcc_to_annex_b produced empty output");
        return;
    }

    permit.send(EncodedUnit {
        codec: ctx.codec,
        is_keyframe,
        is_config_change: std::mem::take(&mut output.pending_config_change),
        is_roi: false,
        width: meta.width,
        height: meta.height,
        capture_ts_us: meta.capture_ts_us,
        encode_us,
        geometry_epoch: meta.geometry_epoch,
        data: annex_b,
    });
    output.recovery = EncoderOutputRecovery::Continuous;
}

unsafe fn sample_is_keyframe(sample_buffer: CMSampleBufferRef) -> bool {
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample_buffer, 0);
    if attachments.is_null() || CFArrayGetCount(attachments) == 0 {
        return true;
    }
    let dict = CFArrayGetValueAtIndex(attachments, 0) as CFDictionaryRef;
    if dict.is_null() {
        return true;
    }
    let mut not_sync: *const c_void = ptr::null();
    if CFDictionaryGetValueIfPresent(dict, kCMSampleAttachmentKey_NotSync, &mut not_sync) == 0 {
        return true;
    }
    if not_sync.is_null() {
        return true;
    }
    CFBooleanGetValue(not_sync as CFBooleanRef) == 0
}

unsafe fn append_parameter_sets(fmt: CMFormatDescriptionRef, codec: EncodedCodec, out: &mut Vec<u8>) {
    let mut count: usize = 0;
    let first_status = match codec {
        EncodedCodec::HevcAnnexB => CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
            fmt,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut count,
            ptr::null_mut(),
        ),
        _ => CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            fmt,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut count,
            ptr::null_mut(),
        ),
    };
    if first_status != 0 || count == 0 {
        return;
    }
    for idx in 0..count {
        let mut ptr_out: *const u8 = ptr::null();
        let mut size_out: usize = 0;
        let st = match codec {
            EncodedCodec::HevcAnnexB => CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                fmt,
                idx,
                &mut ptr_out,
                &mut size_out,
                ptr::null_mut(),
                ptr::null_mut(),
            ),
            _ => CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                fmt,
                idx,
                &mut ptr_out,
                &mut size_out,
                ptr::null_mut(),
                ptr::null_mut(),
            ),
        };
        if st == 0 && !ptr_out.is_null() && size_out > 0 {
            out.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
            out.extend_from_slice(std::slice::from_raw_parts(ptr_out, size_out));
        }
    }
}

fn avcc_to_annex_b(raw: &[u8], out: &mut Vec<u8>) -> bool {
    let mut offset = 0usize;
    let mut wrote = false;
    while offset + 4 <= raw.len() {
        let len = u32::from_be_bytes([raw[offset], raw[offset + 1], raw[offset + 2], raw[offset + 3]]) as usize;
        offset += 4;
        if len == 0 || offset + len > raw.len() {
            break;
        }
        out.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        out.extend_from_slice(&raw[offset..offset + len]);
        offset += len;
        wrote = true;
    }
    wrote
}

// ── NV12 / BGRA -> Lossless RGB8 PNG (with optional 8-byte ROI placement header) ──

struct EncodedLosslessCrop {
    png: Vec<u8>,
    crop_x: u32,
    crop_y: u32,
    crop_w: u32,
    crop_h: u32,
    full_w: u32,
    full_h: u32,
}

type RgbCropResult = (Vec<u8>, u32, u32, u32, u32, u32, u32);

fn pixel_buffer_rgb(pb: RetainedPixelBuffer, roi: Option<[f32; 4]>) -> Result<RgbCropResult> {
    unsafe {
        let ptr = pb.as_ptr();
        let lock_err = CVPixelBufferLockBaseAddress(ptr, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
        if lock_err != 0 {
            return Err(anyhow!("CVPixelBufferLockBaseAddress failed: {lock_err}"));
        }
        let res = (|| -> Result<RgbCropResult> {
            let planes = CVPixelBufferGetPlaneCount(ptr);
            let width = CVPixelBufferGetWidth(ptr);
            let height = CVPixelBufferGetHeight(ptr);
            if width == 0 || height == 0 {
                return Err(anyhow!("empty CVPixelBuffer"));
            }
            if planes == 0 {
                // Non-planar 32-bit BGRA (4:4:4 sharp text mode) -> true lossless RGB8 PNG.
                let base = CVPixelBufferGetBaseAddress(ptr);
                let stride = CVPixelBufferGetBytesPerRow(ptr);
                if base.is_null() || stride < width * 4 {
                    return Err(anyhow!("invalid BGRA CVPixelBuffer layout"));
                }
                let raw = std::slice::from_raw_parts(base, stride.saturating_mul(height));
                return bgra_slice_to_rgb(width, height, raw, stride, roi);
            }
            if planes < 2 {
                return Err(anyhow!("expected BGRA or bi-planar NV12 CVPixelBuffer"));
            }
            let full_range = CVPixelBufferGetPixelFormatType(ptr) == K_CV_PIXEL_FORMAT_420F;
            let y_base = CVPixelBufferGetBaseAddressOfPlane(ptr, 0);
            let y_stride = CVPixelBufferGetBytesPerRowOfPlane(ptr, 0);
            let y_h = CVPixelBufferGetHeightOfPlane(ptr, 0);
            let uv_base = CVPixelBufferGetBaseAddressOfPlane(ptr, 1);
            let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(ptr, 1);
            let uv_w = CVPixelBufferGetWidthOfPlane(ptr, 1);
            let uv_h = CVPixelBufferGetHeightOfPlane(ptr, 1);
            if y_base.is_null() || uv_base.is_null() {
                return Err(anyhow!("null CVPixelBuffer plane pointer"));
            }
            let y_slice = std::slice::from_raw_parts(y_base, y_stride.saturating_mul(y_h));
            let uv_slice = std::slice::from_raw_parts(uv_base, uv_stride.saturating_mul(uv_h));
            nv12_slices_to_rgb(
                width, height, y_slice, y_stride, uv_slice, uv_stride, uv_w, uv_h, full_range, roi,
            )
        })();
        let _ = CVPixelBufferUnlockBaseAddress(ptr, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
        res
    }
}

fn encode_nv12_pixel_buffer_png(pb: RetainedPixelBuffer, roi: Option<[f32; 4]>) -> Result<EncodedLosslessCrop> {
    let (rgb, crop_x, crop_y, crop_w, crop_h, full_w, full_h) = pixel_buffer_rgb(pb, roi)?;
    // Compression no longer owns a ScreenCaptureKit surface.
    let png = encode_rgb8_png_fast(&rgb, crop_w, crop_h)?;
    Ok(EncodedLosslessCrop {
        png,
        crop_x,
        crop_y,
        crop_w,
        crop_h,
        full_w,
        full_h,
    })
}

fn resolve_crop_rect(width: usize, height: usize, roi: Option<[f32; 4]>) -> (usize, usize, usize, usize) {
    if let Some([nx, ny, nw, nh]) = roi {
        let nx = f64::from(nx).clamp(0.0, 1.0);
        let ny = f64::from(ny).clamp(0.0, 1.0);
        let nw = f64::from(nw).clamp(0.01, 1.0).min(1.0 - nx);
        let nh = f64::from(nh).clamp(0.01, 1.0).min(1.0 - ny);
        let x0 = ((nx * width as f64).floor() as usize).min(width.saturating_sub(1));
        let y0 = ((ny * height as f64).floor() as usize).min(height.saturating_sub(1));
        let cw = ((nw * width as f64).round() as usize).max(1).min(width - x0);
        let ch = ((nh * height as f64).round() as usize).max(1).min(height - y0);
        (x0, y0, cw, ch)
    } else {
        (0, 0, width, height)
    }
}

/// Fast lossless RGB8 PNG encoder using `image` / `png` crate's streaming `fdeflate` + Sub filter
/// (benchmarked at ~4.08ms for 1920x1080 on Apple Silicon — 3.5x faster than naive push-filtered buffers).
fn encode_rgb8_png_fast(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    let mut png = Vec::with_capacity((width as usize * height as usize) / 4);
    PngEncoder::new_with_quality(Cursor::new(&mut png), CompressionType::Fast, FilterType::Sub)
        .write_image(rgb, width, height, ColorType::Rgb8.into())
        .map_err(|e| anyhow!("PNG encode failed: {e}"))?;
    Ok(png)
}

#[inline]
fn bgra_row_to_rgb_scalar(src_row: &[u8], dst_row: &mut [u8], pixels: usize) {
    let chunks = pixels / 4;
    for c in 0..chunks {
        let si = c * 16;
        let di = c * 12;
        let s = &src_row[si..si + 16];
        let d = &mut dst_row[di..di + 12];
        d[0] = s[2];
        d[1] = s[1];
        d[2] = s[0];
        d[3] = s[6];
        d[4] = s[5];
        d[5] = s[4];
        d[6] = s[10];
        d[7] = s[9];
        d[8] = s[8];
        d[9] = s[14];
        d[10] = s[13];
        d[11] = s[12];
    }
    for dx in (chunks * 4)..pixels {
        let si = dx * 4;
        let di = dx * 3;
        dst_row[di] = src_row[si + 2];
        dst_row[di + 1] = src_row[si + 1];
        dst_row[di + 2] = src_row[si];
    }
}

#[cfg(target_arch = "aarch64")]
#[inline]
fn bgra_row_to_rgb_fast(src_row: &[u8], dst_row: &mut [u8], pixels: usize) {
    use std::arch::aarch64::{uint8x16x3_t, vld4q_u8, vst3q_u8};
    // Process 16 pixels (64B BGRA -> 48B RGB) per hardware NEON deinterleave/interleave instruction pair.
    let simd_blocks = pixels / 16;
    let src_ptr = src_row.as_ptr();
    let dst_ptr = dst_row.as_mut_ptr();
    for b in 0..simd_blocks {
        unsafe {
            let bgra = vld4q_u8(src_ptr.add(b * 64));
            let rgb = uint8x16x3_t(bgra.2, bgra.1, bgra.0);
            vst3q_u8(dst_ptr.add(b * 48), rgb);
        }
    }
    let done = simd_blocks * 16;
    if done < pixels {
        bgra_row_to_rgb_scalar(&src_row[done * 4..], &mut dst_row[done * 3..], pixels - done);
    }
}

#[cfg(not(target_arch = "aarch64"))]
#[inline]
fn bgra_row_to_rgb_fast(src_row: &[u8], dst_row: &mut [u8], pixels: usize) {
    bgra_row_to_rgb_scalar(src_row, dst_row, pixels);
}

fn bgra_slice_to_rgb(
    width: usize,
    height: usize,
    bgra: &[u8],
    stride: usize,
    roi: Option<[f32; 4]>,
) -> Result<RgbCropResult> {
    let (crop_x, crop_y, crop_w, crop_h) = resolve_crop_rect(width, height, roi);
    let mut rgb = vec![0u8; crop_w * crop_h * 3];
    for dy in 0..crop_h {
        let sy = crop_y + dy;
        let row_start = sy * stride + crop_x * 4;
        let Some(src_row) = bgra.get(row_start..row_start + crop_w * 4) else {
            continue;
        };
        let dst_row = &mut rgb[dy * crop_w * 3..(dy + 1) * crop_w * 3];
        bgra_row_to_rgb_fast(src_row, dst_row, crop_w);
    }
    Ok((
        rgb,
        crop_x as u32,
        crop_y as u32,
        crop_w as u32,
        crop_h as u32,
        width as u32,
        height as u32,
    ))
}

#[allow(clippy::too_many_arguments)]
fn nv12_slices_to_rgb(
    width: usize,
    height: usize,
    y_plane: &[u8],
    y_stride: usize,
    uv_plane: &[u8],
    uv_stride: usize,
    uv_w: usize,
    uv_h: usize,
    full_range: bool,
    roi: Option<[f32; 4]>,
) -> Result<RgbCropResult> {
    let (crop_x, crop_y, crop_w, crop_h) = resolve_crop_rect(width, height, roi);

    let mut rgb = vec![0u8; crop_w * crop_h * 3];
    let uv_max_x = uv_w.saturating_sub(1);
    let uv_max_y = uv_h.saturating_sub(1);
    for dy in 0..crop_h {
        let sy = crop_y + dy;
        let uvy = (sy >> 1).min(uv_max_y);
        let y_row_start = sy * y_stride;
        let uv_row_start = uvy * uv_stride;
        let y_row = y_plane.get(y_row_start..y_row_start + width).unwrap_or(&[]);
        let uv_row = uv_plane.get(uv_row_start..uv_row_start + uv_w * 2).unwrap_or(&[]);
        let out_row = &mut rgb[dy * crop_w * 3..(dy + 1) * crop_w * 3];

        let fast_bounds =
            y_row.len() >= crop_x + crop_w && uv_row.len() >= ((crop_x + crop_w - 1) >> 1).min(uv_max_x) * 2 + 2;
        for dx in 0..crop_w {
            let sx = crop_x + dx;
            let (yv, cb, cr) = if fast_bounds {
                let uvx2 = ((sx >> 1).min(uv_max_x)) << 1;
                (
                    y_row[sx] as i32,
                    uv_row[uvx2] as i32 - 128,
                    uv_row[uvx2 + 1] as i32 - 128,
                )
            } else {
                let uvx = (sx >> 1).min(uv_max_x);
                (
                    *y_plane.get(y_row_start + sx).unwrap_or(&0) as i32,
                    *uv_plane.get(uv_row_start + uvx * 2).unwrap_or(&128) as i32 - 128,
                    *uv_plane.get(uv_row_start + uvx * 2 + 1).unwrap_or(&128) as i32 - 128,
                )
            };
            let out_idx = dx * 3;
            if full_range {
                // Full-range BT.709 (0..255 luma, 0..255 chroma centered at 128) matching `YCbCr_420f`.
                let y256 = (yv << 8) + 128;
                out_row[out_idx] = ((y256 + 403 * cr) >> 8).clamp(0, 255) as u8;
                out_row[out_idx + 1] = ((y256 - 48 * cb - 120 * cr) >> 8).clamp(0, 255) as u8;
                out_row[out_idx + 2] = ((y256 + 475 * cb) >> 8).clamp(0, 255) as u8;
            } else {
                // Video-range BT.709 (16..235 luma, 16..240 chroma) matching `YCbCr_420v`.
                let y298 = 298 * (yv - 16).max(0) + 128;
                out_row[out_idx] = ((y298 + 459 * cr) >> 8).clamp(0, 255) as u8;
                out_row[out_idx + 1] = ((y298 - 55 * cb - 136 * cr) >> 8).clamp(0, 255) as u8;
                out_row[out_idx + 2] = ((y298 + 541 * cb) >> 8).clamp(0, 255) as u8;
            }
        }
    }

    Ok((
        rgb,
        crop_x as u32,
        crop_y as u32,
        crop_w as u32,
        crop_h as u32,
        width as u32,
        height as u32,
    ))
}

fn crop_png_bytes(png_bytes: &[u8], roi: Option<[f32; 4]>) -> Result<EncodedLosslessCrop> {
    let img = image::load_from_memory(png_bytes)?.to_rgb8();
    let (w, h) = (img.width(), img.height());
    if let Some([nx, ny, nw, nh]) = roi {
        let (x0, y0, cw, ch) = resolve_crop_rect(w as usize, h as usize, Some([nx, ny, nw, nh]));
        let cropped = image::imageops::crop_imm(&img, x0 as u32, y0 as u32, cw as u32, ch as u32).to_image();
        let out = encode_rgb8_png_fast(cropped.as_raw(), cw as u32, ch as u32)?;
        Ok(EncodedLosslessCrop {
            png: out,
            crop_x: x0 as u32,
            crop_y: y0 as u32,
            crop_w: cw as u32,
            crop_h: ch as u32,
            full_w: w,
            full_h: h,
        })
    } else {
        Ok(EncodedLosslessCrop {
            png: png_bytes.to_vec(),
            crop_x: 0,
            crop_y: 0,
            crop_w: w,
            crop_h: h,
            full_w: w,
            full_h: h,
        })
    }
}

// ── Target resolution & unified ScreenCaptureKit session ──────────────────────

#[derive(Clone, Copy, Debug)]
enum ResolvedTarget {
    Display { id: u32 },
    Window { id: u32 },
}

impl ResolvedTarget {
    fn refresh_hz(self) -> Option<f64> {
        match self {
            Self::Display { id } => crate::display::refresh_hz(id),
            Self::Window { .. } => None,
        }
    }
}

const STANDARD_REFRESH_FPS: u32 = 60;
const CACHED_KEYFRAME_DELAY: Duration = Duration::from_millis(50);
const TRAILING_FRAME_GRACE: Duration = Duration::from_millis(4);

#[cfg(test)]
fn bounded_video_fps(config: &VideoSourceConfig, display_hz: Option<f64>) -> u32 {
    let (_, _, fps) = resolve_dynamic_smooth_dimensions(config, display_hz);
    fps
}

/// Joint resolution + FPS scheduler (T8):
/// - When `dynamic_smooth_120` is enabled for H.264 on Retina (>1080p) + high-refresh display,
///   scales the motion capture surface proportionally inside the `1920×1080` pixel budget
///   (e.g., `2880×1800` → `1728×1080`) so VideoToolbox sustains 120 FPS instead of clamping to 60 FPS.
/// - HEVC (`HevcAnnexB`) preserves native high resolution up to 120 FPS.
fn resolve_dynamic_smooth_dimensions(config: &VideoSourceConfig, display_hz: Option<f64>) -> (u32, u32, u32) {
    let mut w = (config.width.max(2) & !1).min(7680);
    let mut h = (config.height.max(2) & !1).min(7680);
    let mut fps = config.max_fps.clamp(1, 120);
    if let Some(hz) = display_hz.filter(|hz| hz.is_finite()) {
        fps = fps.min((hz.round() as u32).max(1));
    }
    if config.preferred_codec != EncodedCodec::HevcAnnexB {
        let pixels = u64::from(w) * u64::from(h);
        let budget = 1920u64 * 1080u64;
        if pixels > budget {
            if config.dynamic_smooth_120 {
                let scale = (1920.0 / f64::from(w)).min(1080.0 / f64::from(h)).min(1.0);
                let target_w = (((f64::from(w) * scale).round() as u32).max(2) & !1).min(w);
                let target_h = (((f64::from(h) * scale).round() as u32).max(2) & !1).min(h);
                w = target_w;
                h = target_h;
            } else {
                fps = fps.min(STANDARD_REFRESH_FPS);
            }
        }
    }
    (w, h, fps)
}

pub(crate) struct CapturePacer {
    interval: f64,
    next_frame: Option<f64>,
    last_timestamp: Option<f64>,
}

impl CapturePacer {
    pub(crate) fn new(max_fps: u32) -> Self {
        Self {
            interval: 1.0 / f64::from(max_fps),
            next_frame: None,
            last_timestamp: None,
        }
    }

    pub(crate) fn interval(&self) -> f64 {
        self.interval
    }

    pub(crate) fn next_deadline(&self) -> Option<f64> {
        self.next_frame
    }

    pub(crate) fn accepts(&mut self, timestamp: f64) -> bool {
        if self.last_timestamp.is_some_and(|last| timestamp < last) {
            self.next_frame = None;
        }
        self.last_timestamp = Some(timestamp);
        let deadline = self.next_frame.unwrap_or(timestamp);
        // At low rates, a proportional tolerance can accept a frame an entire
        // display refresh early. Bound it while keeping high-refresh jitter tolerance.
        if timestamp + (self.interval / 3.0).min(0.004) < deadline {
            return false;
        }
        // Keep the phase across small changes in capture cadence. Rebase after a gap so
        // idle time or a stall does not let a faster display burst past the target.
        let base = if timestamp >= deadline + self.interval {
            timestamp
        } else {
            deadline
        };
        self.next_frame = Some(base + self.interval);
        true
    }
}

fn resolve_target(target_id: &str) -> Result<ResolvedTarget> {
    if target_id == "primary" || target_id == "display:primary" {
        let main = unsafe { core_graphics::display::CGMainDisplayID() };
        return Ok(ResolvedTarget::Display { id: main });
    }
    if let Some(rest) = target_id.strip_prefix("display:") {
        let id = rest
            .parse::<u32>()
            .map_err(|_| anyhow!("invalid display target id '{target_id}'"))?;
        return Ok(ResolvedTarget::Display { id });
    }
    if let Some(rest) = target_id.strip_prefix("window:") {
        let id = rest
            .parse::<u32>()
            .map_err(|_| anyhow!("invalid window target id '{target_id}'"))?;
        return Ok(ResolvedTarget::Window { id });
    }
    if let Ok(id) = target_id.parse::<u32>() {
        if crate::windows::window_bounds_by_id(id).is_some() {
            return Ok(ResolvedTarget::Window { id });
        }
        return Ok(ResolvedTarget::Display { id });
    }
    Err(anyhow!("unsupported macOS target id '{target_id}'"))
}

struct DeferredPacedFrame {
    buffer: RetainedPixelBuffer,
    pb_w: u32,
    pb_h: u32,
    pts_us: u64,
    capture_ts_us: u64,
    received_at: Instant,
    ready_at: Instant,
}

struct SecondaryEncoderSlot {
    spec: ramulus_computer_core::stream_engine::SecondaryRenditionConfig,
    encoder: VtEncoder,
    pacer: CapturePacer,
}

#[derive(Clone)]
struct WindowSample {
    buffer: RetainedPixelBuffer,
    capture_ts_us: u64,
    geometry_epoch: u32,
    blackout_gen: u64,
}

struct StreamSharedState {
    config: Mutex<VideoSourceConfig>,
    capture_pacer: Mutex<CapturePacer>,
    deferred_frame: Mutex<Option<DeferredPacedFrame>>,
    deferred_frame_changed: Notify,
    first_sample_pts_s: Mutex<Option<f64>>,
    encoder: Mutex<VtEncoder>,
    secondary_encoder: Mutex<Option<SecondaryEncoderSlot>>,
    opus_encoder: Mutex<Option<ramulus_media_core::OpusAudioEncoder>>,
    unit_tx: mpsc::Sender<EncodedUnit>,
    observer_unit_tx: mpsc::Sender<EncodedUnit>,
    audio_tx: mpsc::Sender<EncodedUnit>,
    damage_signal: Option<Arc<DamageSignal>>,
    dirty_tracker: Arc<Mutex<DirtyRectTracker>>,
    latest_frame: Arc<Mutex<Option<WindowSample>>>,
    pending_config_change: AtomicBool,
    geometry_epoch: AtomicU32,
    audio_seq: AtomicU32,
    start_instant: Instant,
    privacy: CapturePrivacy,
    window_geometry: Mutex<WindowGeometry>,
    runtime: tokio::runtime::Handle,
    pipeline: Arc<PipelineState>,
}

struct WindowGeometry {
    bounds: Option<crate::windows::WindowBounds>,
    last_sample_bounds: Option<Instant>,
    last_fallback: Option<Instant>,
    fallback_in_flight: bool,
}

fn update_window_geometry(
    state: &StreamSharedState,
    geometry: &mut WindowGeometry,
    bounds: crate::windows::WindowBounds,
) {
    if geometry.bounds.as_ref().is_some_and(|previous| {
        (previous.x - bounds.x).abs() > 0.5
            || (previous.y - bounds.y).abs() > 0.5
            || (previous.width - bounds.width).abs() > 0.5
            || (previous.height - bounds.height).abs() > 0.5
    }) {
        state.geometry_epoch.fetch_add(1, Ordering::AcqRel);
    }
    geometry.bounds = Some(bounds);
}

pub struct MacVideoSource {
    target: ResolvedTarget,
    stream: Option<Arc<SCStream>>,
    owner: Option<startup::Owner>,
    recovery: startup::Recovery,
    shared: Option<Arc<StreamSharedState>>,
    unit_rx: Option<mpsc::Receiver<EncodedUnit>>,
    observer_unit_rx: Option<mpsc::Receiver<EncodedUnit>>,
    audio_rx: Option<mpsc::Receiver<EncodedUnit>>,
    keyframe_deadline: Option<Instant>,
    capture_config_fps: u32,
    blackout_gen: u64,
}

impl MacVideoSource {
    pub fn new(target_id: &str) -> Result<Self> {
        Ok(Self::empty(resolve_target(target_id)?))
    }

    fn empty(target: ResolvedTarget) -> Self {
        Self {
            target,
            owner: None,
            recovery: startup::Recovery::default(),
            stream: None,
            shared: None,
            unit_rx: None,
            observer_unit_rx: None,
            audio_rx: None,
            keyframe_deadline: None,
            capture_config_fps: 0,
            blackout_gen: 0,
        }
    }

    fn capture_rate_for(max_fps: u32) -> u32 {
        if max_fps > STANDARD_REFRESH_FPS {
            120
        } else {
            max_fps
        }
    }

    fn build_sc_config(
        config: &VideoSourceConfig,
        capture_config_fps: u32,
        target: ResolvedTarget,
    ) -> SCStreamConfiguration {
        let out_w = (config.width.max(2) & !1).min(7680);
        let out_h = (config.height.max(2) & !1).min(7680);
        // A minimum interval equal to the display period can miss refreshes.
        // At 60 FPS and above, capture at native cadence and pace the encoder.
        // Keep queue_depth >= 3..6 so holding `latest_frame` + static refresh clone +
        // VideoToolbox in-flight frames never starves the IOSurface pool.
        let (interval, queue_depth) = if capture_config_fps >= STANDARD_REFRESH_FPS {
            let depth = if u64::from(out_w) * u64::from(out_h) > 1920 * 1080 {
                6
            } else {
                4
            };
            (SCKTime::new(0, 1), depth)
        } else {
            (SCKTime::new(1, capture_config_fps as i32), 3)
        };
        // Prefer full-range 4:2:0 (`YCbCr_420f`) for standard video, and 32-bit BGRA
        // when `sharp_text` is enabled so 4:4:4 static/ROI lossless refreshes stay subpixel-exact.
        let pixel_format = if config.sharp_text {
            PixelFormat::BGRA
        } else {
            PixelFormat::YCbCr_420f
        };
        let mut sc = SCStreamConfiguration::new()
            .with_width(out_w)
            .with_height(out_h)
            .with_pixel_format(pixel_format)
            .with_color_space_name("kCGColorSpaceSRGB")
            .with_color_matrix("ITU_R_709_2")
            .with_capture_resolution_type(SCCaptureResolutionType::Best)
            .with_shows_cursor(!config.hide_system_cursor)
            .with_minimum_frame_interval(&interval)
            .with_queue_depth(queue_depth);
        if matches!(target, ResolvedTarget::Window { .. }) {
            // Strip macOS drop shadows so normalized click coordinates map 1:1 to window bounds.
            sc = sc.with_ignores_shadows_single_window(true).with_should_be_opaque(true);
        }
        if config.audio_enabled {
            sc = sc
                .with_captures_audio(true)
                .with_sample_rate(48_000)
                .with_channel_count(2);
        }
        sc
    }

    async fn configure(&mut self, config: VideoSourceConfig) -> Result<()> {
        let (expected_owner, epoch) = if let Some(owner) = &self.owner {
            if !owner.interrupted() {
                return self.reconfigure_sync(config);
            }
            if !owner.recovery_due(&self.recovery) {
                return Err(anyhow!("screen capture is interrupted"));
            }
            self.recovery.begin();
            let pid = self.shared.as_ref().and_then(|s| s.privacy.window_owner);
            if matches!(self.target, ResolvedTarget::Window { .. }) && pid.is_none() {
                return Err(anyhow!("missing original window owner"));
            }
            (pid, self.current_geometry_epoch().saturating_add(1))
        } else {
            (None, 1)
        };
        let target = self.target;
        let (mut source, owner) = startup::open(
            &startup::STARTS,
            startup::START_TIMEOUT,
            move |signal| Self::empty(target).start_sync(config, signal, expected_owner, epoch),
            |source| {
                if self.owner.as_ref().is_some_and(|o| o.signal_terminated()) {
                    return Err(anyhow!("screen capture stopped during recovery"));
                }
                if source.blackout_gen != blackout_generation() {
                    return Err(anyhow!("screen privacy policy changed during stream startup"));
                }
                Ok(())
            },
        )
        .await?;
        source.owner = Some(owner);
        source.recovery = self.recovery;
        let shared = source
            .shared
            .as_ref()
            .ok_or_else(|| anyhow!("missing started capture state"))?;
        // Retire the interrupted delegate before registering its replacement. The old
        // worker owns teardown, even when ScreenCaptureKit never completes stop_capture.
        drop(self.detach());
        if let (Some((id, (x, y, width, height))), Some(signal)) = (shared.privacy.display_frame, &shared.damage_signal)
        {
            let cache = Arc::clone(&shared.latest_frame);
            crate::damage_watch::register_external_stream(
                id,
                screencapturekit::cg::CGRect::new(x, y, width, height),
                shared.config.lock().unwrap_or_else(|p| p.into_inner()).width,
                Arc::clone(signal),
                Arc::new(move || {
                    let latest = cache.lock().unwrap_or_else(|p| p.into_inner()).clone();
                    latest.and_then(|sample| pixel_buffer_digest(sample.buffer.as_ptr()))
                }),
            );
        }

        *self = source;
        Ok(())
    }

    fn start_sync(
        mut self,
        mut config: VideoSourceConfig,
        signal: Arc<startup::StartSignal>,
        expected_owner: Option<i64>,
        epoch: u32,
    ) -> Result<(Self, impl FnOnce() -> Result<()>)> {
        if signal.cancelled() {
            return Err(anyhow!("stream startup cancelled"));
        }
        if !crate::permissions::status::screen_recording_granted() {
            return Err(anyhow!("Screen Recording permission not granted"));
        }
        let embedded_or_ungated = ramulus_computer_core::embedded_mode()
            || ramulus_computer_core::no_permissions_gate_mode()
            || std::env::var(crate::capture_consent::ALLOW_ALERT_ENV).is_ok_and(|value| value == "1");
        if !embedded_or_ungated && !crate::capture_consent::direct_capture_consented() {
            return Err(anyhow!("Direct screen capture consent not recorded"));
        }

        let (eff_w, eff_h, eff_fps) = resolve_dynamic_smooth_dimensions(&config, self.target.refresh_hz());
        config.width = eff_w;
        config.height = eff_h;
        config.max_fps = eff_fps;
        let capture_config_fps = Self::capture_rate_for(config.max_fps);

        let content = SCShareableContent::get().map_err(|e| anyhow!("SCShareableContent::get failed: {e}"))?;
        let blackout_gen = blackout_generation();
        let blackout_cfg = global_blackout_masker().config();

        let (filter, display_frame, initial_win_bounds, window_owner) = match self.target {
            ResolvedTarget::Display { id } => {
                let (filter, df) = build_display_content_filter(&content, id, config.exclude_overlay, &blackout_cfg)?;
                (filter, Some((id, df)), None, None)
            }
            ResolvedTarget::Window { id } => {
                let win = content
                    .windows()
                    .into_iter()
                    .find(|w| w.window_id() == id)
                    .ok_or_else(|| anyhow!("ScreenCaptureKit does not list window {id}"))?;
                let wf = win.frame();
                let filter = SCContentFilter::create().with_window(&win).build();
                let wb = crate::windows::WindowBounds {
                    x: wf.origin.x,
                    y: wf.origin.y,
                    width: wf.size.width,
                    height: wf.size.height,
                };
                let owner = win.owning_application().map(|app| i64::from(app.process_id()));
                if expected_owner.is_some() && owner != expected_owner {
                    return Err(anyhow!("window owner changed during recovery"));
                }
                (filter, None, Some(wb), owner)
            }
        };

        if signal.cancelled() {
            return Err(anyhow!("stream startup cancelled"));
        }
        let (unit_tx, unit_rx) = mpsc::channel(24);
        let (observer_unit_tx, observer_unit_rx) = mpsc::channel(12);
        let (audio_tx, audio_rx) = mpsc::channel(16);
        let pipeline = Arc::new(PipelineState {
            force_idr: AtomicBool::new(true),
            ..PipelineState::default()
        });
        let encoder = VtEncoder::new(
            config.width,
            config.height,
            config.preferred_codec,
            config.max_bitrate_bps,
            config.max_fps,
            config.sharp_text && config.hevc_high_chroma,
            unit_tx.clone(),
            Arc::clone(&pipeline),
        )?;
        let secondary_slot = config.secondary_rendition.as_ref().and_then(|spec| {
            let obs_pipeline = Arc::new(PipelineState {
                force_idr: AtomicBool::new(true),
                ..PipelineState::default()
            });
            VtEncoder::new(
                spec.width,
                spec.height,
                spec.preferred_codec,
                spec.max_bitrate_bps,
                spec.max_fps,
                false,
                observer_unit_tx.clone(),
                obs_pipeline,
            )
            .ok()
            .map(|enc| SecondaryEncoderSlot {
                spec: spec.clone(),
                encoder: enc,
                pacer: CapturePacer::new(spec.max_fps),
            })
        });

        let sc_cfg = Self::build_sc_config(&config, capture_config_fps, self.target);
        let shared = Arc::new(StreamSharedState {
            capture_pacer: Mutex::new(CapturePacer::new(config.max_fps)),
            deferred_frame: Mutex::new(None),
            deferred_frame_changed: Notify::new(),
            first_sample_pts_s: Mutex::new(None),
            config: Mutex::new(config),
            encoder: Mutex::new(encoder),
            secondary_encoder: Mutex::new(secondary_slot),
            opus_encoder: Mutex::new(None),
            unit_tx,
            observer_unit_tx,
            audio_tx,
            damage_signal: display_frame.as_ref().map(|_| Arc::new(DamageSignal::new())),
            dirty_tracker: Arc::new(Mutex::new(DirtyRectTracker::default())),
            latest_frame: Arc::new(Mutex::new(None)),
            pending_config_change: AtomicBool::new(false),
            geometry_epoch: AtomicU32::new(epoch),
            audio_seq: AtomicU32::new(0),
            start_instant: Instant::now(),
            privacy: match self.target {
                ResolvedTarget::Window { id } => CapturePrivacy::window(id, window_owner),
                ResolvedTarget::Display { id } => {
                    let (_, f) = display_frame
                        .as_ref()
                        .ok_or_else(|| anyhow!("missing capture bounds"))?;
                    CapturePrivacy::display(id, (f.origin.x, f.origin.y, f.size.width, f.size.height))
                }
            },
            window_geometry: Mutex::new(WindowGeometry {
                bounds: initial_win_bounds,
                last_sample_bounds: None,
                last_fallback: None,
                fallback_in_flight: false,
            }),
            runtime: tokio::runtime::Handle::try_current()?,
            pipeline,
        });

        let err_signal = shared.damage_signal.clone();
        let interrupted = Arc::clone(&signal);
        let mut stream = SCStream::new_with_delegate(
            &filter,
            &sc_cfg,
            ErrorHandler::new(move |error| {
                interrupted.interrupt(error.stream_error_code());
                tracing::warn!(%error, "macOS live SCStream error");
                if let Some(sig) = &err_signal {
                    sig.fail();
                }
            }),
        );

        let cb_state = Arc::clone(&shared);
        let screen_signal = Arc::clone(&signal);
        stream
            .add_output_handler(
                move |sample: CMSampleBuffer, output_type: SCStreamOutputType| {
                    if !screen_signal.cancelled() && matches!(output_type, SCStreamOutputType::Screen) {
                        handle_sc_sample(&cb_state, &sample);
                    }
                },
                SCStreamOutputType::Screen,
            )
            .ok_or_else(|| anyhow!("SCStream did not accept screen output handler"))?;

        let cb_audio = Arc::clone(&shared);
        let audio_signal = Arc::clone(&signal);
        let _ = stream.add_output_handler(
            move |sample: CMSampleBuffer, output_type: SCStreamOutputType| {
                if !audio_signal.cancelled() && matches!(output_type, SCStreamOutputType::Audio) {
                    handle_sc_audio_sample(&cb_audio, &sample);
                }
            },
            SCStreamOutputType::Audio,
        );

        if signal.cancelled() || blackout_generation() != blackout_gen {
            return Err(anyhow!("stream startup invalidated"));
        }
        // Retiring another SCK stream can itself block. Do this on the worker,
        // then let only the accepted candidate register its watcher.
        if let ResolvedTarget::Display { id } = self.target {
            crate::damage_watch::stop_watcher_for_display(id);
        }
        if signal.cancelled() || blackout_gen != blackout_generation() {
            return Err(anyhow!("stream startup invalidated"));
        }
        stream
            .start_capture()
            .map_err(|err| anyhow!("SCStream::start_capture failed: {err}"))?;
        let stream = Arc::new(stream);
        let retire_stream = Arc::clone(&stream);
        let retire_shared = Arc::clone(&shared);
        let cleanup = move || {
            let stopped = retire_stream.stop_capture();
            retire_shared.encoder.lock().unwrap_or_else(|p| p.into_inner()).flush();
            if let Some(sec) = retire_shared
                .secondary_encoder
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                sec.encoder.flush();
            }
            stopped.map_err(|error| anyhow!("SCStream::stop_capture failed: {error}"))
        };
        // While SCK awaited its completion the target could have closed or
        // changed owners. Resolve on this worker, never on the executor.
        let current_owner = match self.target {
            ResolvedTarget::Window { id } => {
                crate::windows::describe_window(id).is_some_and(|window| window_owner == Some(i64::from(window.pid)))
            }
            ResolvedTarget::Display { .. } => true,
        };
        if !current_owner
            || signal.cancelled()
            || blackout_generation() != blackout_gen
            || !crate::permissions::status::screen_recording_granted()
        {
            let _ = cleanup();
            return Err(anyhow!("stream startup invalidated"));
        }
        self.stream = Some(stream);
        self.capture_config_fps = capture_config_fps;
        self.blackout_gen = blackout_gen;
        self.shared = Some(shared);
        self.unit_rx = Some(unit_rx);
        self.observer_unit_rx = Some(observer_unit_rx);
        self.audio_rx = Some(audio_rx);
        Ok((self, cleanup))
    }

    fn reconfigure_sync(&mut self, mut config: VideoSourceConfig) -> Result<()> {
        let (Some(shared), Some(stream)) = (&self.shared, &self.stream) else {
            return Err(anyhow!("missing active stream"));
        };

        let (eff_w, eff_h, eff_fps) = resolve_dynamic_smooth_dimensions(&config, self.target.refresh_hz());
        config.width = eff_w;
        config.height = eff_h;
        config.max_fps = eff_fps;
        let target_capture_fps = Self::capture_rate_for(config.max_fps);

        let prev = {
            let mut guard = shared.config.lock().unwrap_or_else(|p| p.into_inner());
            let prev = guard.clone();
            *guard = config.clone();
            prev
        };

        if prev.width != config.width {
            if let Some(sig) = &shared.damage_signal {
                crate::damage_watch::update_external_stream_width(sig, config.width);
            }
        }

        let fps_changed = prev.max_fps != config.max_fps;
        if fps_changed {
            // The encoder must respect the new ceiling even while ScreenCaptureKit
            // is still delivering frames at the previous cadence.
            let mut pacer = shared.capture_pacer.lock().unwrap_or_else(|p| p.into_inner());
            *pacer = CapturePacer::new(config.max_fps);
        }
        // Scale capture cadence both up AND down on meaningful ABR step changes
        // (e.g., stepping down to <=30 FPS saver/weaknet stops burning 120 FPS capture).
        let capture_config_fps = if target_capture_fps > self.capture_config_fps
            || (target_capture_fps <= 30 && target_capture_fps < self.capture_config_fps)
        {
            target_capture_fps
        } else {
            self.capture_config_fps
        };
        let sc_dirty = prev.width != config.width
            || prev.height != config.height
            || capture_config_fps != self.capture_config_fps
            || prev.hide_system_cursor != config.hide_system_cursor
            || prev.sharp_text != config.sharp_text
            || prev.audio_enabled != config.audio_enabled;
        if sc_dirty {
            let sc_cfg = Self::build_sc_config(&config, capture_config_fps, self.target);
            stream
                .update_configuration(&sc_cfg)
                .map_err(|e| anyhow!("SCStream::update_configuration failed: {e}"))?;
            self.capture_config_fps = capture_config_fps;
        }
        let enc_rebuild = prev.width != config.width
            || prev.height != config.height
            || prev.preferred_codec != config.preferred_codec
            || prev.sharp_text != config.sharp_text
            || prev.hevc_high_chroma != config.hevc_high_chroma;
        if enc_rebuild || sc_dirty {
            shared
                .dirty_tracker
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .reset_baseline();
        }
        if enc_rebuild || fps_changed || prev.max_bitrate_bps != config.max_bitrate_bps {
            let mut enc = shared.encoder.lock().unwrap_or_else(|p| p.into_inner());
            if enc_rebuild {
                *enc = VtEncoder::new(
                    config.width,
                    config.height,
                    config.preferred_codec,
                    config.max_bitrate_bps,
                    config.max_fps,
                    config.sharp_text && config.hevc_high_chroma,
                    shared.unit_tx.clone(),
                    Arc::clone(&shared.pipeline),
                )?;
                shared.geometry_epoch.fetch_add(1, Ordering::AcqRel);
                shared.pending_config_change.store(true, Ordering::Release);
                shared.pipeline.force_idr.store(true, Ordering::Release);
            } else {
                enc.update_rate(&prev, &config);
            }
        }
        // Reconcile single-capture secondary observer VideoToolbox encoder (T8).
        if prev.secondary_rendition != config.secondary_rendition {
            let mut sec_guard = shared.secondary_encoder.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ref spec) = config.secondary_rendition {
                let obs_pipeline = Arc::new(PipelineState {
                    force_idr: AtomicBool::new(true),
                    ..PipelineState::default()
                });
                match VtEncoder::new(
                    spec.width,
                    spec.height,
                    spec.preferred_codec,
                    spec.max_bitrate_bps,
                    spec.max_fps,
                    false,
                    shared.observer_unit_tx.clone(),
                    obs_pipeline,
                ) {
                    Ok(enc) => {
                        *sec_guard = Some(SecondaryEncoderSlot {
                            spec: spec.clone(),
                            encoder: enc,
                            pacer: CapturePacer::new(spec.max_fps),
                        });
                    }
                    Err(err) => {
                        tracing::warn!(%err, "failed to initialize secondary observer VtEncoder");
                        *sec_guard = None;
                    }
                }
            } else if let Some(old) = sec_guard.take() {
                old.encoder.flush();
            }
        }
        Ok(())
    }

    fn detach(&mut self) -> Option<startup::Owner> {
        self.keyframe_deadline = None;
        if let Some(shared) = self.shared.take() {
            if let Some(sig) = &shared.damage_signal {
                crate::damage_watch::unregister_external_stream(sig);
                sig.fail();
            }
        }
        self.stream = None;
        self.unit_rx = None;
        self.observer_unit_rx = None;
        self.audio_rx = None;
        self.owner.take()
    }
}

fn handle_sc_sample(state: &Arc<StreamSharedState>, sample: &CMSampleBuffer) {
    let received_at = Instant::now();
    let capture_ts_us = monotonic_now_us();
    let blackout_gen = blackout_generation();
    // Some macOS ScreenCaptureKit builds omit the status attachment (returning None)
    // on valid Complete video frames; only reject explicit non-Complete statuses or
    // frames carrying no CVPixelBuffer.
    if matches!(sample.frame_status(), Some(status) if status != SCFrameStatus::Complete) {
        return;
    }
    let Some(buffer) = sample.image_buffer() else {
        return;
    };
    let raw_ptr = buffer.as_ptr();
    let pb_w = unsafe { CVPixelBufferGetWidth(raw_ptr) } as u32;
    let pb_h = unsafe { CVPixelBufferGetHeight(raw_ptr) } as u32;
    if pb_w == 0 || pb_h == 0 {
        return;
    }

    // Apply privacy blackout masking in-place BEFORE digest, latest_frame retention,
    // VideoToolbox encoding, lossless detail extraction, recording, and AI vision tap
    // so zero sensitive pixels can ever escape the capture boundary.
    if !state.privacy.protect(&buffer, blackout_gen) {
        return;
    }
    state.pipeline.captured.fetch_add(1, Ordering::Relaxed);

    if let ResolvedTarget::Window { id } = state.privacy.target {
        // Window captures carry their global bounds alongside the frame. Read these
        // without making a synchronous WindowServer request for every frame.
        let bounds = sample
            .screen_rect()
            .filter(|rect| rect.size.width > 0.0 && rect.size.height > 0.0)
            .map(|rect| crate::windows::WindowBounds {
                x: rect.origin.x,
                y: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            });
        let mut geometry = state.window_geometry.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(bounds) = bounds {
            geometry.last_sample_bounds = Some(Instant::now());
            update_window_geometry(state, &mut geometry, bounds);
        } else if !geometry.fallback_in_flight
            && geometry
                .last_fallback
                .is_none_or(|last| last.elapsed() >= Duration::from_millis(100))
        {
            // CoreGraphics can block on WindowServer. Keep that work off the capture queue.
            let requested = Instant::now();
            geometry.last_fallback = Some(requested);
            geometry.fallback_in_flight = true;
            let work = Arc::downgrade(state);
            state.runtime.spawn_blocking(move || {
                let bounds = crate::windows::window_bounds_by_id(id);
                let Some(state) = work.upgrade() else { return };
                let mut geometry = state.window_geometry.lock().unwrap_or_else(|p| p.into_inner());
                geometry.fallback_in_flight = false;
                if let Some(bounds) = bounds.filter(|_| geometry.last_sample_bounds.is_none_or(|last| last < requested))
                {
                    update_window_geometry(&state, &mut geometry, bounds);
                }
            });
        }
    }

    // Harvest ScreenCaptureKit dirty rects once per captured frame (zero extra OS call):
    // feeds both zero-copy automatic ROI lossless sharpening AND armed damage watchers.
    let sc_dirty_rects: Vec<(f64, f64, f64, f64)> = sample
        .dirty_rects()
        .map(|rects| {
            rects
                .iter()
                .map(|r| (r.origin.x, r.origin.y, r.size.width, r.size.height))
                .collect()
        })
        .unwrap_or_default();
    state
        .dirty_tracker
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .record_pixel_rects(&sc_dirty_rects, pb_w, pb_h);

    if let Some(sig) = state.damage_signal.as_ref().filter(|sig| sig.has_pending_arms()) {
        if let Some(digest) = pixel_buffer_digest(raw_ptr) {
            let dirty_rects: Vec<Region> = sc_dirty_rects
                .iter()
                .map(|&(x, y, width, height)| Region { x, y, width, height })
                .collect();

            sig.frame(digest, (!dirty_rects.is_empty()).then_some(dirty_rects.as_slice()));
        }
    }

    // Always retain the newest buffer BEFORE pacing so both lossless static refresh
    // and trailing-frame VFR flush always reflect the latest visual state.
    let retained_latest = unsafe { RetainedPixelBuffer::retain_raw(raw_ptr) };
    if let Some(ref latest_pb) = retained_latest {
        let mut latest = state.latest_frame.lock().unwrap_or_else(|p| p.into_inner());
        *latest = Some(WindowSample {
            buffer: latest_pb.clone(),
            capture_ts_us,
            geometry_epoch: state.geometry_epoch.load(Ordering::Acquire),
            blackout_gen,
        });
    }

    // Derive monotonic presentation timestamp directly from ScreenCaptureKit's sample
    // timestamp (falling back to wall clock only if SCK omits a valid CMTime).
    let sample_pts_s = sample.presentation_timestamp().as_seconds();
    let pts_us = if let Some(t) = sample_pts_s {
        let mut origin = state.first_sample_pts_s.lock().unwrap_or_else(|p| p.into_inner());
        let base = *origin.get_or_insert(t);
        if t >= base {
            ((t - base) * 1_000_000.0).round() as u64
        } else {
            *origin = Some(t);
            state.start_instant.elapsed().as_micros() as u64
        }
    } else {
        state.start_instant.elapsed().as_micros() as u64
    };
    // Use the capture timestamp so scheduler bursts cannot bypass the ceiling.
    // When a sample is paced out, stash it as a deferred trailing frame rather than
    // discarding it permanently, so the final frame before VFR idle is always delivered.
    let paced_wait = sample_pts_s.and_then(|time| {
        let mut pacer = state.capture_pacer.lock().unwrap_or_else(|p| p.into_inner());
        if pacer.accepts(time) {
            None
        } else {
            let rem_s = pacer
                .next_frame
                .map(|deadline| (deadline - time).clamp(0.002, 0.1))
                .unwrap_or(0.016);
            Some(Duration::from_secs_f64(rem_s))
        }
    });
    if let Some(wait) = paced_wait {
        if let Some(pb) = retained_latest {
            let mut deferred = state.deferred_frame.lock().unwrap_or_else(|p| p.into_inner());
            // Give the next regularly paced sample a chance to replace this one.
            let ready_at = received_at + wait + TRAILING_FRAME_GRACE;
            let wake = deferred.as_ref().is_none_or(|frame| ready_at < frame.ready_at);
            *deferred = Some(DeferredPacedFrame {
                buffer: pb,
                pb_w,
                pb_h,
                pts_us,
                capture_ts_us,
                received_at,
                ready_at,
            });
            drop(deferred);
            if wake {
                state.deferred_frame_changed.notify_one();
            }
        }
        return;
    }
    // This frame is being encoded now, superseding any earlier deferred trailing frame.
    state.deferred_frame.lock().unwrap_or_else(|p| p.into_inner()).take();

    submit_buffer_to_encoder(state, raw_ptr, pb_w, pb_h, pts_us, capture_ts_us, received_at);
}

fn submit_buffer_to_encoder(
    state: &Arc<StreamSharedState>,
    raw_ptr: CVPixelBufferRef,
    pb_w: u32,
    pb_h: u32,
    pts_us: u64,
    capture_ts_us: u64,
    received_at: Instant,
) {
    let max_fps = state
        .config
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .max_fps
        .clamp(1, 120);
    let duration_us = 1_000_000u64 / u64::from(max_fps);

    let mut enc = state.encoder.lock().unwrap_or_else(|p| p.into_inner());
    // The trailing-frame worker can acquire the encoder after a newer live sample.
    if enc.last_live_sample.is_some_and(|latest| received_at <= latest) {
        return;
    }
    let force_kf = state.pipeline.force_idr.swap(false, Ordering::AcqRel);
    let mut is_config_change = state.pending_config_change.swap(false, Ordering::AcqRel);
    if enc.width != (pb_w.max(2) & !1) || enc.height != (pb_h.max(2) & !1) {
        let cfg = state.config.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Ok(new_enc) = VtEncoder::new(
            pb_w,
            pb_h,
            cfg.preferred_codec,
            cfg.max_bitrate_bps,
            cfg.max_fps,
            cfg.sharp_text && cfg.hevc_high_chroma,
            state.unit_tx.clone(),
            Arc::clone(&state.pipeline),
        ) {
            *enc = new_enc;
            state
                .dirty_tracker
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .reset_baseline();
            state.geometry_epoch.fetch_add(1, Ordering::AcqRel);
            is_config_change = true;
        }
    }
    enc.last_live_sample = Some(received_at);
    let epoch = state.geometry_epoch.load(Ordering::Acquire);
    if let Err(err) = enc.encode(
        raw_ptr,
        pts_us,
        duration_us,
        force_kf,
        PendingFrameMeta {
            width: pb_w.min(u16::MAX as u32) as u16,
            height: pb_h.min(u16::MAX as u32) as u16,
            capture_ts_us,
            geometry_epoch: epoch,
            is_config_change,
            submitted_at: Instant::now(),
        },
    ) {
        tracing::warn!(%err, pb_w, pb_h, "VideoToolbox encode failed");
    }
    drop(enc);

    // Feed the exact same single-capture CVPixelBuffer into the optional secondary observer encoder
    // (VideoToolbox hardware scales it natively with zero second OS capture).
    if let Ok(mut sec_guard) = state.secondary_encoder.try_lock() {
        if let Some(slot) = sec_guard.as_mut() {
            let pts_s = pts_us as f64 / 1_000_000.0;
            if slot.pacer.accepts(pts_s) {
                let obs_dur_us = 1_000_000u64 / u64::from(slot.spec.max_fps.clamp(1, 120));
                let _ = slot.encoder.encode(
                    raw_ptr,
                    pts_us,
                    obs_dur_us,
                    force_kf,
                    PendingFrameMeta {
                        width: slot.spec.width.min(u16::MAX as u32) as u16,
                        height: slot.spec.height.min(u16::MAX as u32) as u16,
                        capture_ts_us,
                        geometry_epoch: epoch,
                        is_config_change: false,
                        submitted_at: Instant::now(),
                    },
                );
            }
        }
    }
}

enum ScAudioInput<'a> {
    PlanarStereo { left_le: &'a [u8], right_le: &'a [u8] },
    Interleaved { data_le: &'a [u8], channels: usize },
}

fn dispatch_sc_audio_input(
    input: ScAudioInput<'_>,
    audio_opus: bool,
    capture_ts_us: u64,
    geometry_epoch: u32,
    audio_seq: &AtomicU32,
    opus_encoder: &Mutex<Option<ramulus_media_core::OpusAudioEncoder>>,
    audio_tx: &mpsc::Sender<EncodedUnit>,
) {
    if audio_opus {
        let mut guard = opus_encoder.lock().unwrap_or_else(|p| p.into_inner());
        let enc = match guard.as_mut() {
            Some(e) => e,
            None => match ramulus_media_core::OpusAudioEncoder::new(ramulus_media_core::DEFAULT_OPUS_BITRATE_BPS, true)
            {
                Ok(e) => guard.insert(e),
                Err(err) => {
                    tracing::warn!(%err, "failed to init rusty-opus encoder; dropping audio chunk");
                    return;
                }
            },
        };
        let encoded = match input {
            ScAudioInput::PlanarStereo { left_le, right_le } => {
                enc.push_planar_f32_le(left_le, right_le, capture_ts_us)
            }
            ScAudioInput::Interleaved { data_le, channels } => {
                enc.push_interleaved_f32_le(data_le, channels, capture_ts_us)
            }
        };
        if let Ok(frames) = encoded {
            for frame in frames {
                audio_seq.fetch_add(1, Ordering::Relaxed);
                // Non-blocking try_send guarantees audio stalls/drops never block video capture or input.
                let _ = audio_tx.try_send(EncodedUnit {
                    codec: EncodedCodec::AudioOpus,
                    is_keyframe: false,
                    is_config_change: false,
                    is_roi: false,
                    width: 1,
                    height: 1,
                    capture_ts_us: frame.capture_ts_us,
                    encode_us: 0,
                    geometry_epoch,
                    data: frame.data.to_vec(),
                });
            }
        }
        return;
    }

    // Legacy PCM16 LE path (for older non-Opus subscribers).
    let mut pcm16: Vec<u8> = Vec::new();
    let channels: u16;
    match input {
        ScAudioInput::PlanarStereo { left_le, right_le } => {
            channels = 2;
            let frames = (left_le.len() / 4).min(right_le.len() / 4);
            if frames == 0 {
                return;
            }
            pcm16.reserve(frames * 4);
            for (l, r) in left_le
                .as_chunks::<4>()
                .0
                .iter()
                .zip(right_le.as_chunks::<4>().0.iter())
            {
                let li = (f32::from_le_bytes(*l).clamp(-1.0, 1.0) * 32767.0) as i16;
                let ri = (f32::from_le_bytes(*r).clamp(-1.0, 1.0) * 32767.0) as i16;
                pcm16.extend_from_slice(&li.to_le_bytes());
                pcm16.extend_from_slice(&ri.to_le_bytes());
            }
        }
        ScAudioInput::Interleaved { data_le, channels: ch } => {
            channels = ch.clamp(1, 2) as u16;
            let samples = data_le.len() / 4;
            if samples == 0 {
                return;
            }
            pcm16.reserve(samples * 2);
            for c in data_le.as_chunks::<4>().0 {
                let si = (f32::from_le_bytes(*c).clamp(-1.0, 1.0) * 32767.0) as i16;
                pcm16.extend_from_slice(&si.to_le_bytes());
            }
        }
    }
    if pcm16.is_empty() {
        return;
    }
    let seq = audio_seq.fetch_add(1, Ordering::Relaxed);
    let mut payload = Vec::with_capacity(16 + pcm16.len());
    payload.extend_from_slice(&48_000u32.to_le_bytes());
    payload.extend_from_slice(&channels.to_le_bytes());
    payload.extend_from_slice(&16u16.to_le_bytes());
    payload.extend_from_slice(&seq.to_le_bytes());
    payload.extend_from_slice(&((capture_ts_us / 1000) as u32).to_le_bytes());
    payload.extend_from_slice(&pcm16);

    let _ = audio_tx.try_send(EncodedUnit {
        codec: EncodedCodec::AudioPcm16,
        is_keyframe: false,
        is_config_change: false,
        is_roi: false,
        width: 1,
        height: 1,
        capture_ts_us,
        encode_us: 0,
        geometry_epoch,
        data: payload,
    });
}

fn handle_sc_audio_sample(state: &Arc<StreamSharedState>, sample: &CMSampleBuffer) {
    let (audio_on, audio_opus) = state
        .config
        .lock()
        .map(|c| (c.audio_enabled, c.audio_opus))
        .unwrap_or((false, true));
    if !audio_on {
        return;
    }
    let Some(list) = sample.audio_buffer_list() else {
        return;
    };
    let num_bufs = list.num_buffers();
    if num_bufs == 0 {
        return;
    }
    let capture_ts_us = monotonic_now_us();
    let geometry_epoch = state.geometry_epoch.load(Ordering::Acquire);
    if num_bufs >= 2 {
        let Some(b0) = list.get(0) else { return };
        let Some(b1) = list.get(1) else { return };
        dispatch_sc_audio_input(
            ScAudioInput::PlanarStereo {
                left_le: b0.data(),
                right_le: b1.data(),
            },
            audio_opus,
            capture_ts_us,
            geometry_epoch,
            &state.audio_seq,
            &state.opus_encoder,
            &state.audio_tx,
        );
    } else {
        let Some(b0) = list.get(0) else { return };
        dispatch_sc_audio_input(
            ScAudioInput::Interleaved {
                data_le: b0.data(),
                channels: b0.number_channels.clamp(1, 2) as usize,
            },
            audio_opus,
            capture_ts_us,
            geometry_epoch,
            &state.audio_seq,
            &state.opus_encoder,
            &state.audio_tx,
        );
    }
}

fn pixel_buffer_digest(raw_ptr: CVPixelBufferRef) -> Option<u64> {
    unsafe {
        if CVPixelBufferLockBaseAddress(raw_ptr, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY) != 0 {
            return None;
        }
        let planes = CVPixelBufferGetPlaneCount(raw_ptr);
        let digest = if planes == 0 {
            let base = CVPixelBufferGetBaseAddress(raw_ptr);
            let stride = CVPixelBufferGetBytesPerRow(raw_ptr);
            let h = CVPixelBufferGetHeight(raw_ptr);
            let w = CVPixelBufferGetWidth(raw_ptr);
            (!base.is_null() && stride >= w * 4 && h > 0 && w > 0).then(|| {
                let bytes = std::slice::from_raw_parts(base, stride * h);
                frame_digest(bytes, w * 4, stride, h)
            })
        } else {
            let y_ptr = CVPixelBufferGetBaseAddressOfPlane(raw_ptr, 0);
            let y_stride = CVPixelBufferGetBytesPerRowOfPlane(raw_ptr, 0);
            let y_h = CVPixelBufferGetHeightOfPlane(raw_ptr, 0);
            let y_w = CVPixelBufferGetWidthOfPlane(raw_ptr, 0);
            (!y_ptr.is_null() && y_stride > 0 && y_h > 0 && y_w > 0).then(|| {
                let bytes = std::slice::from_raw_parts(y_ptr, y_stride * y_h);
                frame_digest(bytes, y_w, y_stride, y_h)
            })
        };
        let _ = CVPixelBufferUnlockBaseAddress(raw_ptr, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
        digest
    }
}

#[async_trait]
impl NativeVideoSource for MacVideoSource {
    async fn start(&mut self, config: VideoSourceConfig) -> Result<()> {
        self.configure(config).await
    }

    async fn reconfigure(&mut self, config: VideoSourceConfig) -> Result<()> {
        self.configure(config).await
    }

    fn recovery_due(&self) -> bool {
        self.owner.as_ref().is_some_and(|o| o.recovery_due(&self.recovery))
    }

    async fn next_unit(&mut self, timeout: Duration) -> Result<Option<EncodedUnit>> {
        // Dynamically refresh SCContentFilter when privacy blackout policy changes
        // on a running display capture so newly blocked apps vanish immediately.
        let latest_blackout_gen = blackout_generation();
        if latest_blackout_gen != self.blackout_gen {
            self.blackout_gen = latest_blackout_gen;
            if let (ResolvedTarget::Display { id }, Some(stream), Some(shared)) =
                (self.target, &self.stream, &self.shared)
            {
                let exclude_overlay = shared.config.lock().unwrap_or_else(|p| p.into_inner()).exclude_overlay;
                let cfg = global_blackout_masker().config();
                if let Ok(content) = SCShareableContent::get() {
                    if let Ok((new_filter, _)) = build_display_content_filter(&content, id, exclude_overlay, &cfg) {
                        if let Err(err) = stream.update_content_filter(&new_filter) {
                            tracing::warn!(%err, display_id = id, "SCStream::update_content_filter failed after blackout sync");
                        } else {
                            self.request_keyframe();
                        }
                    }
                }
            }
        }

        let mut budget = timeout;
        let now = Instant::now();
        if let Some(shared) = &self.shared {
            // 1. Flush any trailing frame paced out before VFR idle so the final
            //    visual update (keystroke, hover, scroll stop) is never dropped.
            let deferred_action = {
                let mut guard = shared.deferred_frame.lock().unwrap_or_else(|p| p.into_inner());
                match guard.as_ref() {
                    Some(df) if df.ready_at <= now => Ok(guard.take()),
                    Some(df) => Err(df.ready_at.saturating_duration_since(now)),
                    None => Ok(None),
                }
            };
            match deferred_action {
                Ok(Some(df)) => {
                    let shared_clone = Arc::clone(shared);
                    let _ = tokio::task::spawn_blocking(move || {
                        submit_buffer_to_encoder(
                            &shared_clone,
                            df.buffer.as_ptr(),
                            df.pb_w,
                            df.pb_h,
                            df.pts_us,
                            df.capture_ts_us,
                            df.received_at,
                        );
                    })
                    .await;
                }
                Err(remaining) => {
                    budget = budget.min(remaining);
                }
                Ok(None) => {}
            }

            // 2. Encode a cached keyframe on static screens when IDR was requested.
            if let Some(deadline) = self.keyframe_deadline {
                if !shared.pipeline.force_idr.load(Ordering::Acquire) {
                    self.keyframe_deadline = None;
                } else if let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
                    budget = budget.min(remaining);
                } else {
                    self.keyframe_deadline = None;
                    let shared_clone = Arc::clone(shared);
                    let _ = tokio::task::spawn_blocking(move || encode_cached_keyframe(&shared_clone)).await;
                }
            }
        }
        let Some(video_rx) = &mut self.unit_rx else {
            return Ok(None);
        };
        let receive = async {
            if let Some(audio_rx) = &mut self.audio_rx {
                tokio::select! {
                    biased;
                    v = video_rx.recv() => v,
                    a = audio_rx.recv() => match a {
                        Some(pkt) => Some(pkt),
                        None => video_rx.recv().await,
                    },
                }
            } else {
                video_rx.recv().await
            }
        };
        let receive = tokio::time::timeout(budget, receive);
        let Some(shared) = &self.shared else {
            return Ok(receive.await.unwrap_or(None));
        };
        tokio::select! {
            biased;
            unit = receive => Ok(unit.unwrap_or(None)),
            // Recalculate the wait budget for a trailing frame that arrived
            // after this call started. There may be no more capture callbacks.
            _ = shared.deferred_frame_changed.notified() => Ok(None),
        }
    }

    fn try_recv_observer_unit(&mut self) -> Option<EncodedUnit> {
        self.observer_unit_rx.as_mut()?.try_recv().ok()
    }

    async fn capture_lossless(&mut self, roi: Option<[f32; 4]>) -> Result<EncodedUnit> {
        let capture_ts_us = monotonic_now_us();
        let epoch = self.current_geometry_epoch();
        let latest = self.shared.as_ref().and_then(|s| {
            s.latest_frame
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .map(|sample| sample.buffer.clone())
        });
        let tracker = self.shared.as_ref().map(|s| Arc::clone(&s.dirty_tracker));
        let (dirty_snapshot, effective_roi) = match (roi, &tracker) {
            (Some(explicit), _) => (None, Some(explicit)),
            (None, Some(tr)) => {
                let (gen, auto_roi) = tr
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
                (Some((gen, auto_roi.is_none())), auto_roi)
            }
            (None, None) => (None, None),
        };
        let target = self.target;

        tokio::task::spawn_blocking(move || {
            let res = capture_original_bgra_or_latest_lossless(target, latest, effective_roi, capture_ts_us, epoch);
            if res.is_ok() {
                if let (Some((gen, full_frame)), Some(tr)) = (dirty_snapshot, tracker) {
                    tr.lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .acknowledge_captured(gen, full_frame);
                }
            }
            res
        })
        .await
        .map_err(|e| anyhow!("lossless capture task failed: {e}"))?
    }

    fn start_lossless_refresh(&self, roi: Option<[f32; 4]>) -> Option<tokio::task::JoinHandle<Result<EncodedUnit>>> {
        let state = self.shared.as_ref()?;
        let latest = state
            .latest_frame
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|sample| sample.buffer.clone());
        let tracker = Arc::clone(&state.dirty_tracker);
        let (dirty_snapshot, effective_roi) = match roi {
            Some(explicit) => (None, Some(explicit)),
            None => {
                let (gen, auto_roi) = tracker
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
                (Some((gen, auto_roi.is_none())), auto_roi)
            }
        };
        let epoch = self.current_geometry_epoch();
        let capture_ts_us = monotonic_now_us();
        let target = self.target;
        Some(state.runtime.spawn_blocking(move || {
            let res = capture_original_bgra_or_latest_lossless(target, latest, effective_roi, capture_ts_us, epoch);
            if res.is_ok() {
                if let Some((gen, full_frame)) = dirty_snapshot {
                    tracker
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .acknowledge_captured(gen, full_frame);
                }
            }
            res
        }))
    }

    fn request_keyframe(&mut self) {
        let Some(shared) = &self.shared else {
            return;
        };
        shared
            .dirty_tracker
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .reset_baseline();
        shared.pipeline.force_idr.store(true, Ordering::Release);
        // Prefer the next capture frame during motion. An idle source may not
        // deliver one, so encode the cached surface after a short wait.
        self.keyframe_deadline
            .get_or_insert_with(|| Instant::now() + CACHED_KEYFRAME_DELAY);
    }

    fn current_geometry_epoch(&self) -> u32 {
        self.shared
            .as_ref()
            .map(|s| s.geometry_epoch.load(Ordering::Acquire))
            .unwrap_or(1)
    }

    fn window_frame_reader(&self) -> Option<WindowFrameReader> {
        let ResolvedTarget::Window { id } = self.target else {
            return None;
        };
        let shared = self.shared.as_ref()?;
        let owner = shared.privacy.window_owner?;
        let weak = Arc::downgrade(shared);
        Some(Arc::new(move |request| {
            let state = weak.upgrade()?;
            let sample = state.latest_frame.lock().ok()?.clone()?;
            let current = || {
                owner == request.owner_pid
                    && sample.capture_ts_us > request.after_us
                    && sample.blackout_gen == blackout_generation()
                    && sample.geometry_epoch == request.geometry_epoch
                    && state.geometry_epoch.load(Ordering::Acquire) == request.geometry_epoch
            };
            if !current() {
                return None;
            }
            // Read the same masked surface as the viewer. The lock only
            // protects acquisition of the retained buffer, never conversion.
            let (rgb, _, _, width, height, _, _) = pixel_buffer_rgb(sample.buffer, None).ok()?;
            let desc = crate::windows::describe_window(id)?;
            let policy = global_blackout_masker().config();
            if i64::from(desc.pid) != owner
                || desc.layer != 0
                || !desc.is_on_screen
                || policy.matches_app(&desc.app_name)
                || !current()
            {
                return None;
            }
            // Reject a resized or letterboxed source. Full-window normalized
            // coordinates must map to the exact same content in both views.
            let bounds = state.window_geometry.lock().ok()?.bounds.clone()?;
            if (bounds.x - desc.bounds.x).abs() > 0.5
                || (bounds.y - desc.bounds.y).abs() > 0.5
                || (bounds.width - desc.bounds.width).abs() > 0.5
                || (bounds.height - desc.bounds.height).abs() > 0.5
                || (f64::from(width) * bounds.height - f64::from(height) * bounds.width).abs()
                    > 2.0 * bounds.width.max(bounds.height)
            {
                return None;
            }
            let rgb = image::RgbImage::from_raw(width, height, rgb)?;
            let rgba = image::DynamicImage::ImageRgb8(rgb).into_rgba8().into_raw();
            Some(WindowFrame {
                pixels: ramulus_computer_core::image_utils::RgbaFrame { width, height, rgba },
                capture_ts_us: sample.capture_ts_us,
            })
        }))
    }

    fn take_pipeline_stats(&mut self, seconds: f64) -> Option<StreamPipelineStats> {
        let counters = &self.shared.as_ref()?.pipeline;
        let (encoded, latency) = std::mem::take(&mut *counters.encoded.lock().unwrap_or_else(|p| p.into_inner()));
        Some(StreamPipelineStats {
            capture_fps: counters.captured.swap(0, Ordering::Relaxed) as f64 / seconds,
            submitted_fps: counters.submitted.swap(0, Ordering::Relaxed) as f64 / seconds,
            encoded_fps: encoded as f64 / seconds,
            encode_latency_us: latency.checked_div(encoded).unwrap_or(0),
        })
    }

    async fn stop(&mut self) -> Result<()> {
        if let Some(owner) = self.detach() {
            owner.stop().await?;
        }
        Ok(())
    }
}

/// Prefer original-resolution 4:4:4 BGRA capture for static/ROI detail refreshes (T9):
/// - If the retained `CVPixelBuffer` is already 32-bit BGRA (`planes == 0`, sharp-text mode),
///   encode it directly with zero extra OS calls.
/// - If the retained buffer is NV12 4:2:0 (where colored small text lost 75% chroma resolution,
///   or scaled down during 120 FPS Smooth motion), capture the native-resolution BGRA surface
///   first and fall back to the retained buffer only if OS screenshot fails.
fn capture_original_bgra_or_latest_lossless(
    target: ResolvedTarget,
    latest: Option<RetainedPixelBuffer>,
    roi: Option<[f32; 4]>,
    capture_ts_us: u64,
    epoch: u32,
) -> Result<EncodedUnit> {
    if let Some(ref pb) = latest {
        let planes = unsafe { CVPixelBufferGetPlaneCount(pb.as_ptr()) };
        if planes == 0 {
            return lossless_unit(pb.clone(), roi, capture_ts_us, epoch);
        }
    }

    let started = Instant::now();
    let native_png = match target {
        ResolvedTarget::Display { id } => {
            crate::capture::screenshot_display_id_bytes_excluding_overlay(id).map(|(bytes, _)| bytes)
        }
        ResolvedTarget::Window { id } => crate::capture::screenshot_window_bytes(id),
    };
    if let Ok(png_bytes) = native_png {
        if let Ok(crop) = crop_png_bytes(&png_bytes, roi) {
            let data = if roi.is_some() {
                encode_roi_payload(
                    crop.crop_x.min(u16::MAX as u32) as u16,
                    crop.crop_y.min(u16::MAX as u32) as u16,
                    crop.full_w.min(u16::MAX as u32) as u16,
                    crop.full_h.min(u16::MAX as u32) as u16,
                    &crop.png,
                )
            } else {
                crop.png
            };
            return Ok(EncodedUnit {
                codec: EncodedCodec::PngLossless,
                is_keyframe: true,
                is_config_change: false,
                is_roi: roi.is_some(),
                width: crop.crop_w.min(u16::MAX as u32) as u16,
                height: crop.crop_h.min(u16::MAX as u32) as u16,
                capture_ts_us,
                encode_us: started.elapsed().as_micros() as u64,
                geometry_epoch: epoch,
                data,
            });
        }
    }

    if let Some(pb) = latest {
        return lossless_unit(pb, roi, capture_ts_us, epoch);
    }
    Err(anyhow!("failed to capture original BGRA or retained lossless frame"))
}

fn lossless_unit(
    pb: RetainedPixelBuffer,
    roi: Option<[f32; 4]>,
    capture_ts_us: u64,
    epoch: u32,
) -> Result<EncodedUnit> {
    let started = Instant::now();
    let crop = encode_nv12_pixel_buffer_png(pb, roi)?;
    let data = if roi.is_some() {
        encode_roi_payload(
            crop.crop_x.min(u16::MAX as u32) as u16,
            crop.crop_y.min(u16::MAX as u32) as u16,
            crop.full_w.min(u16::MAX as u32) as u16,
            crop.full_h.min(u16::MAX as u32) as u16,
            &crop.png,
        )
    } else {
        crop.png
    };
    Ok(EncodedUnit {
        codec: EncodedCodec::PngLossless,
        is_keyframe: true,
        is_config_change: false,
        is_roi: roi.is_some(),
        width: crop.crop_w.min(u16::MAX as u32) as u16,
        height: crop.crop_h.min(u16::MAX as u32) as u16,
        capture_ts_us,
        encode_us: started.elapsed().as_micros() as u64,
        geometry_epoch: epoch,
        data,
    })
}

fn encode_cached_keyframe(shared: &StreamSharedState) {
    let latest = shared
        .latest_frame
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(|sample| sample.buffer.clone());
    let Some(pb) = latest else { return };
    let max_fps = shared
        .config
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .max_fps
        .clamp(1, 120);
    let duration_us = 1_000_000u64 / u64::from(max_fps);
    let enc = shared.encoder.lock().unwrap_or_else(|p| p.into_inner());
    let pb_w = unsafe { CVPixelBufferGetWidth(pb.as_ptr()) } as u32;
    let pb_h = unsafe { CVPixelBufferGetHeight(pb.as_ptr()) } as u32;
    if (pb_w, pb_h) != (enc.width, enc.height) {
        return;
    }
    if !shared.pipeline.force_idr.swap(false, Ordering::AcqRel) {
        return;
    }
    let _ = enc.encode(
        pb.as_ptr(),
        shared.start_instant.elapsed().as_micros() as u64,
        duration_us,
        true,
        PendingFrameMeta {
            width: pb_w.max(2).min(u16::MAX as u32) as u16,
            height: pb_h.max(2).min(u16::MAX as u32) as u16,
            capture_ts_us: monotonic_now_us(),
            geometry_epoch: shared.geometry_epoch.load(Ordering::Acquire),
            is_config_change: false,
            submitted_at: Instant::now(),
        },
    );
    enc.flush();
}

impl Drop for MacVideoSource {
    fn drop(&mut self) {
        drop(self.detach());
    }
}

pub struct MacVideoSourceFactory;

#[async_trait]
impl VideoSourceFactory for MacVideoSourceFactory {
    async fn open_source(&self, target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
        let source = MacVideoSource::new(target_id)?;
        Ok(Box::new(source))
    }
}

pub fn video_source_factory() -> Arc<dyn VideoSourceFactory> {
    Arc::new(MacVideoSourceFactory)
}

#[cfg(test)]
mod tests {
    use super::*;
    use screencapturekit::CVPixelBuffer;

    #[test]
    fn encoding_rate_respects_display_refresh_and_h264_frame_size() {
        let mut config = VideoSourceConfig {
            width: 2880,
            height: 1800,
            max_fps: 120,
            preferred_codec: EncodedCodec::H264AnnexB,
            ..Default::default()
        };
        assert_eq!(bounded_video_fps(&config, Some(60.0)), 60);
        assert_eq!(bounded_video_fps(&config, Some(120.0)), 60);
        config.width = 1920;
        config.height = 1080;
        assert_eq!(bounded_video_fps(&config, Some(120.0)), 120);
        config.max_fps = 15;
        assert_eq!(bounded_video_fps(&config, None), 15);
    }

    #[test]
    fn capture_pacer_caps_frames_at_the_adapted_rate() {
        for (source_hz, target_fps, expected) in [
            (60.0, 120, 60),
            (120.0, 120, 120),
            (144.0, 120, 120),
            (240.0, 120, 120),
            (120.0, 115, 115),
            (120.0, 90, 90),
            (120.0, 60, 60),
            (240.0, 90, 90),
            (60.0, 15, 15),
        ] {
            let mut pacer = CapturePacer::new(target_fps);
            let frames = (0..source_hz as u32)
                .filter(|&i| pacer.accepts(f64::from(i) / source_hz))
                .count();
            assert_eq!(frames, expected, "source is {source_hz} Hz, target is {target_fps} FPS");
            assert!(pacer.accepts(10.0));
            assert!(!pacer.accepts(10.004));
            assert!(pacer.accepts(2.0));
        }
    }

    #[test]
    fn videotoolbox_encodes_synthetic_nv12_to_annex_b_h264_and_hevc() {
        for codec in [EncodedCodec::H264AnnexB, EncodedCodec::HevcAnnexB] {
            let (tx, mut rx) = mpsc::channel(8);
            let encoder = VtEncoder::new(
                320,
                240,
                codec,
                1_500_000,
                60,
                false,
                tx,
                Arc::new(PipelineState::default()),
            )
            .unwrap();
            let pb = CVPixelBuffer::create(320, 240, 0x3432_3076).unwrap();
            {
                let mut guard = pb.lock_read_write().unwrap();
                if let Some(y) = guard.as_slice_mut() {
                    y.fill(82);
                }
            }
            encoder
                .encode(
                    pb.as_ptr(),
                    16_667,
                    16_667,
                    true,
                    PendingFrameMeta {
                        width: 320,
                        height: 240,
                        capture_ts_us: 16_667,
                        geometry_epoch: 1,
                        is_config_change: false,
                        submitted_at: Instant::now(),
                    },
                )
                .unwrap();
            encoder.flush();
            let unit = rx.try_recv().expect("VideoToolbox must emit Annex-B frame");
            assert_eq!(unit.codec, codec);
            assert!(unit.is_keyframe);
            assert!(unit.data.starts_with(&[0x00, 0x00, 0x00, 0x01]));
            assert!(unit.data.len() > 16);
        }
    }

    #[test]
    fn encoder_recovers_from_output_backpressure_at_a_keyframe() {
        let (tx, mut rx) = mpsc::channel(1);
        let pipeline = Arc::new(PipelineState::default());
        let encoder = VtEncoder::new(
            320,
            240,
            EncodedCodec::H264AnnexB,
            1_500_000,
            60,
            false,
            tx,
            Arc::clone(&pipeline),
        )
        .unwrap();
        let pixel_buffer = CVPixelBuffer::create(320, 240, 0x3432_3076).unwrap();
        let encode = |seq: u64, force: bool, is_config_change: bool| {
            let timestamp = seq * 16_667;
            encoder
                .encode(
                    pixel_buffer.as_ptr(),
                    timestamp,
                    16_667,
                    force,
                    PendingFrameMeta {
                        width: 320,
                        height: 240,
                        capture_ts_us: timestamp,
                        geometry_epoch: 1,
                        is_config_change,
                        submitted_at: Instant::now(),
                    },
                )
                .unwrap();
            encoder.flush();
        };

        encode(1, true, false);
        // Hold the first packet in the queue so the second encoded frame is lost.
        encode(2, false, true);
        assert_eq!(rx.try_recv().unwrap().capture_ts_us, 16_667);
        assert!(!pipeline.force_idr.load(Ordering::Acquire));

        encode(3, false, false);
        assert!(rx.try_recv().is_err(), "a delta depends on the lost frame");
        assert!(pipeline.force_idr.swap(false, Ordering::AcqRel));
        encode(4, false, false);
        assert!(rx.try_recv().is_err());
        assert!(!pipeline.force_idr.load(Ordering::Acquire), "requests must coalesce");

        encode(5, true, false);
        let recovered = rx.try_recv().unwrap();
        assert!(recovered.is_keyframe);
        assert!(recovered.is_config_change);
        encode(6, false, false);
        let next = rx.try_recv().unwrap();
        assert!(!next.is_keyframe);
        assert!(!next.is_config_change);
    }

    #[test]
    fn nv12_lossless_png_full_and_roi_crop() {
        for fourcc in [0x3432_3076u32, K_CV_PIXEL_FORMAT_420F] {
            let pb = CVPixelBuffer::create(64, 64, fourcc).unwrap();
            {
                let mut guard = pb.lock_read_write().unwrap();
                if let Some(slice) = guard.as_slice_mut() {
                    slice.fill(128);
                }
            }
            let retained = unsafe { RetainedPixelBuffer::retain_raw(pb.as_ptr()).unwrap() };
            let full = encode_nv12_pixel_buffer_png(retained.clone(), None).unwrap();
            assert_eq!(
                (
                    full.crop_x,
                    full.crop_y,
                    full.crop_w,
                    full.crop_h,
                    full.full_w,
                    full.full_h
                ),
                (0, 0, 64, 64, 64, 64)
            );
            assert!(full.png.starts_with(b"\x89PNG\r\n\x1a\n"));

            let roi = encode_nv12_pixel_buffer_png(retained.clone(), Some([0.25, 0.25, 0.5, 0.5])).unwrap();
            assert_eq!(
                (roi.crop_x, roi.crop_y, roi.crop_w, roi.crop_h, roi.full_w, roi.full_h),
                (16, 16, 32, 32, 64, 64)
            );
            assert!(roi.png.starts_with(b"\x89PNG\r\n\x1a\n"));

            let unit = lossless_unit(retained, Some([0.25, 0.25, 0.5, 0.5]), 99, 2).unwrap();
            assert_eq!(
                ramulus_computer_core::stream_engine::decode_roi_header(&unit.data),
                Some((16, 16, 64, 64))
            );
            assert!(unit.data[8..].starts_with(b"\x89PNG\r\n\x1a\n"));
        }
    }

    #[test]
    fn sc_audio_opus_encodes_non_blocking_with_95_pct_savings() {
        let (audio_tx, mut audio_rx) = mpsc::channel(2);
        let audio_seq = AtomicU32::new(0);
        let opus_encoder = Mutex::new(None);

        let total_samples = ramulus_media_core::OPUS_FRAME_SAMPLES * 5;
        let mut left = Vec::with_capacity(total_samples * 4);
        let mut right = Vec::with_capacity(total_samples * 4);
        for i in 0..total_samples {
            let t = i as f32 / ramulus_media_core::OPUS_SAMPLE_RATE as f32;
            let v = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.5;
            left.extend_from_slice(&v.to_le_bytes());
            right.extend_from_slice(&v.to_le_bytes());
        }

        // Capacity is only 2, yet pushing 5 frames must never block (try_send drops excess cleanly).
        dispatch_sc_audio_input(
            ScAudioInput::PlanarStereo {
                left_le: &left,
                right_le: &right,
            },
            true,
            100_000,
            1,
            &audio_seq,
            &opus_encoder,
            &audio_tx,
        );

        let mut received = Vec::new();
        while let Ok(u) = audio_rx.try_recv() {
            assert_eq!(u.codec, EncodedCodec::AudioOpus);
            received.push(u);
        }
        assert_eq!(received.len(), 2, "bounded channel drops excess without blocking");
        let avg_opus_bytes = received.iter().map(|u| u.data.len()).sum::<usize>() as f64 / received.len() as f64;
        let savings_pct = (1.0 - avg_opus_bytes / ramulus_media_core::OPUS_FRAME_PCM16_BYTES as f64) * 100.0;
        assert!(
            savings_pct >= 95.0,
            "expected >=95% Opus savings, got {savings_pct:.2}%"
        );
    }

    #[test]
    fn dynamic_smooth_120_scales_h264_retina_into_1080p_budget_while_preserving_hevc_native() {
        let h264_smooth = VideoSourceConfig {
            width: 2880,
            height: 1800,
            max_fps: 120,
            preferred_codec: EncodedCodec::H264AnnexB,
            dynamic_smooth_120: true,
            ..Default::default()
        };
        let (w, h, fps) = resolve_dynamic_smooth_dimensions(&h264_smooth, Some(120.0));
        assert_eq!(
            fps, 120,
            "Smooth H.264 on 120Hz Retina must reach 120 FPS via dynamic downscale"
        );
        assert!(u64::from(w) * u64::from(h) <= 1920 * 1080);
        assert_eq!(w % 2, 0);
        assert_eq!(h % 2, 0);
        assert_eq!((w, h), (1728, 1080));
        // Display feedback and congestion should only update the pacing.
        for max_fps in [90, 60, 50] {
            let capped = VideoSourceConfig {
                max_fps,
                ..h264_smooth.clone()
            };
            assert_eq!(resolve_dynamic_smooth_dimensions(&capped, Some(120.0)), (w, h, max_fps));
        }
        let normal = VideoSourceConfig {
            max_fps: 60,
            dynamic_smooth_120: false,
            ..h264_smooth
        };
        assert_eq!(
            resolve_dynamic_smooth_dimensions(&normal, Some(120.0)),
            (2880, 1800, 60)
        );

        let hevc_smooth = VideoSourceConfig {
            width: 2880,
            height: 1800,
            max_fps: 120,
            preferred_codec: EncodedCodec::HevcAnnexB,
            dynamic_smooth_120: true,
            ..Default::default()
        };
        assert_eq!(
            resolve_dynamic_smooth_dimensions(&hevc_smooth, Some(120.0)),
            (2880, 1800, 120)
        );
    }

    #[test]
    fn unrolled_bgra_to_rgb_preserves_exact_1px_colored_text_without_chroma_bleed() {
        // 6x2 BGRA image with alternating 1px pure red (R=255,G=0,B=0) and pure cyan (R=0,G=255,B=255)
        let w = 6usize;
        let h = 2usize;
        let mut bgra = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                if (x + y) % 2 == 0 {
                    bgra.extend_from_slice(&[0, 0, 255, 255]); // B=0, G=0, R=255
                } else {
                    bgra.extend_from_slice(&[255, 255, 0, 255]); // B=255, G=255, R=0
                }
            }
        }
        let (rgb, cx, cy, cw, ch, fw, fh) = bgra_slice_to_rgb(w, h, &bgra, w * 4, None).unwrap();
        assert_eq!((cx, cy, cw, ch, fw, fh), (0, 0, 6, 2, 6, 2));
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 3;
                if (x + y) % 2 == 0 {
                    assert_eq!(&rgb[i..i + 3], &[255, 0, 0]);
                } else {
                    assert_eq!(&rgb[i..i + 3], &[0, 255, 255]);
                }
            }
        }
    }

    #[test]
    fn neon_bgra_to_rgb_and_fdeflate_png_exact_roundtrip_and_non_aligned_width() {
        // Non-multiple-of-16 width (53x17) exercises both NEON 16-pixel blocks and scalar tail.
        let (w, h) = (53usize, 17usize);
        let mut bgra = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                bgra[i] = ((x * 7 + y * 3) & 0xff) as u8; // B
                bgra[i + 1] = ((x * 5 + y * 11) & 0xff) as u8; // G
                bgra[i + 2] = ((x * 13 + y * 2) & 0xff) as u8; // R
                bgra[i + 3] = 255; // A
            }
        }
        let (fast_rgb, _, _, cw, ch, _, _) = bgra_slice_to_rgb(w, h, &bgra, w * 4, None).unwrap();
        let mut scalar_rgb = vec![0u8; w * h * 3];
        for y in 0..h {
            bgra_row_to_rgb_scalar(
                &bgra[y * w * 4..(y + 1) * w * 4],
                &mut scalar_rgb[y * w * 3..(y + 1) * w * 3],
                w,
            );
        }
        assert_eq!(fast_rgb, scalar_rgb, "NEON BGRA->RGB must match scalar bit-for-bit");

        let png = encode_rgb8_png_fast(&fast_rgb, cw, ch).expect("fdeflate PNG encode");
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        let decoded = image::load_from_memory(&png).expect("standard PNG decode").to_rgb8();
        assert_eq!(decoded.dimensions(), (cw, ch));
        assert_eq!(
            decoded.as_raw(),
            &fast_rgb,
            "fdeflate PNG must round-trip bit-exact RGB8"
        );

        // Synthetic 1920x1080 IDE-like screen (solid background + colored code lines) benchmark
        let (bw, bh) = (1920usize, 1080usize);
        let mut hd_bgra = vec![24u8; bw * bh * 4];
        for y in (40..bh).step_by(24) {
            for x in 80..(bw - 120) {
                if (x / 7 + y) % 5 == 0 {
                    let idx = (y * bw + x) * 4;
                    hd_bgra[idx] = 173;
                    hd_bgra[idx + 1] = 212;
                    hd_bgra[idx + 2] = 125;
                    hd_bgra[idx + 3] = 255;
                }
            }
        }
        let t_neon = Instant::now();
        let (hd_rgb, _, _, hcw, hch, _, _) = bgra_slice_to_rgb(bw, bh, &hd_bgra, bw * 4, None).unwrap();
        let neon_us = t_neon.elapsed().as_micros();

        let t_scalar = Instant::now();
        let mut hd_scalar = vec![0u8; bw * bh * 3];
        for y in 0..bh {
            bgra_row_to_rgb_scalar(
                &hd_bgra[y * bw * 4..(y + 1) * bw * 4],
                &mut hd_scalar[y * bw * 3..(y + 1) * bw * 3],
                bw,
            );
        }
        let scalar_us = t_scalar.elapsed().as_micros();
        assert_eq!(hd_rgb, hd_scalar);

        let t_png = Instant::now();
        let hd_png = encode_rgb8_png_fast(&hd_rgb, hcw, hch).unwrap();
        let png_us = t_png.elapsed().as_micros();
        assert_eq!(&hd_png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        eprintln!(
            "[bench 1920x1080] BGRA->RGB: neon={}us vs scalar={}us | Lossless PNG (streaming fdeflate): {}us ({}B)",
            neon_us,
            scalar_us,
            png_us,
            hd_png.len(),
        );
    }

    #[test]
    fn dirty_rect_tracker_unions_pads_falls_back_on_large_area_and_handles_in_flight_generation() {
        let mut tr = DirtyRectTracker::default();
        // Before the first full crisp baseline is delivered, static refresh must be full-frame.
        tr.record_pixel_rects(&[(100.0, 200.0, 200.0, 40.0)], 1920, 1080);
        let (gen0, roi0) = tr.snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
        assert!(roi0.is_none(), "initial baseline refresh must cover the entire frame");
        tr.acknowledge_captured(gen0, true);
        assert!(tr.has_full_baseline);

        // Two small typing dirty rects union into a compact normalized ROI with 8px AA padding.
        tr.record_pixel_rects(&[(400.0, 500.0, 120.0, 28.0)], 1920, 1080);
        tr.record_pixel_rects(&[(510.0, 500.0, 90.0, 32.0)], 1920, 1080);
        let (gen1, roi1) = tr.snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
        let [rx, ry, rw, rh] = roi1.expect("compact dirty region must produce automatic ROI");
        assert!(rx < 400.0 / 1920.0 && ry < 500.0 / 1080.0);
        assert!(rw * rh < 0.05);

        // Simulate a new frame arriving while the ROI PNG was encoding: stale ack must NOT wipe new dirt.
        tr.record_pixel_rects(&[(800.0, 700.0, 100.0, 30.0)], 1920, 1080);
        tr.acknowledge_captured(gen1, false);
        let (gen2, roi2) = tr.snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
        let [rx2, ry2, rw2, rh2] = roi2.expect("in-flight dirty region must remain intact for next settle");
        assert!(rx2 <= rx && ry2 <= ry);
        assert!(rx2 + rw2 >= 900.0 / 1920.0 && ry2 + rh2 >= 730.0 / 1080.0);
        tr.acknowledge_captured(gen2, false);
        assert!(tr.bounds.is_none());

        // Large scroll (>45% frame area) falls back cleanly to full-frame lossless refresh.
        tr.record_pixel_rects(&[(0.0, 0.0, 1600.0, 900.0)], 1920, 1080);
        let (_, roi_large) = tr.snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
        assert!(roi_large.is_none(), "large dirty area should fall back to full-frame");

        // Viewer join / IDR reset clears baseline so next settle delivers full frame.
        tr.reset_baseline();
        assert!(!tr.has_full_baseline);
    }

    #[test]
    fn dirty_roi_lossless_crop_dramatically_shrinks_1080p_bgra_png_and_sets_is_roi() {
        let pb = CVPixelBuffer::create(1920, 1080, 0x4247_5241).unwrap();
        {
            let mut guard = pb.lock_read_write().unwrap();
            if let Some(buf) = guard.as_slice_mut() {
                // Fill with realistic colorful code-like pattern so PNG payload is non-trivial.
                for (i, px) in buf.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    px[0] = ((i * 7) % 251) as u8;
                    px[1] = ((i / 1920) % 251) as u8;
                    px[2] = ((i * 13) % 251) as u8;
                    px[3] = 255;
                }
            }
        }
        let retained = unsafe { RetainedPixelBuffer::retain_raw(pb.as_ptr()).unwrap() };

        let t_full = Instant::now();
        let full_unit = lossless_unit(retained.clone(), None, 1000, 1).unwrap();
        let full_us = t_full.elapsed().as_micros();
        assert!(!full_unit.is_roi);
        assert_eq!((full_unit.width, full_unit.height), (1920, 1080));

        // Simulate typing a single line (320x48 region) captured via DirtyRectTracker.
        let mut tr = DirtyRectTracker {
            has_full_baseline: true,
            ..DirtyRectTracker::default()
        };
        tr.record_pixel_rects(&[(400.0, 520.0, 320.0, 48.0)], 1920, 1080);
        let (_, roi) = tr.snapshot_for_static_refresh(DirtyRectTracker::DEFAULT_MAX_ROI_AREA_RATIO);
        let roi = roi.expect("typing dirty rect must resolve to compact ROI");

        let t_roi = Instant::now();
        let roi_unit = lossless_unit(retained, Some(roi), 2000, 1).unwrap();
        let roi_us = t_roi.elapsed().as_micros();
        assert!(roi_unit.is_roi);
        let (rx, ry, fw, fh) = ramulus_computer_core::stream_engine::decode_roi_header(&roi_unit.data)
            .expect("ROI payload must carry valid 8-byte header");
        assert_eq!((fw, fh), (1920, 1080));
        assert!(rx <= 400 && ry <= 520);
        assert!(roi_unit.width >= 320 && roi_unit.width < 400);
        assert!(roi_unit.height >= 48 && roi_unit.height < 100);
        assert!(
            roi_unit.data.len() * 10 < full_unit.data.len(),
            "dirty ROI PNG ({}B) should be >10x smaller than full 1080p PNG ({}B)",
            roi_unit.data.len(),
            full_unit.data.len()
        );
        eprintln!(
            "[bench dirty-ROI 1920x1080] full: {}us ({}B) vs dirty-ROI {}x{}: {}us ({}B, {:.1}x smaller)",
            full_us,
            full_unit.data.len(),
            roi_unit.width,
            roi_unit.height,
            roi_us,
            roi_unit.data.len(),
            full_unit.data.len() as f64 / roi_unit.data.len().max(1) as f64,
        );
    }

    #[test]
    fn videotoolbox_probes_and_encodes_hevc_444_on_bgra_or_falls_back_cleanly() {
        let probed = probe_hevc_high_chroma_profile();
        let (tx, mut rx) = mpsc::channel(8);
        let encoder = VtEncoder::new(
            320,
            240,
            EncodedCodec::HevcAnnexB,
            2_500_000,
            60,
            true,
            tx,
            Arc::new(PipelineState::default()),
        )
        .expect("VtEncoder high-chroma HEVC must succeed or cleanly fall back to Main");
        assert_eq!(encoder.codec, EncodedCodec::HevcAnnexB);
        let pb = CVPixelBuffer::create(320, 240, 0x4247_5241).unwrap();
        {
            let mut guard = pb.lock_read_write().unwrap();
            if let Some(buf) = guard.as_slice_mut() {
                for (i, px) in buf.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    px[0] = (i % 255) as u8;
                    px[1] = 200;
                    px[2] = 90;
                    px[3] = 255;
                }
            }
        }
        encoder
            .encode(
                pb.as_ptr(),
                16_667,
                16_667,
                true,
                PendingFrameMeta {
                    width: 320,
                    height: 240,
                    capture_ts_us: 16_667,
                    geometry_epoch: 1,
                    is_config_change: false,
                    submitted_at: Instant::now(),
                },
            )
            .unwrap();
        encoder.flush();
        let unit = rx
            .try_recv()
            .expect("VideoToolbox high-chroma HEVC must emit Annex-B frame");
        assert_eq!(unit.codec, EncodedCodec::HevcAnnexB);
        assert!(unit.is_keyframe);
        assert!(unit.data.starts_with(&[0x00, 0x00, 0x00, 0x01]));
        eprintln!(
            "[bench HEVC high-chroma] probed={:?}, active={:?}, frame={}B, encode={}us",
            probed,
            encoder.hevc_profile,
            unit.data.len(),
            unit.encode_us,
        );
    }

    #[test]
    fn blackout_masks_bgra_and_nv12_cvpixelbuffers_in_place() {
        use ramulus_computer_core::blackout::{BLACKOUT_BORDER_RGBA, BLACKOUT_CHROMA_UV, BLACKOUT_FILL_Y};

        // 1. BGRA CVPixelBuffer: secret region overwritten, outside pixels preserved.
        let bgra_pb = CVPixelBuffer::create(64, 64, 0x4247_5241).expect("create BGRA CVPixelBuffer");
        {
            let mut guard = bgra_pb.lock_read_write().unwrap();
            let buf = guard.as_slice_mut().unwrap();
            for px in buf.as_chunks_mut::<4>().0 {
                px.copy_from_slice(&[11, 22, 233, 255]); // distinct BGRA sentinel
            }
        }
        let regions = [BlackoutRegion::new(10, 12, 20, 16, Some("secret".into()))];
        let written = unsafe { mask_pixel_buffer_in_place(bgra_pb.as_ptr(), 64, 64, &regions) };
        assert_eq!(written, 20 * 16);
        {
            let guard = bgra_pb.lock_read_only().unwrap();
            let stride = guard.bytes_per_row();
            let buf = guard.as_slice();
            // Outside pixel (2, 2) untouched
            let out_off = 2 * stride + 2 * 4;
            assert_eq!(&buf[out_off..out_off + 4], &[11, 22, 233, 255]);
            // Border pixel (10, 12) overwritten with BGRA-encoded BLACKOUT_BORDER_RGBA
            let in_off = 12 * stride + 10 * 4;
            assert_eq!(
                &buf[in_off..in_off + 4],
                &[
                    BLACKOUT_BORDER_RGBA[2],
                    BLACKOUT_BORDER_RGBA[1],
                    BLACKOUT_BORDER_RGBA[0],
                    BLACKOUT_BORDER_RGBA[3]
                ]
            );
        }

        // 2. NV12 CVPixelBuffer (420f): luma and overlapping 2x2 UV chroma destroyed.
        let nv12_pb = CVPixelBuffer::create(64, 64, K_CV_PIXEL_FORMAT_420F).expect("create NV12 CVPixelBuffer");
        unsafe {
            assert_eq!(CVPixelBufferLockBaseAddress(nv12_pb.as_ptr(), 0), 0);
            let y_ptr = CVPixelBufferGetBaseAddressOfPlane(nv12_pb.as_ptr(), 0);
            let y_stride = CVPixelBufferGetBytesPerRowOfPlane(nv12_pb.as_ptr(), 0);
            let y_h = CVPixelBufferGetHeightOfPlane(nv12_pb.as_ptr(), 0);
            std::slice::from_raw_parts_mut(y_ptr, y_stride * y_h).fill(210);
            let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(nv12_pb.as_ptr(), 1);
            let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(nv12_pb.as_ptr(), 1);
            let uv_h = CVPixelBufferGetHeightOfPlane(nv12_pb.as_ptr(), 1);
            std::slice::from_raw_parts_mut(uv_ptr, uv_stride * uv_h).fill(42);
            let _ = CVPixelBufferUnlockBaseAddress(nv12_pb.as_ptr(), 0);
        }
        let nv12_regions = [BlackoutRegion::new(11, 13, 18, 18, Some("vault".into()))];
        let written_y = unsafe { mask_pixel_buffer_in_place(nv12_pb.as_ptr(), 64, 64, &nv12_regions) };
        assert_eq!(written_y, 18 * 18);
        unsafe {
            assert_eq!(
                CVPixelBufferLockBaseAddress(nv12_pb.as_ptr(), K_CV_PIXEL_BUFFER_LOCK_READ_ONLY),
                0
            );
            let y_ptr = CVPixelBufferGetBaseAddressOfPlane(nv12_pb.as_ptr(), 0);
            let y_stride = CVPixelBufferGetBytesPerRowOfPlane(nv12_pb.as_ptr(), 0);
            let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(nv12_pb.as_ptr(), 1);
            let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(nv12_pb.as_ptr(), 1);
            // Outside luma untouched
            assert_eq!(*y_ptr.add(2 * y_stride + 2), 210);
            // Interior luma masked (non-hatch pixel at 15, 17 -> 15+17=32 % 16 == 0 is hatch; try 16, 18 -> 34 % 16 == 2 -> fill)
            assert_eq!(*y_ptr.add(18 * y_stride + 16), BLACKOUT_FILL_Y);
            // Overlapping odd-edge chroma (cx=5, cy=6) neutralized to (128, 128)
            let uv_off = 6 * uv_stride + 5 * 2;
            assert_eq!(*uv_ptr.add(uv_off), BLACKOUT_CHROMA_UV[0]);
            assert_eq!(*uv_ptr.add(uv_off + 1), BLACKOUT_CHROMA_UV[1]);
            let _ = CVPixelBufferUnlockBaseAddress(nv12_pb.as_ptr(), K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
        }
    }
}

#[cfg(test)]
mod recording_crop_tests {
    use super::*;

    #[test]
    fn masks_are_projected_from_full_display_pixels_onto_the_recorded_region() {
        let crop = DisplayCrop {
            full_pixels: (2560, 1440),
            source_pixels: (800., 250., 1200., 640.),
        };
        let mask = BlackoutRegion::new(750, 270, 150, 40, None);
        assert_eq!(
            crop.project(mask, 1200, 640),
            Some(BlackoutRegion::new(0, 20, 100, 40, None))
        );
        let outside = BlackoutRegion::new(0, 0, 150, 90, None);
        assert!(crop.project(outside, 1200, 640).is_none());
    }
}
