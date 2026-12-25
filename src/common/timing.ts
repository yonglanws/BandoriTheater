/**
 * Deterministic story-timeline timing helpers — Phase 0 locked contract.
 *
 * The story clock always ticks at 60 Hz (`STORY_FPS`) and mirrors Unity's
 * `WaitForSeconds` float32 accumulation (`0.75 s -> 46 frames`, `2.0 s -> 121`,
 * `30.0 s -> 1801`, `0.2 s -> 12`, `0.5 s -> 30`). Encode FPS (24 / 25 / 30 / 60)
 * is decoupled from the story clock via floor-accumulator stepping so that
 * non-divisor framerates never speed up the timeline.
 */

/** Fixed internal story clock rate (Hz). */
export const STORY_FPS = 60;

/** Milliseconds per story step (`1000 / 60`). */
export const STORY_FRAME_MS = 1000 / STORY_FPS;

/** `Math.fround(1 / 60)` — the exact float32 step Unity accumulates. */
const STORY_STEP_F32 = Math.fround(1 / STORY_FPS);

/** Safety valve for pathological inputs (4 hours of story time). */
const MAX_FRAMES_FOR_SECONDS = STORY_FPS * 60 * 60 * 4;

/**
 * Unity-faithful float32 `WaitForSeconds` conversion: accumulate
 * `fround(elapsed + fround(1/60))` until `elapsed >= fround(seconds)`.
 *
 * Non-finite or non-positive inputs return `0`.
 */
export function framesForSeconds(seconds: number): number {
  const target = Math.fround(seconds);
  if (!Number.isFinite(target) || target <= 0) return 0;

  let elapsed = 0;
  let frames = 0;
  while (elapsed < target && frames < MAX_FRAMES_FOR_SECONDS) {
    elapsed = Math.fround(elapsed + STORY_STEP_F32);
    frames += 1;
  }
  return frames;
}

/** Convenience alias used by the story director: seconds → 60 Hz story steps. */
export function storyStepsForSeconds(seconds: number): number {
  return framesForSeconds(seconds);
}

/** Milliseconds → story steps (Unity `ms_to_frame_count` parity). */
export function msToFrameCount(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return framesForSeconds(ms / 1000);
}

/**
 * Story frame index at the start of output video frame `videoFrame` (0-based).
 *
 * `whole * 60 + floor((rest * 60) / fps)` with `whole = floor(k / fps)` and
 * `rest = k % fps`, which avoids the naive `ceil(60 / fps)` 20–25 % speedup bug.
 */
export function storyFrameForVideoFrame(videoFrame: number, fps: number): number {
  const frame = Math.max(0, Math.floor(videoFrame));
  const rate = Math.max(1, Math.floor(fps));
  const whole = Math.floor(frame / rate);
  const rest = frame - whole * rate;
  return whole * STORY_FPS + Math.floor((rest * STORY_FPS) / rate);
}

/**
 * Number of 60 Hz story steps that output video frame `videoFrame` must advance.
 *
 * At 25 fps this yields `2, 2, 3, 2, 3, ...`; at 24 fps `2, 3, 2, 3, ...`.
 */
export function storyStepsForVideoFrame(videoFrame: number, fps: number): number {
  return storyFrameForVideoFrame(videoFrame + 1, fps) - storyFrameForVideoFrame(videoFrame, fps);
}

/**
 * Story steps → virtual-clock milliseconds.
 *
 * `Math.round((count * 1000) / 60)` so that 30 steps are exactly `500 ms`
 * (never `499 ms`).
 */
export function storyMillis(storySteps: number): number {
  return Math.round((storySteps * 1000) / STORY_FPS);
}

/** Total output video frames for a story duration (always at least 1). */
export function totalVideoFrames(durationSec: number, fps: number): number {
  const rate = Math.max(1, Math.floor(fps));
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 1;
  return Math.max(1, Math.round(durationSec * rate));
}
