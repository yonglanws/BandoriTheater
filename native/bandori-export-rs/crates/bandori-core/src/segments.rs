//! Segment planner (GOP-aligned, `MIN_SEGMENT_FRAMES = 900`) and the
//! `ffconcat` manifest writer shared by the CLI and the host coordinator.

use serde::{Deserialize, Serialize};

use crate::error::{BandoriError, Result};

/// Smallest slice the planner will ever produce.
///
/// `900` frames is comfortably above a 240-frame GOP, so every parallel worker
/// gets a self-contained run of keyframes.
pub const MIN_SEGMENT_FRAMES: u32 = 900;

/// Keyframe interval used to align segment boundaries.
pub const GOP_FRAMES: u32 = 240;

/// Header line of an FFmpeg concat-demuxer manifest.
pub const FFCONCAT_HEADER: &str = "ffconcat version 1.0";

/// Inclusive start / exclusive end frame range rendered as one video.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRange {
    #[serde(alias = "start_frame")]
    pub start_frame: u32,
    #[serde(alias = "end_frame")]
    pub end_frame: u32,
    #[serde(alias = "fps")]
    pub fps: u32,
}

impl SegmentRange {
    /// Number of frames covered by the range (`0` when the range is empty).
    pub fn frame_count(&self) -> u32 {
        self.end_frame.saturating_sub(self.start_frame)
    }
}

/// One planned slice of a [`SegmentRange`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSlice {
    pub index: u32,
    #[serde(alias = "start_frame")]
    pub start_frame: u32,
    #[serde(alias = "end_frame")]
    pub end_frame: u32,
    #[serde(alias = "frame_count")]
    pub frame_count: u32,
}

/// Result of [`plan_segments`] — mirrors `SegmentPlan` in `src/common/rustTypes.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentPlan {
    /// Effective number of parallel jobs (`segments.len()`).
    pub jobs: u32,
    #[serde(alias = "total_frames")]
    pub total_frames: u32,
    pub segments: Vec<SegmentSlice>,
}

/// Permissive JSON input for `plan-segments` (`endFrame` or `totalFrames`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SegmentRangeInput {
    #[serde(default, alias = "start_frame", alias = "start")]
    start_frame: Option<u32>,
    #[serde(default, alias = "end_frame", alias = "end")]
    end_frame: Option<u32>,
    #[serde(default, alias = "total_frames", alias = "total", alias = "frames")]
    total_frames: Option<u32>,
    #[serde(default, alias = "fps")]
    fps: Option<u32>,
}

impl SegmentRangeInput {
    fn into_range(self) -> Result<SegmentRange> {
        let start_frame = self.start_frame.unwrap_or(0);
        let end_frame = match (self.end_frame, self.total_frames) {
            (Some(end), _) => end,
            (None, Some(total)) => start_frame.saturating_add(total),
            (None, None) => {
                return Err(BandoriError::invalid_input(
                    "segment range requires `endFrame` or `totalFrames`",
                ));
            }
        };
        if end_frame < start_frame {
            return Err(BandoriError::invalid_input(format!(
                "segment range endFrame ({end_frame}) is before startFrame ({start_frame})"
            )));
        }
        let fps = self.fps.unwrap_or(30);
        if fps == 0 {
            return Err(BandoriError::invalid_input("segment range fps must be >= 1"));
        }
        Ok(SegmentRange {
            start_frame,
            end_frame,
            fps,
        })
    }
}

/// Parse the JSON accepted by `plan-segments` / `planSegments`.
pub fn parse_segment_range(json: &str) -> Result<SegmentRange> {
    let input: SegmentRangeInput = serde_json::from_str(json)?;
    input.into_range()
}

/// Round `value` to the nearest multiple of [`GOP_FRAMES`].
fn snap_to_gop(value: u32) -> u32 {
    let half = GOP_FRAMES / 2;
    ((value.saturating_add(half)) / GOP_FRAMES) * GOP_FRAMES
}

/// Split `range` into at most `jobs` contiguous, GOP-aligned slices.
///
/// Guarantees:
/// - the slices cover `[start_frame, end_frame)` exactly, in order;
/// - `jobs` is clamped into `[1, max(1, total_frames / MIN_SEGMENT_FRAMES)]`
///   and the returned `plan.jobs == plan.segments.len()`;
/// - internal boundaries snap to a multiple of [`GOP_FRAMES`] (relative to
///   `start_frame`) unless that would push a slice below
///   [`MIN_SEGMENT_FRAMES`].
///
/// An empty range yields `jobs = 0` and no segments.
pub fn plan_segments(range: &SegmentRange, jobs: u32) -> SegmentPlan {
    let total = range.frame_count();
    if total == 0 {
        return SegmentPlan {
            jobs: 0,
            total_frames: 0,
            segments: Vec::new(),
        };
    }

    let max_jobs = (total / MIN_SEGMENT_FRAMES).max(1);
    let effective_jobs = jobs.max(1).min(max_jobs);

    if effective_jobs <= 1 {
        return SegmentPlan {
            jobs: 1,
            total_frames: total,
            segments: vec![SegmentSlice {
                index: 0,
                start_frame: range.start_frame,
                end_frame: range.end_frame,
                frame_count: total,
            }],
        };
    }

    let start = range.start_frame;
    let end = range.end_frame;
    let k = effective_jobs;

    // Uniform slice length rounded to the nearest GOP boundary. Internal
    // boundary `i` sits `i` such slices after `start_frame`, so it stays a
    // multiple of [`GOP_FRAMES`] relative to the range start unless the
    // minimum-segment guard clamps it.
    let slice_len = snap_to_gop(total / k);

    let mut segments: Vec<SegmentSlice> = Vec::with_capacity(k as usize);
    let mut prev = start;

    for i in 1..k {
        let ideal = start.saturating_add(i.saturating_mul(slice_len));

        // Keep every remaining slice at or above MIN_SEGMENT_FRAMES.
        let min_boundary = prev.saturating_add(MIN_SEGMENT_FRAMES);
        let max_boundary = end.saturating_sub((k - i) * MIN_SEGMENT_FRAMES);

        let mut boundary = if min_boundary <= max_boundary {
            ideal.clamp(min_boundary, max_boundary)
        } else {
            // The guard cannot be satisfied: fall back to an even split.
            start.saturating_add((u64::from(i) * u64::from(total) / u64::from(k)) as u32)
        };

        // Never produce an empty slice.
        let hard_max = end.saturating_sub(k - i);
        if boundary <= prev {
            boundary = prev.saturating_add(1);
        }
        if boundary > hard_max {
            boundary = hard_max;
        }

        segments.push(SegmentSlice {
            index: segments.len() as u32,
            start_frame: prev,
            end_frame: boundary,
            frame_count: boundary - prev,
        });
        prev = boundary;
    }

    segments.push(SegmentSlice {
        index: segments.len() as u32,
        start_frame: prev,
        end_frame: end,
        frame_count: end - prev,
    });

    SegmentPlan {
        jobs: segments.len() as u32,
        total_frames: total,
        segments,
    }
}

/// Parse a `SegmentRange` JSON document and return the plan as one-line JSON.
pub fn plan_segments_json(range_json: &str, jobs: u32) -> Result<String> {
    let range = parse_segment_range(range_json)?;
    let plan = plan_segments(&range, jobs);
    Ok(serde_json::to_string(&plan)?)
}

// ---------------------------------------------------------------------------
// ffconcat
// ---------------------------------------------------------------------------

/// One entry of an `ffconcat` manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConcatEntry {
    pub path: String,
    #[serde(default)]
    pub frames: u32,
}

/// Normalise Windows separators to POSIX slashes.
pub fn normalize_posix_path(path: &str) -> String {
    path.replace('\\', "/")
}

/// Escape `path` for an `ffconcat` `file` directive.
///
/// Backslashes become `/` and the value is single-quoted with `'` escaped as
/// `'\''` (close quote, escaped quote, reopen quote) — the only form FFmpeg's
/// concat demuxer accepts.
pub fn escape_ffconcat_path(path: &str) -> Result<String> {
    let normalized = normalize_posix_path(path);
    if normalized.is_empty() {
        return Err(BandoriError::invalid_input("ffconcat path must not be empty"));
    }
    if normalized.contains('\n') || normalized.contains('\r') || normalized.contains('\0') {
        return Err(BandoriError::invalid_input(
            "ffconcat path must not contain control characters",
        ));
    }
    Ok(format!("'{}'", normalized.replace('\'', "'\\''")))
}

/// Build an `ffconcat version 1.0` manifest with cumulative rounded
/// microsecond durations (drift stays below 0.5 µs for any frame count).
pub fn build_concat_list(fps: u32, entries: &[ConcatEntry]) -> Result<String> {
    if fps == 0 {
        return Err(BandoriError::invalid_input("concat fps must be >= 1"));
    }

    let mut out = String::new();
    out.push_str(FFCONCAT_HEADER);
    out.push('\n');

    let mut cumulative_frames: u64 = 0;
    let fps_u64 = u64::from(fps);
    for entry in entries {
        if entry.frames == 0 {
            continue;
        }
        cumulative_frames += u64::from(entry.frames);
        let micros = (cumulative_frames * 1_000_000 + fps_u64 / 2) / fps_u64;
        out.push_str("file ");
        out.push_str(&escape_ffconcat_path(&entry.path)?);
        out.push('\n');
        out.push_str(&format!(
            "duration {}.{:06}\n",
            micros / 1_000_000,
            micros % 1_000_000
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(start: u32, end: u32) -> SegmentRange {
        SegmentRange {
            start_frame: start,
            end_frame: end,
            fps: 30,
        }
    }

    fn assert_covers(plan: &SegmentPlan, range: &SegmentRange) {
        assert_eq!(plan.jobs as usize, plan.segments.len());
        assert_eq!(plan.total_frames, range.frame_count());
        let mut cursor = range.start_frame;
        for (i, seg) in plan.segments.iter().enumerate() {
            assert_eq!(seg.index, i as u32);
            assert_eq!(seg.start_frame, cursor, "segment {i} must be contiguous");
            assert_eq!(seg.frame_count, seg.end_frame - seg.start_frame);
            assert!(seg.frame_count > 0, "segment {i} must not be empty");
            cursor = seg.end_frame;
        }
        assert_eq!(cursor, range.end_frame);
    }

    #[test]
    fn plan_segments_json_validates_input_and_reports_expected_counts() {
        let json = plan_segments_json(r#"{"startFrame":0,"endFrame":3600,"fps":30}"#, 2).unwrap();
        assert!(json.contains("\"jobs\":2"), "{json}");
        assert!(json.contains("\"totalFrames\":3600"), "{json}");
        assert!(plan_segments_json("not json", 1).is_err());
        assert!(plan_segments_json(r#"{"startFrame":10,"endFrame":5}"#, 1).is_err());
    }

    #[test]
    fn min_segment_frames_constant_is_900() {
        assert_eq!(MIN_SEGMENT_FRAMES, 900);
        assert_eq!(GOP_FRAMES, 240);
    }

    #[test]
    fn single_segment_when_jobs_is_one_or_zero() {
        let r = range(0, 5000);
        for jobs in [0u32, 1] {
            let plan = plan_segments(&r, jobs);
            assert_eq!(plan.jobs, 1);
            assert_eq!(plan.segments.len(), 1);
            assert_eq!(plan.segments[0].frame_count, 5000);
        }
    }

    #[test]
    fn jobs_are_clamped_to_the_frame_budget() {
        // 900 frames only supports a single >= 900-frame slice.
        let plan = plan_segments(&range(0, 900), 4);
        assert_eq!(plan.jobs, 1);
        assert_eq!(plan.segments[0].frame_count, 900);

        // 1800 frames supports exactly 2.
        let plan = plan_segments(&range(0, 1800), 8);
        assert_eq!(plan.jobs, 2);
        assert_covers(&plan, &range(0, 1800));

        // 2700 frames supports exactly 3.
        let plan = plan_segments(&range(0, 2700), 8);
        assert_eq!(plan.jobs, 3);
        assert_covers(&plan, &range(0, 2700));
    }

    #[test]
    fn empty_range_yields_no_segments() {
        let plan = plan_segments(&range(500, 500), 4);
        assert_eq!(plan.jobs, 0);
        assert_eq!(plan.total_frames, 0);
        assert!(plan.segments.is_empty());

        let plan = plan_segments(&range(500, 100), 4);
        assert_eq!(plan.jobs, 0);
    }

    #[test]
    fn boundaries_are_gop_aligned_when_the_guard_allows_it() {
        // 7200 frames / 4 jobs = 1800 ideal -> snapped to 1920 (8 GOPs).
        let r = range(0, 7200);
        let plan = plan_segments(&r, 4);
        assert_eq!(plan.jobs, 4);
        assert_covers(&plan, &r);
        let starts: Vec<u32> = plan.segments.iter().map(|s| s.start_frame).collect();
        assert_eq!(starts, vec![0, 1920, 3840, 5760]);
        for seg in &plan.segments[..3] {
            assert_eq!(seg.start_frame % GOP_FRAMES, 0, "GOP aligned start");
        }
        assert_eq!(plan.segments[3].frame_count, 1440);
    }

    #[test]
    fn gop_alignment_yields_to_the_min_segment_guard() {
        // 1800 frames / 2 jobs = 900 ideal; snapping to 960 would leave a
        // 840-frame tail (< MIN_SEGMENT_FRAMES), so the planner keeps 900.
        let r = range(0, 1800);
        let plan = plan_segments(&r, 2);
        assert_eq!(plan.jobs, 2);
        assert_eq!(plan.segments[0].end_frame, 900);
        assert_eq!(plan.segments[1].frame_count, 900);
        assert_covers(&plan, &r);
    }

    #[test]
    fn non_zero_start_offsets_are_preserved() {
        let r = range(120, 120 + 3600);
        let plan = plan_segments(&r, 2);
        assert_covers(&plan, &r);
        assert_eq!(plan.segments[0].start_frame, 120);
        assert_eq!(plan.segments[1].start_frame - 120, 1920);
    }

    #[test]
    fn every_slice_respects_the_minimum_frame_guard() {
        for total in [900u32, 1800, 2700, 3600, 7200, 10_000, 12_345] {
            for jobs in [1u32, 2, 3, 4, 8, 16] {
                let r = range(0, total);
                let plan = plan_segments(&r, jobs);
                assert_covers(&plan, &r);
                let min_allowed = MIN_SEGMENT_FRAMES.min(total);
                for seg in &plan.segments {
                    assert!(
                        seg.frame_count >= min_allowed,
                        "total={total} jobs={jobs} seg={seg:?} below {min_allowed}"
                    );
                }
            }
        }
    }

    #[test]
    fn plan_segments_json_accepts_camel_and_snake_case() {
        let plan = plan_segments_json(r#"{"startFrame":0,"endFrame":7200,"fps":30}"#, 4).unwrap();
        let parsed: SegmentPlan = serde_json::from_str(&plan).unwrap();
        assert_eq!(parsed.jobs, 4);
        assert_eq!(parsed.total_frames, 7200);
        assert_eq!(parsed.segments[0].start_frame, 0);
        assert_eq!(parsed.segments[3].end_frame, 7200);

        let snake =
            plan_segments_json(r#"{"start_frame":0,"total_frames":3600,"fps":30}"#, 2).unwrap();
        let parsed: SegmentPlan = serde_json::from_str(&snake).unwrap();
        assert_eq!(parsed.jobs, 2);
        assert_eq!(parsed.total_frames, 3600);
    }

    #[test]
    fn plan_segments_json_rejects_bad_ranges() {
        assert!(plan_segments_json(r#"{"startFrame":10,"endFrame":5}"#, 2).is_err());
        assert!(plan_segments_json(r#"{"fps":30}"#, 2).is_err());
        assert!(plan_segments_json(r#"{"endFrame":100,"fps":0}"#, 2).is_err());
        assert!(plan_segments_json("not json", 2).is_err());
    }

    #[test]
    fn plan_json_is_single_line_camel_case() {
        let json = plan_segments_json(r#"{"startFrame":0,"endFrame":1800,"fps":30}"#, 2).unwrap();
        assert!(!json.contains('\n'));
        assert!(json.contains("\"totalFrames\":1800"));
        assert!(json.contains("\"startFrame\":0"));
        assert!(json.contains("\"frameCount\":"));
    }

    #[test]
    fn ffconcat_escaping_normalises_backslashes_and_quotes() {
        assert_eq!(
            escape_ffconcat_path(r"C:\Users\x\seg 1.mp4").unwrap(),
            "'C:/Users/x/seg 1.mp4'"
        );
        assert_eq!(escape_ffconcat_path("a'b.mp4").unwrap(), "'a'\\''b.mp4'");
        assert_eq!(escape_ffconcat_path("/tmp/a.mp4").unwrap(), "'/tmp/a.mp4'");
        assert!(escape_ffconcat_path("").is_err());
        assert!(escape_ffconcat_path("a\nb.mp4").is_err());
        assert!(escape_ffconcat_path("a\0b.mp4").is_err());
    }

    #[test]
    fn concat_list_uses_cumulative_microsecond_durations() {
        let entries = vec![
            ConcatEntry {
                path: "/tmp/seg0.mp4".to_string(),
                frames: 30,
            },
            ConcatEntry {
                path: "/tmp/seg1.mp4".to_string(),
                frames: 30,
            },
            ConcatEntry {
                path: "/tmp/seg2.mp4".to_string(),
                frames: 60,
            },
        ];
        let list = build_concat_list(30, &entries).unwrap();
        let lines: Vec<&str> = list.lines().collect();
        assert_eq!(lines[0], "ffconcat version 1.0");
        assert_eq!(lines[1], "file '/tmp/seg0.mp4'");
        assert_eq!(lines[2], "duration 1.000000");
        assert_eq!(lines[3], "file '/tmp/seg1.mp4'");
        assert_eq!(lines[4], "duration 2.000000");
        assert_eq!(lines[5], "file '/tmp/seg2.mp4'");
        assert_eq!(lines[6], "duration 4.000000");
    }

    #[test]
    fn concat_list_rounds_fractional_durations_to_microseconds() {
        let entries = vec![ConcatEntry {
            path: "a.mp4".to_string(),
            frames: 1,
        }];
        let list = build_concat_list(30, &entries).unwrap();
        assert!(list.contains("duration 0.033333"), "{list}");
    }

    #[test]
    fn concat_list_skips_zero_frame_entries_and_rejects_zero_fps() {
        let entries = vec![
            ConcatEntry {
                path: "a.mp4".to_string(),
                frames: 0,
            },
            ConcatEntry {
                path: "b.mp4".to_string(),
                frames: 15,
            },
        ];
        let list = build_concat_list(30, &entries).unwrap();
        assert!(!list.contains("a.mp4"));
        assert!(list.contains("duration 0.500000"));
        assert!(build_concat_list(0, &entries).is_err());
    }
}
