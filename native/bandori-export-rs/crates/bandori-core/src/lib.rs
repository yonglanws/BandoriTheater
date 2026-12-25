//! `bandori-core` — shared types, error types, the FFmpeg 7.0.2-safe BT.709
//! colour filter builder, the GOP-aligned segment planner and StoryPlan
//! static-span analysis.
//!
//! Everything in this crate is dependency-light (`serde` + `serde_json`) so it
//! compiles in a couple of seconds and can be shared by `bandori-media`,
//! `bandori-pipe`, `bandori-audio`, `bandori-bridge`, `bandori-cli` and
//! `bandori-napi`.

pub mod color;
pub mod error;
pub mod segments;
pub mod story_plan;
pub mod timing;

pub use color::{
    BT709_COLOR_TAG_ARGS, BT709_SETPARAMS, H264_VUI_BSF, HEVC_VUI_BSF, VideoCodec,
    VideoFilterSpec, build_video_filter_chain, codec_tag_for, color_tag_args, input_color_tag_args,
    scale_filter, setparams_precedes_scale, validate_filter_chain, vui_bsf_for_codec,
};
pub use error::{BandoriError, ErrorCode, Result};
pub use segments::{
    ConcatEntry, FFCONCAT_HEADER, GOP_FRAMES, MIN_SEGMENT_FRAMES, SegmentPlan, SegmentRange,
    SegmentSlice, build_concat_list, escape_ffconcat_path, normalize_posix_path,
    parse_segment_range, plan_segments, plan_segments_json,
};
pub use story_plan::{
    FrameRange, StaticSpan, StaticSpanKind, StaticSpanReport, StoryPlan, StoryPlanBeat,
    analyze_static_spans, analyze_static_spans_json, dedup_report, dedup_static_spans,
};
pub use timing::{
    STORY_FPS, frames_for_seconds, ms_to_frame_count, story_frame_for_video_frame,
    story_millis, story_steps_for_seconds, story_steps_for_video_frame, total_video_frames,
};

/// Crate name reported by `version`.
pub const CRATE_NAME: &str = "bandori-core";

/// Semantic version of the `bandori-export-rs` workspace.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Shared defaults — mirrors `RUST_EXPORT_DEFAULTS` in `src/common/rustTypes.ts`.
pub mod defaults {
    /// Default CRF / QP for every encoder backend.
    pub const CRF: u32 = 30;
    /// Copy-hash dedup is on by default.
    pub const DEDUP: bool = true;
    /// Bounded frame channel depth (`QUEUED_FRAMES`).
    pub const QUEUED_FRAMES: usize = 8;
    /// Recycle slots (`QUEUED_FRAMES + 2`).
    pub const RECYCLE_SLOTS: usize = 10;
    /// Audio sample rate for the mixed WAV.
    pub const SAMPLE_RATE: u32 = 48_000;
    /// Audio channels for the mixed WAV.
    pub const CHANNELS: u16 = 2;
    /// Minimum frames per parallel segment.
    pub const MIN_SEGMENT_FRAMES: u32 = super::segments::MIN_SEGMENT_FRAMES;
    /// Parallel segments only kick in at or above this frame count.
    pub const MIN_PARALLEL_SEGMENT_FRAMES: u32 = 1800;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_typescript_contract() {
        assert_eq!(defaults::CRF, 30);
        assert!(defaults::DEDUP);
        assert_eq!(defaults::QUEUED_FRAMES, 8);
        assert_eq!(defaults::RECYCLE_SLOTS, 10);
        assert_eq!(defaults::SAMPLE_RATE, 48_000);
        assert_eq!(defaults::CHANNELS, 2);
        assert_eq!(defaults::MIN_SEGMENT_FRAMES, 900);
        assert_eq!(defaults::MIN_PARALLEL_SEGMENT_FRAMES, 1800);
    }

    #[test]
    fn version_is_not_empty() {
        assert!(!VERSION.is_empty());
        assert_eq!(CRATE_NAME, "bandori-core");
    }
}
