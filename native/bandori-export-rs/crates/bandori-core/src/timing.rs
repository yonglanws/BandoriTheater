//! 60 Hz story-clock timing — exact port of `src/common/timing.ts`.
//!
//! The story clock always ticks at [`STORY_FPS`] (`60 Hz`) and mirrors Unity's
//! `WaitForSeconds` float32 accumulation (`0.75 s -> 46 frames`,
//! `2.0 s -> 121`, `30.0 s -> 1801`, `0.2 s -> 12`, `0.5 s -> 30`). Encode FPS
//! (24 / 25 / 30 / 60) is decoupled from the story clock through
//! [`story_frame_for_video_frame`] so non-divisor framerates never speed up the
//! timeline.

/// Fixed internal story clock rate (Hz).
pub const STORY_FPS: u32 = 60;

/// Safety valve for pathological inputs (4 hours of story time).
const MAX_FRAMES_FOR_SECONDS: u32 = STORY_FPS * 60 * 60 * 4;

/// Unity-faithful float32 `WaitForSeconds` conversion.
///
/// Accumulates `elapsed += 1/60` in `f32` until `elapsed >= seconds`, exactly
/// like `Math.fround(elapsed + Math.fround(1 / 60))` on the TypeScript side.
/// Non-finite or non-positive inputs return `0`.
pub fn frames_for_seconds(seconds: f64) -> u32 {
    let target = seconds as f32;
    if !target.is_finite() || target <= 0.0 {
        return 0;
    }

    // `Math.fround(1 / 60)` — the exact float32 step Unity accumulates.
    let step: f32 = 1.0_f32 / 60.0_f32;
    let mut elapsed: f32 = 0.0;
    let mut frames: u32 = 0;
    while elapsed < target && frames < MAX_FRAMES_FOR_SECONDS {
        elapsed += step;
        frames += 1;
    }
    frames
}

/// Convenience alias used by the story director: seconds -> 60 Hz story steps.
pub fn story_steps_for_seconds(seconds: f64) -> u32 {
    frames_for_seconds(seconds)
}

/// Milliseconds -> story steps (Unity `ms_to_frame_count` parity).
pub fn ms_to_frame_count(ms: f64) -> u32 {
    if !ms.is_finite() || ms <= 0.0 {
        return 0;
    }
    frames_for_seconds(ms / 1000.0)
}

/// Story frame index at the start of output video frame `video_frame` (0-based).
///
/// `whole * 60 + floor((rest * 60) / fps)` with `whole = floor(k / fps)` and
/// `rest = k % fps` — avoids the naive `ceil(60 / fps)` 20-25 % speedup bug.
pub fn story_frame_for_video_frame(video_frame: u32, fps: u32) -> u32 {
    let rate = fps.max(1);
    let whole = video_frame / rate;
    let rest = video_frame - whole * rate;
    whole * STORY_FPS + (rest * STORY_FPS) / rate
}

/// Number of 60 Hz story steps that output video frame `video_frame` advances.
///
/// At 25 fps this yields `2, 2, 3, 2, 3, ...`; at 24 fps `2, 3, 2, 3, ...`.
pub fn story_steps_for_video_frame(video_frame: u32, fps: u32) -> u32 {
    story_frame_for_video_frame(video_frame + 1, fps)
        - story_frame_for_video_frame(video_frame, fps)
}

/// Story steps -> virtual-clock milliseconds (`round(count * 1000 / 60)`).
pub fn story_millis(story_steps: u32) -> u64 {
    (u64::from(story_steps) * 1000 + (STORY_FPS as u64) / 2) / STORY_FPS as u64
}

/// Total output video frames for a story duration (always at least 1).
pub fn total_video_frames(duration_sec: f64, fps: u32) -> u32 {
    let rate = fps.max(1);
    if !duration_sec.is_finite() || duration_sec <= 0.0 {
        return 1;
    }
    (duration_sec * f64::from(rate)).round().max(1.0) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unity_float32_wait_for_seconds_parity() {
        assert_eq!(frames_for_seconds(0.75), 46);
        assert_eq!(frames_for_seconds(2.0), 121);
        assert_eq!(frames_for_seconds(30.0), 1801);
        assert_eq!(frames_for_seconds(0.2), 12);
        assert_eq!(frames_for_seconds(0.5), 30);
    }

    #[test]
    fn non_positive_and_non_finite_inputs_return_zero() {
        assert_eq!(frames_for_seconds(0.0), 0);
        assert_eq!(frames_for_seconds(-3.0), 0);
        assert_eq!(frames_for_seconds(f64::NAN), 0);
        assert_eq!(frames_for_seconds(f64::INFINITY), 0);
        assert_eq!(ms_to_frame_count(0.0), 0);
        assert_eq!(ms_to_frame_count(-1.0), 0);
    }

    #[test]
    fn milliseconds_use_the_same_accumulator() {
        assert_eq!(ms_to_frame_count(500.0), 30);
        assert_eq!(ms_to_frame_count(750.0), 46);
    }

    #[test]
    fn story_frame_for_video_frame_matches_the_floor_accumulator() {
        // 30 fps: exactly 2 story steps per video frame.
        assert_eq!(story_frame_for_video_frame(0, 30), 0);
        assert_eq!(story_frame_for_video_frame(1, 30), 2);
        assert_eq!(story_frame_for_video_frame(30, 30), 60);
        // 60 fps: 1:1.
        assert_eq!(story_frame_for_video_frame(17, 60), 17);
        // 25 fps must not drift: frame 25 is exactly 1 second of story time.
        assert_eq!(story_frame_for_video_frame(25, 25), 60);
        assert_eq!(story_frame_for_video_frame(50, 25), 120);
        // 24 fps: frame 24 is exactly 1 second.
        assert_eq!(story_frame_for_video_frame(24, 24), 60);
    }

    #[test]
    fn steps_per_video_frame_are_balanced_at_non_divisors() {
        let steps_25: Vec<u32> = (0..5).map(|f| story_steps_for_video_frame(f, 25)).collect();
        assert_eq!(steps_25, vec![2, 2, 3, 2, 3]);

        let steps_24: Vec<u32> = (0..4).map(|f| story_steps_for_video_frame(f, 24)).collect();
        assert_eq!(steps_24, vec![2, 3, 2, 3]);

        // Every non-divisor frame rate sums back to exactly 60 steps per second.
        for fps in [24u32, 25, 30, 60] {
            let total: u32 = (0..fps).map(|f| story_steps_for_video_frame(f, fps)).sum();
            assert_eq!(total, STORY_FPS, "fps={fps}");
        }
    }

    #[test]
    fn story_millis_rounds_half_up() {
        assert_eq!(story_millis(30), 500);
        assert_eq!(story_millis(1), 17);
        assert_eq!(story_millis(60), 1000);
    }

    #[test]
    fn total_video_frames_never_returns_zero() {
        assert_eq!(total_video_frames(0.0, 30), 1);
        assert_eq!(total_video_frames(-1.0, 30), 1);
        assert_eq!(total_video_frames(10.0, 30), 300);
        assert_eq!(total_video_frames(1.5, 24), 36);
    }
}
