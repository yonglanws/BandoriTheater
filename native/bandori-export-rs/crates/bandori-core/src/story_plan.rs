//! StoryPlan static-span analysis and dedup.
//!
//! A rendered frame is *static* when nothing on screen can change between it
//! and the previous frame. Static frames are classified as
//! [`StaticSpanKind::BlackoutCovered`] (hard static: the screen is black, the
//! frame is byte-identical to its predecessor), [`StaticSpanKind::Wait`]
//! (inside a `wait` beat) or [`StaticSpanKind::IdleHold`] (the post-typing hold
//! after a line finished). The renderer may replace any static span with a
//! repeat of the previous frame, and [`dedup_static_spans`] coalesces the
//! overlapping/duplicated spans a naive bake produces.

use serde::{Deserialize, Serialize};

use crate::error::Result;

/// Classification of a static frame run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StaticSpanKind {
    BlackoutCovered,
    Wait,
    IdleHold,
}

impl StaticSpanKind {
    /// Canonical camelCase name (matches the TypeScript union).
    pub const fn as_str(self) -> &'static str {
        match self {
            StaticSpanKind::BlackoutCovered => "BlackoutCovered",
            StaticSpanKind::Wait => "Wait",
            StaticSpanKind::IdleHold => "IdleHold",
        }
    }
}

/// Half-open `[start_frame, end_frame)` frame range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRange {
    #[serde(alias = "start_frame")]
    pub start_frame: u32,
    #[serde(alias = "end_frame")]
    pub end_frame: u32,
}

/// One beat of a baked StoryPlan timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryPlanBeat {
    #[serde(default)]
    pub id: String,
    /// `say` | `layout` | `wait` | `effect` | `sound` | `titleCard` | `telop`
    /// | `choice` | `emotionIcon` | `camera`.
    #[serde(default)]
    pub kind: String,
    #[serde(alias = "start_frame")]
    pub start_frame: u32,
    #[serde(alias = "end_frame")]
    pub end_frame: u32,
    #[serde(default)]
    pub blocking: bool,
    #[serde(default, alias = "lip_sync_mode")]
    pub lip_sync_mode: u32,
    #[serde(default, alias = "voice_end_frame")]
    pub voice_end_frame: Option<u32>,
    #[serde(default, alias = "window_open_frame")]
    pub window_open_frame: Option<u32>,
}

/// Minimal baked StoryPlan timeline (the Rust side of `bakeStoryPlan`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryPlan {
    #[serde(default)]
    pub fps: u32,
    #[serde(default, alias = "total_frames")]
    pub total_frames: u32,
    #[serde(default)]
    pub beats: Vec<StoryPlanBeat>,
    #[serde(default)]
    pub blackouts: Vec<FrameRange>,
}

/// A run of static frames the renderer can replay from the previous frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticSpan {
    pub kind: StaticSpanKind,
    #[serde(alias = "start_frame")]
    pub start_frame: u32,
    #[serde(alias = "end_frame")]
    pub end_frame: u32,
    /// `true` only for [`StaticSpanKind::BlackoutCovered`] — the frame is
    /// guaranteed byte-identical to its predecessor.
    #[serde(alias = "hard_static")]
    pub hard_static: bool,
}

impl StaticSpan {
    /// Number of frames covered by the span.
    pub fn frame_count(&self) -> u32 {
        self.end_frame.saturating_sub(self.start_frame)
    }
}

/// Aggregated result of [`analyze_static_spans`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticSpanReport {
    #[serde(alias = "total_frames")]
    pub total_frames: u32,
    #[serde(alias = "static_frames")]
    pub static_frames: u32,
    #[serde(alias = "hard_static_frames")]
    pub hard_static_frames: u32,
    /// Frames that can be replaced by a repeat of the previous frame
    /// (`static_frames` minus the first frame of every span).
    #[serde(alias = "repeatable_frames")]
    pub repeatable_frames: u32,
    pub spans: Vec<StaticSpan>,
}

impl StoryPlan {
    /// Effective frame count: `total_frames`, or the furthest beat end.
    pub fn effective_total_frames(&self) -> u32 {
        if self.total_frames > 0 {
            return self.total_frames;
        }
        self.beats
            .iter()
            .map(|b| b.end_frame)
            .chain(self.blackouts.iter().map(|b| b.end_frame))
            .max()
            .unwrap_or(0)
    }

    /// Normalise for baking: default `fps = 60`, fill `total_frames` from the
    /// furthest beat when missing, and sort beats by `(startFrame, endFrame)`.
    pub fn normalize(&mut self) {
        if self.fps == 0 {
            self.fps = 60;
        }
        self.total_frames = self.effective_total_frames();
        self.beats.sort_by_key(|beat| (beat.start_frame, beat.end_frame));
    }
}

/// Dynamic (non-static) frame range of a beat, or `None` when the beat never
/// changes a pixel (pure `wait` / `sound` cues).
fn beat_active_range(beat: &StoryPlanBeat) -> Option<(u32, u32)> {
    let start = beat.start_frame;
    let end = beat.end_frame.max(start);
    match beat.kind.as_str() {
        // A wait cue only burns time; nothing on screen moves.
        "wait" | "sound" => None,
        // Talk marks `[start, max(typing_end, voice_end, window_open))` active;
        // the post-typing hold is left to classify as IdleHold.
        "say" => {
            let active_end = end
                .max(beat.voice_end_frame.unwrap_or(0))
                .max(beat.window_open_frame.unwrap_or(0))
                .max(start.saturating_add(1));
            Some((start, active_end))
        }
        // Action cues only mark their single trigger frame.
        "camera" => Some((start, start.saturating_add(1))),
        // Layout moves, effects, telops, title cards, choices and emotion
        // icons animate for their whole duration.
        _ => Some((start, end.max(start.saturating_add(1)))),
    }
}

/// Classify every frame of `plan` into static spans.
///
/// Frames not covered by any dynamic beat are static; they become
/// `BlackoutCovered` (hard static) inside a blackout range, `Wait` inside a
/// `wait` beat, and `IdleHold` otherwise. Adjacent frames of the same class are
/// merged into a single span.
pub fn analyze_static_spans(plan: &StoryPlan) -> StaticSpanReport {
    let total = plan.effective_total_frames();
    if total == 0 {
        return StaticSpanReport {
            total_frames: 0,
            static_frames: 0,
            hard_static_frames: 0,
            repeatable_frames: 0,
            spans: Vec::new(),
        };
    }

    let len = total as usize;
    let mut active = vec![false; len];
    let mut in_wait = vec![false; len];
    let mut in_blackout = vec![false; len];

    let clamp_range = |start: u32, end: u32| -> (usize, usize) {
        let s = (start as usize).min(len);
        let e = (end as usize).min(len);
        (s, e.max(s))
    };

    for beat in &plan.beats {
        if let Some((start, end)) = beat_active_range(beat) {
            let (s, e) = clamp_range(start, end);
            for flag in &mut active[s..e] {
                *flag = true;
            }
        }
        if beat.kind == "wait" {
            let (s, e) = clamp_range(beat.start_frame, beat.end_frame);
            for flag in &mut in_wait[s..e] {
                *flag = true;
            }
        }
    }
    for blackout in &plan.blackouts {
        let (s, e) = clamp_range(blackout.start_frame, blackout.end_frame);
        for flag in &mut in_blackout[s..e] {
            *flag = true;
        }
    }

    let mut spans: Vec<StaticSpan> = Vec::new();
    let mut static_frames = 0u32;
    let mut hard_static_frames = 0u32;

    let mut frame = 0usize;
    while frame < len {
        if active[frame] {
            frame += 1;
            continue;
        }
        let kind = if in_blackout[frame] {
            StaticSpanKind::BlackoutCovered
        } else if in_wait[frame] {
            StaticSpanKind::Wait
        } else {
            StaticSpanKind::IdleHold
        };
        let hard_static = kind == StaticSpanKind::BlackoutCovered;
        let start = frame;
        frame += 1;
        while frame < len
            && !active[frame]
            && in_blackout[frame] == in_blackout[start]
            && in_wait[frame] == in_wait[start]
        {
            frame += 1;
        }
        let count = (frame - start) as u32;
        static_frames += count;
        if hard_static {
            hard_static_frames += count;
        }
        spans.push(StaticSpan {
            kind,
            start_frame: start as u32,
            end_frame: frame as u32,
            hard_static,
        });
    }

    let repeatable_frames = spans.iter().map(|s| s.frame_count().saturating_sub(1)).sum();

    StaticSpanReport {
        total_frames: total,
        static_frames,
        hard_static_frames,
        repeatable_frames,
        spans,
    }
}

/// Coalesce overlapping, adjacent and duplicated static spans.
///
/// Spans are sorted by `(start_frame, end_frame)`, empty spans are dropped and
/// runs that touch (or overlap) with the same kind and `hard_static` flag are
/// merged into one — a baked plan that emits `IdleHold` runs twice for the same
/// frames collapses to a single span.
pub fn dedup_static_spans(spans: &[StaticSpan]) -> Vec<StaticSpan> {
    let mut sorted: Vec<StaticSpan> = spans
        .iter()
        .copied()
        .filter(|span| span.end_frame > span.start_frame)
        .collect();
    sorted.sort_by_key(|span| (span.start_frame, span.end_frame, span.kind.as_str()));

    let mut merged: Vec<StaticSpan> = Vec::with_capacity(sorted.len());
    for span in sorted {
        match merged.last_mut() {
            Some(last)
                if last.kind == span.kind
                    && last.hard_static == span.hard_static
                    && span.start_frame <= last.end_frame =>
            {
                last.end_frame = last.end_frame.max(span.end_frame);
            }
            _ => merged.push(span),
        }
    }
    merged
}

/// Apply [`dedup_static_spans`] to a report and recompute its totals.
pub fn dedup_report(report: &StaticSpanReport) -> StaticSpanReport {
    let spans = dedup_static_spans(&report.spans);
    let static_frames = spans.iter().map(|s| s.frame_count()).sum();
    let hard_static_frames = spans
        .iter()
        .filter(|s| s.hard_static)
        .map(|s| s.frame_count())
        .sum();
    let repeatable_frames = spans.iter().map(|s| s.frame_count().saturating_sub(1)).sum();
    StaticSpanReport {
        total_frames: report.total_frames,
        static_frames,
        hard_static_frames,
        repeatable_frames,
        spans,
    }
}

/// Parse a StoryPlan JSON document and return the static-span report JSON.
pub fn analyze_static_spans_json(plan_json: &str) -> Result<String> {
    let plan: StoryPlan = serde_json::from_str(plan_json)?;
    let report = dedup_report(&analyze_static_spans(&plan));
    Ok(serde_json::to_string(&report)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn beat(kind: &str, start: u32, end: u32) -> StoryPlanBeat {
        StoryPlanBeat {
            id: format!("{kind}-{start}"),
            kind: kind.to_string(),
            start_frame: start,
            end_frame: end,
            blocking: false,
            lip_sync_mode: 1,
            voice_end_frame: None,
            window_open_frame: None,
        }
    }

    fn plan(total: u32, beats: Vec<StoryPlanBeat>, blackouts: Vec<FrameRange>) -> StoryPlan {
        StoryPlan {
            fps: 60,
            total_frames: total,
            beats,
            blackouts,
        }
    }

    #[test]
    fn story_plan_normalize_fills_fps_total_frames_and_sorts_beats() {
        let mut p: StoryPlan = serde_json::from_str(
            r#"{"beats":[{"kind":"say","startFrame":30,"endFrame":60},{"kind":"wait","startFrame":0,"endFrame":30}]}"#,
        )
        .unwrap();
        p.normalize();
        assert_eq!(p.fps, 60);
        assert_eq!(p.total_frames, 60);
        assert_eq!(p.beats[0].kind, "wait");
        assert_eq!(p.beats[1].kind, "say");
    }

    #[test]
    fn static_spans_json_reports_wait_spans_and_handles_empty_plan() {
        let p: StoryPlan = serde_json::from_str(
            r#"{"fps":30,"totalFrames":90,"beats":[{"kind":"wait","startFrame":0,"endFrame":60}]}"#,
        )
        .unwrap();
        let report = serde_json::to_string(&dedup_report(&analyze_static_spans(&p))).unwrap();
        assert!(report.contains("\"kind\":\"wait\""), "{report}");
        assert!(report.contains("\"totalFrames\":90"), "{report}");
        let empty = serde_json::to_string(&dedup_report(&analyze_static_spans(&StoryPlan::default())))
            .unwrap();
        assert!(empty.contains("\"totalFrames\":0"), "{empty}");
    }

    #[test]
    fn kind_names_match_the_typescript_union() {
        assert_eq!(StaticSpanKind::BlackoutCovered.as_str(), "BlackoutCovered");
        assert_eq!(StaticSpanKind::Wait.as_str(), "Wait");
        assert_eq!(StaticSpanKind::IdleHold.as_str(), "IdleHold");
    }

    #[test]
    fn fully_active_plan_has_no_static_spans() {
        let p = plan(120, vec![beat("say", 0, 120)], vec![]);
        let report = analyze_static_spans(&p);
        assert_eq!(report.static_frames, 0);
        assert!(report.spans.is_empty());
    }

    #[test]
    fn wait_beat_and_trailing_hold_are_classified() {
        // 0..60 talk, 60..120 wait, 120..180 nothing at all.
        let p = plan(180, vec![beat("say", 0, 60), beat("wait", 60, 120)], vec![]);
        let report = analyze_static_spans(&p);
        assert_eq!(report.static_frames, 120);
        assert_eq!(report.spans.len(), 2);
        assert_eq!(report.spans[0].kind, StaticSpanKind::Wait);
        assert_eq!((report.spans[0].start_frame, report.spans[0].end_frame), (60, 120));
        assert_eq!(report.spans[1].kind, StaticSpanKind::IdleHold);
        assert_eq!((report.spans[1].start_frame, report.spans[1].end_frame), (120, 180));
        assert!(!report.spans[0].hard_static);
        assert_eq!(report.repeatable_frames, 118);
    }

    #[test]
    fn blackout_frames_are_hard_static() {
        let p = plan(
            200,
            vec![beat("say", 0, 100)],
            vec![FrameRange {
                start_frame: 100,
                end_frame: 200,
            }],
        );
        let report = analyze_static_spans(&p);
        assert_eq!(report.hard_static_frames, 100);
        assert_eq!(report.spans.len(), 1);
        assert_eq!(report.spans[0].kind, StaticSpanKind::BlackoutCovered);
        assert!(report.spans[0].hard_static);
    }

    #[test]
    fn say_beat_stays_active_until_voice_and_window_end() {
        let mut talk = beat("say", 0, 30);
        talk.voice_end_frame = Some(90);
        talk.window_open_frame = Some(10);
        let p = plan(150, vec![talk], vec![]);
        let report = analyze_static_spans(&p);
        // 0..90 active, 90..150 idle.
        assert_eq!(report.spans.len(), 1);
        assert_eq!((report.spans[0].start_frame, report.spans[0].end_frame), (90, 150));
        assert_eq!(report.spans[0].kind, StaticSpanKind::IdleHold);
    }

    #[test]
    fn camera_beats_only_occupy_their_trigger_frame() {
        let p = plan(60, vec![beat("camera", 10, 40)], vec![]);
        let report = analyze_static_spans(&p);
        // 0..10 idle, 10 active, 11..60 idle.
        assert_eq!(report.static_frames, 59);
        assert_eq!(report.spans.len(), 2);
        assert_eq!((report.spans[0].start_frame, report.spans[0].end_frame), (0, 10));
        assert_eq!((report.spans[1].start_frame, report.spans[1].end_frame), (11, 60));
    }

    #[test]
    fn beats_clip_to_total_frames() {
        let p = plan(30, vec![beat("say", 0, 999)], vec![]);
        let report = analyze_static_spans(&p);
        assert_eq!(report.total_frames, 30);
        assert_eq!(report.static_frames, 0);
    }

    #[test]
    fn total_frames_defaults_to_the_furthest_beat_end() {
        let p = StoryPlan {
            fps: 60,
            total_frames: 0,
            beats: vec![beat("say", 0, 45), beat("wait", 45, 90)],
            blackouts: vec![],
        };
        assert_eq!(p.effective_total_frames(), 90);
        let report = analyze_static_spans(&p);
        assert_eq!(report.total_frames, 90);
        assert_eq!(report.static_frames, 45);
    }

    #[test]
    fn dedup_merges_adjacent_and_overlapping_duplicates() {
        let spans = vec![
            StaticSpan {
                kind: StaticSpanKind::IdleHold,
                start_frame: 10,
                end_frame: 20,
                hard_static: false,
            },
            StaticSpan {
                kind: StaticSpanKind::IdleHold,
                start_frame: 20,
                end_frame: 30,
                hard_static: false,
            },
            StaticSpan {
                kind: StaticSpanKind::IdleHold,
                start_frame: 25,
                end_frame: 40,
                hard_static: false,
            },
            StaticSpan {
                kind: StaticSpanKind::Wait,
                start_frame: 40,
                end_frame: 50,
                hard_static: false,
            },
            StaticSpan {
                kind: StaticSpanKind::Wait,
                start_frame: 60,
                end_frame: 60,
                hard_static: false,
            },
        ];
        let merged = dedup_static_spans(&spans);
        assert_eq!(merged.len(), 2);
        assert_eq!((merged[0].start_frame, merged[0].end_frame), (10, 40));
        assert_eq!((merged[1].start_frame, merged[1].end_frame), (40, 50));
        assert_eq!(merged[1].kind, StaticSpanKind::Wait);
    }

    #[test]
    fn dedup_does_not_merge_across_kinds() {
        let spans = vec![
            StaticSpan {
                kind: StaticSpanKind::Wait,
                start_frame: 0,
                end_frame: 30,
                hard_static: false,
            },
            StaticSpan {
                kind: StaticSpanKind::BlackoutCovered,
                start_frame: 30,
                end_frame: 60,
                hard_static: true,
            },
        ];
        assert_eq!(dedup_static_spans(&spans).len(), 2);
    }

    #[test]
    fn dedup_report_recomputes_totals() {
        let report = StaticSpanReport {
            total_frames: 100,
            static_frames: 999,
            hard_static_frames: 999,
            repeatable_frames: 999,
            spans: vec![
                StaticSpan {
                    kind: StaticSpanKind::BlackoutCovered,
                    start_frame: 0,
                    end_frame: 20,
                    hard_static: true,
                },
                StaticSpan {
                    kind: StaticSpanKind::BlackoutCovered,
                    start_frame: 20,
                    end_frame: 30,
                    hard_static: true,
                },
            ],
        };
        let deduped = dedup_report(&report);
        assert_eq!(deduped.spans.len(), 1);
        assert_eq!(deduped.static_frames, 30);
        assert_eq!(deduped.hard_static_frames, 30);
        assert_eq!(deduped.repeatable_frames, 29);
    }

    #[test]
    fn json_round_trip_and_empty_plan() {
        let json = r#"{
            "fps": 60,
            "totalFrames": 90,
            "beats": [
                {"id":"a","kind":"say","startFrame":0,"endFrame":30},
                {"id":"b","kind":"wait","startFrame":30,"endFrame":60}
            ],
            "blackouts": [{"startFrame":60,"endFrame":90}]
        }"#;
        let report_json = analyze_static_spans_json(json).unwrap();
        let report: StaticSpanReport = serde_json::from_str(&report_json).unwrap();
        assert_eq!(report.total_frames, 90);
        assert_eq!(report.spans.len(), 2);
        assert_eq!(report.spans[0].kind, StaticSpanKind::Wait);
        assert_eq!(report.spans[1].kind, StaticSpanKind::BlackoutCovered);
        assert!(report_json.contains("\"hardStatic\":true"));

        let empty = analyze_static_spans_json("{}").unwrap();
        let report: StaticSpanReport = serde_json::from_str(&empty).unwrap();
        assert_eq!(report.total_frames, 0);
        assert!(report.spans.is_empty());
    }
}
