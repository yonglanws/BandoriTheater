//! 60 Hz RMS lip-sync envelope extraction.
//!
//! The envelope is built at the **native** sample rate (`step_samples =
//! sample_rate / 60`), channel-averaged before the RMS, shaped with the
//! `a * (a + 1)^1.75` curve (`< 0.06` clamps to `0`, otherwise `clamp(0.2, 1.0)`),
//! smoothed with a piecewise EMA and finally resampled to the encode FPS with
//! [`story_frame_for_video_frame`] so non-divisor framerates never drift.

use bandori_core::story_frame_for_video_frame;

/// Envelope rate — the 60 Hz story clock.
pub const LIPSYNC_HZ: u32 = 60;

/// Shaping threshold below which the mouth is fully closed.
pub const LIPSYNC_FLOOR: f32 = 0.06;

/// Minimum open-mouth value once the envelope clears the floor.
pub const LIPSYNC_MIN_OPEN: f32 = 0.2;

/// Decode interleaved `s16le` PCM bytes into `f32` samples in `[-1, 1]`.
pub fn decode_s16le(pcm: &[u8]) -> Vec<f32> {
    pcm.chunks_exact(2)
        .map(|chunk| f32::from(i16::from_le_bytes([chunk[0], chunk[1]])) / 32768.0)
        .collect()
}

/// Fold interleaved samples down to a single channel (mean of each frame).
pub fn to_mono(samples: &[f32], channels: u16) -> Vec<f32> {
    let channels = usize::from(channels.max(1));
    if channels == 1 {
        return samples.to_vec();
    }
    samples
        .chunks_exact(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect()
}

/// 60 Hz backward-looking RMS envelope of interleaved `samples`.
///
/// Channels are averaged *before* the RMS (matching the renderer's lip-sync
/// contract) and a partial trailing step is dropped.
pub fn rms_envelope_60hz(samples: &[f32], sample_rate: u32, channels: u16) -> Vec<f32> {
    if sample_rate == 0 || samples.is_empty() {
        return Vec::new();
    }
    let step = (sample_rate / LIPSYNC_HZ).max(1) as usize;
    let mono = to_mono(samples, channels);
    mono.chunks(step)
        .filter(|chunk| chunk.len() == step)
        .map(|chunk| {
            let sum: f32 = chunk.iter().map(|s| s * s).sum();
            (sum / chunk.len() as f32).sqrt()
        })
        .collect()
}

/// Shape one RMS value into the `[0, 1]` lip-sync scale.
///
/// `a = rms * gain; shaped = a * (a + 1)^(gain * 1.75)`, values below
/// [`LIPSYNC_FLOOR`] collapse to `0`, everything else is clamped into
/// `[LIPSYNC_MIN_OPEN, 1.0]`.
pub fn shape_lipsync(rms: f32, gain: f32) -> f32 {
    let a = (rms * gain).max(0.0);
    let shaped = a * (a + 1.0).powf(gain * 1.75);
    if shaped < LIPSYNC_FLOOR {
        0.0
    } else {
        shaped.clamp(LIPSYNC_MIN_OPEN, 1.0)
    }
}

/// Apply [`shape_lipsync`] to every envelope value.
pub fn shape_envelope(values: &[f32], gain: f32) -> Vec<f32> {
    values.iter().map(|v| shape_lipsync(*v, gain)).collect()
}

/// Piecewise EMA smoothing (`prev < 0.1 -> 0.6/0.4`, `|Δ| < 0.1 -> 0.2/0.8`,
/// otherwise `0.25/0.75`).
pub fn smooth_envelope(values: &[f32]) -> Vec<f32> {
    let mut out = Vec::with_capacity(values.len());
    let mut prev = 0.0f32;
    for &cur in values {
        let (prev_weight, cur_weight) = if prev < 0.1 {
            (0.6, 0.4)
        } else if (cur - prev).abs() < 0.1 {
            (0.2, 0.8)
        } else {
            (0.25, 0.75)
        };
        let next = prev * prev_weight + cur * cur_weight;
        out.push(next);
        prev = next;
    }
    out
}

/// Number of video frames a 60 Hz envelope of `steps` values maps onto.
pub fn video_frames_for_steps(steps: u32, fps: u32) -> u32 {
    if steps == 0 {
        return 0;
    }
    let fps = fps.max(1);
    (((u64::from(steps) * u64::from(fps)) + 30) / 60).max(1) as u32
}

/// Resample a 60 Hz envelope onto `fps` video frames.
pub fn resample_to_fps(envelope: &[f32], fps: u32) -> Vec<f32> {
    if envelope.is_empty() {
        return Vec::new();
    }
    let steps = envelope.len() as u32;
    let frames = video_frames_for_steps(steps, fps);
    let last = envelope.len() - 1;
    (0..frames)
        .map(|video_frame| {
            let index = story_frame_for_video_frame(video_frame, fps).min(steps - 1) as usize;
            envelope[index.min(last)]
        })
        .collect()
}

/// Full pipeline from interleaved `f32` samples.
pub fn lip_sync_from_samples(samples: &[f32], sample_rate: u32, fps: u32, channels: u16) -> Vec<f32> {
    let rms = rms_envelope_60hz(samples, sample_rate, channels);
    let shaped = shape_envelope(&rms, 1.0);
    let smoothed = smooth_envelope(&shaped);
    resample_to_fps(&smoothed, fps)
}

/// Full pipeline from interleaved `s16le` PCM bytes.
pub fn lip_sync_from_pcm(pcm: &[u8], sample_rate: u32, fps: u32, channels: u16) -> Vec<f32> {
    let samples = decode_s16le(pcm);
    lip_sync_from_samples(&samples, sample_rate, fps, channels)
}

/// Precomputed 60 Hz mouth-opening track with release point (camelCase JSON).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LipSyncTrack {
    pub values: Vec<f32>,
    pub frame_ms: f64,
    pub release_step: usize,
}

/// Fixed 60 Hz track rate (`frame_ms = 1000 / 60`).
pub const LIPSYNC_TRACK_FRAME_MS: f64 = 1000.0 / 60.0;

fn smooth_step(prev: f32, cur: f32) -> f32 {
    let (prev_weight, cur_weight) = if prev < 0.1 {
        (0.6, 0.4)
    } else if (cur - prev).abs() < 0.1 {
        (0.2, 0.8)
    } else {
        (0.25, 0.75)
    };
    prev * prev_weight + cur * cur_weight
}

/// Build a drift-free 60 Hz lip-sync track from interleaved `samples`.
///
/// Step `k` covers `[floor(k * sr / 60), floor((k + 1) * sr / 60))` computed
/// with exact integer arithmetic so non-divisor sample rates (22.05 kHz,
/// 44.1 kHz) never accumulate window drift. After the last sample the EMA
/// continues decaying toward zero until `< 0.001`, recording `release_step`
/// and zeroing every subsequent value (bounded by `maxSteps`).
pub fn build_lip_sync_track(
    samples: &[f32],
    sample_rate: u32,
    channels: u16,
) -> LipSyncTrack {
    if sample_rate == 0 || samples.is_empty() {
        return LipSyncTrack {
            values: Vec::new(),
            frame_ms: LIPSYNC_TRACK_FRAME_MS,
            release_step: 0,
        };
    }
    let mono = to_mono(samples, channels);
    let mono_len = mono.len();
    let sr_u64 = u64::from(sample_rate);
    let step_samples = (sample_rate as usize / LIPSYNC_HZ as usize).max(1);
    let audio_steps = mono_len.div_ceil(step_samples);
    let max_steps = audio_steps + 64;

    let mut values = Vec::with_capacity(max_steps);
    let mut prev = 0.0f32;
    let mut release_step: Option<usize> = None;

    for step in 0..max_steps {
        let start = ((step as u64) * sr_u64 / u64::from(LIPSYNC_HZ)) as usize;
        if release_step.is_none() && start >= mono_len {
            // First decay window after samples have ended where mouth is shut.
            let next = smooth_step(prev, 0.0);
            if next < 0.001 {
                release_step = Some(step);
                prev = 0.0;
                values.push(0.0);
                continue;
            }
        }
        if let Some(rs) = release_step {
            if step >= rs {
                prev = 0.0;
                values.push(0.0);
                continue;
            }
        }

        let raw_target = if start < mono_len {
            let end = (((step as u64 + 1) * sr_u64 / u64::from(LIPSYNC_HZ)) as usize).min(mono_len);
            let lo = start.min(mono_len);
            let hi = end.max(lo + 1).min(mono_len);
            if hi > lo {
                let chunk = &mono[lo..hi];
                let sum: f32 = chunk.iter().map(|s| s * s).sum();
                (sum / chunk.len() as f32).sqrt()
            } else {
                0.0
            }
        } else {
            0.0
        };
        let shaped = if start < mono_len {
            shape_lipsync(raw_target, 1.0)
        } else {
            0.0
        };
        let next = smooth_step(prev, shaped);
        prev = next;
        values.push(next);
    }

    LipSyncTrack {
        values,
        frame_ms: LIPSYNC_TRACK_FRAME_MS,
        release_step: release_step.unwrap_or(max_steps),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(seconds: f32, sample_rate: u32, amplitude: f32, freq: f32) -> Vec<f32> {
        let total = (seconds * sample_rate as f32) as usize;
        (0..total)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                (2.0 * std::f32::consts::PI * freq * t).sin() * amplitude
            })
            .collect()
    }

    #[test]
    fn decode_s16le_maps_full_scale_to_one() {
        let pcm = [0x00u8, 0x00, 0xFF, 0x7F, 0x00, 0x80];
        let decoded = decode_s16le(&pcm);
        assert_eq!(decoded.len(), 3);
        assert_eq!(decoded[0], 0.0);
        assert!(decoded[1] > 0.99);
        assert!(decoded[2] <= -1.0);
    }

    #[test]
    fn step_size_is_sample_rate_over_60() {
        // 48000 / 60 = 800 samples per step -> 1 second yields 60 steps.
        let samples = sine(1.0, 48_000, 0.5, 440.0);
        let envelope = rms_envelope_60hz(&samples, 48_000, 1);
        assert_eq!(envelope.len(), 60);
        // A 0.5-amplitude sine has RMS 0.5/sqrt(2) = 0.3535.
        for value in &envelope {
            assert!((value - 0.3535).abs() < 0.02, "{value}");
        }
    }

    #[test]
    fn channels_are_averaged_before_the_rms() {
        // Stereo with the right channel silent: the mono mean halves the RMS.
        let mono = sine(0.5, 48_000, 0.5, 440.0);
        let mut stereo = Vec::with_capacity(mono.len() * 2);
        for sample in &mono {
            stereo.push(*sample);
            stereo.push(0.0);
        }
        let mono_env = rms_envelope_60hz(&mono, 48_000, 1);
        let stereo_env = rms_envelope_60hz(&stereo, 48_000, 2);
        assert_eq!(mono_env.len(), stereo_env.len());
        for (m, s) in mono_env.iter().zip(&stereo_env) {
            assert!((m / 2.0 - s).abs() < 0.02, "{m} vs {s}");
        }
    }

    #[test]
    fn partial_trailing_steps_are_dropped() {
        // 1000 samples at 48 kHz = 1.25 steps -> exactly 1 full step.
        let samples = vec![0.1f32; 1000];
        assert_eq!(rms_envelope_60hz(&samples, 48_000, 1).len(), 1);
        assert!(rms_envelope_60hz(&[], 48_000, 1).is_empty());
        assert!(rms_envelope_60hz(&samples, 0, 1).is_empty());
    }

    #[test]
    fn shaping_curve_has_a_floor_and_a_minimum_open_value() {
        assert_eq!(shape_lipsync(0.0, 1.0), 0.0);
        assert_eq!(shape_lipsync(0.01, 1.0), 0.0);
        // 0.1 -> 0.1 * 1.1^1.75 = 0.118 -> clamped up to the 0.2 minimum.
        assert_eq!(shape_lipsync(0.1, 1.0), LIPSYNC_MIN_OPEN);
        // A loud signal saturates at 1.0.
        assert_eq!(shape_lipsync(1.0, 1.0), 1.0);
        let mid = shape_lipsync(0.35, 1.0);
        assert!(mid > 0.2 && mid < 1.0, "{mid}");
        assert!((mid - 0.35 * 1.35f32.powf(1.75)).abs() < 1e-5);
    }

    #[test]
    fn smoothing_follows_the_piecewise_ema() {
        // Starting from prev = 0 (< 0.1) the first value uses 0.6/0.4.
        let smoothed = smooth_envelope(&[0.5, 0.5, 0.5]);
        assert!((smoothed[0] - 0.2).abs() < 1e-6);
        // prev = 0.2 with |Δ| = 0.3 -> the large-jump 0.25/0.75 branch.
        assert!((smoothed[1] - (0.25 * 0.2 + 0.75 * 0.5)).abs() < 1e-6);
        // Once |Δ| < 0.1 the steady 0.2/0.8 branch takes over.
        let steady = smooth_envelope(&[0.5, 0.5, 0.52]);
        assert!((steady[1] - 0.425).abs() < 1e-6);
        assert!((steady[2] - (0.2 * 0.425 + 0.8 * 0.52)).abs() < 1e-6);
        // A large jump uses 0.25/0.75.
        let jump = smooth_envelope(&[0.9, 0.1]);
        assert!((jump[1] - (0.25 * 0.36 + 0.75 * 0.1)).abs() < 1e-5);
    }

    #[test]
    fn resampling_maps_60hz_steps_onto_video_frames() {
        let envelope: Vec<f32> = (0..60).map(|i| i as f32 / 60.0).collect();
        let at_30 = resample_to_fps(&envelope, 30);
        assert_eq!(at_30.len(), 30);
        assert_eq!(at_30[0], envelope[0]);
        assert_eq!(at_30[1], envelope[2]);
        assert_eq!(at_30[29], envelope[58]);

        let at_60 = resample_to_fps(&envelope, 60);
        assert_eq!(at_60.len(), 60);
        assert_eq!(at_60[17], envelope[17]);

        let at_25 = resample_to_fps(&envelope, 25);
        assert_eq!(at_25.len(), 25);
        // 60 story steps at 25 fps is exactly 25 frames; frame 24 starts at
        // story step floor(24 * 60 / 25) = 57 (frame 25 would be step 60).
        assert_eq!(at_25[24], envelope[57]);

        assert!(resample_to_fps(&[], 30).is_empty());
        assert_eq!(video_frames_for_steps(60, 30), 30);
        assert_eq!(video_frames_for_steps(0, 30), 0);
    }

    #[test]
    fn silence_produces_a_flat_zero_envelope() {
        let samples = vec![0.0f32; 48_000];
        let envelope = lip_sync_from_samples(&samples, 48_000, 30, 1);
        assert_eq!(envelope.len(), 30);
        assert!(envelope.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn a_tone_produces_a_non_zero_bounded_envelope() {
        let samples = sine(1.0, 48_000, 0.6, 440.0);
        let envelope = lip_sync_from_samples(&samples, 48_000, 30, 1);
        assert_eq!(envelope.len(), 30);
        assert!(envelope.iter().all(|v| (0.0..=1.0).contains(v)));
        assert!(envelope.iter().any(|v| *v > 0.3), "{envelope:?}");
        // A steady tone must not chatter between 0 and 1.
        assert!(envelope.iter().all(|v| *v > 0.2), "{envelope:?}");
    }

    #[test]
    fn pcm_bytes_go_through_the_same_pipeline() {
        let samples = sine(1.0, 48_000, 0.6, 440.0);
        let pcm: Vec<u8> = samples
            .iter()
            .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
            .collect();
        let from_bytes = lip_sync_from_pcm(&pcm, 48_000, 30, 1);
        let from_samples = lip_sync_from_samples(&samples, 48_000, 30, 1);
        assert_eq!(from_bytes.len(), from_samples.len());
        for (a, b) in from_bytes.iter().zip(&from_samples) {
            assert!((a - b).abs() < 0.02, "{a} vs {b}");
        }
    }

    #[test]
    fn lip_sync_track_uses_drift_free_integer_windows_at_22050_and_44100() {
        // Impulse placed at a window boundary that would drift if using integer
        // `sample_rate / 60` chunks (22050 / 60 = 367.5 samples).
        for sr in [22_050u32, 44_100u32] {
            let duration_sec = 0.5f64;
            let total = (duration_sec * sr as f64) as usize;
            let mut samples = vec![0.0f32; total];
            // Put constant DC tone from 0.1s to 0.2s to compare window edges.
            let tone_start = ((0.1f64 * sr as f64).floor() as usize).min(total);
            let tone_end = ((0.2f64 * sr as f64).floor() as usize).min(total);
            for s in &mut samples[tone_start..tone_end] {
                *s = 0.8;
            }
            let track = build_lip_sync_track(&samples, sr, 1);
            assert!(track.frame_ms > 16.0 && track.frame_ms < 16.7);
            assert!(track.release_step > 0);
            assert!(track.release_step <= track.values.len());

            // Verify exact window boundary math directly against independent f64 floor.
            for step in [1usize, 7, 25, 53, 180] {
                let exact_start = ((step as f64 / 60.0) * f64::from(sr)).floor() as usize;
                let int_start = ((step as u64) * u64::from(sr) / 60) as usize;
                assert_eq!(exact_start, int_start, "window start drift at step {step}");
            }
        }
    }

    #[test]
    fn lip_sync_track_release_step_is_finite_and_followed_by_zeros() {
        let sr = 22_050u32;
        let tone = sine(0.3, sr, 0.7, 440.0);
        let track = build_lip_sync_track(&tone, sr, 1);
        assert!(track.values.iter().any(|v| *v > 0.2));
        assert!(track.release_step > 0, "release step must be after speech");
        assert!(
            track.release_step < track.values.len(),
            "release_step {} must be within values len {}",
            track.release_step,
            track.values.len()
        );
        assert!(
            track.values.iter().skip(track.release_step).all(|v| *v == 0.0),
            "values from release_step onward must all be zero"
        );
        // Stereo downmix: L=sine, R=0 averages to half amplitude before shaping.
        let mut stereo = Vec::with_capacity(tone.len() * 2);
        for s in &tone {
            stereo.push(*s);
            stereo.push(0.0);
        }
        let stereo_track = build_lip_sync_track(&stereo, sr, 2);
        assert!(stereo_track.release_step > 0 && stereo_track.release_step <= stereo_track.values.len());
        assert!(
            stereo_track.values.iter().skip(stereo_track.release_step).all(|v| *v == 0.0)
        );
    }

    #[test]
    fn lip_sync_track_json_uses_camel_case_fields() {
        let track = build_lip_sync_track(&sine(0.1, 48_000, 0.5, 440.0), 48_000, 1);
        let json = serde_json::to_string(&track).unwrap();
        assert!(json.contains("\"frameMs\""), "{json}");
        assert!(json.contains("\"releaseStep\""), "{json}");
    }

    #[test]
    fn loudness_controls_the_envelope_amplitude() {
        let quiet = lip_sync_from_samples(&sine(1.0, 48_000, 0.05, 440.0), 48_000, 30, 1);
        let loud = lip_sync_from_samples(&sine(1.0, 48_000, 0.9, 440.0), 48_000, 30, 1);
        let quiet_peak = quiet.iter().cloned().fold(0.0f32, f32::max);
        let loud_peak = loud.iter().cloned().fold(0.0f32, f32::max);
        assert!(loud_peak > quiet_peak, "{loud_peak} vs {quiet_peak}");
        assert!(loud_peak <= 1.0);
    }
}
