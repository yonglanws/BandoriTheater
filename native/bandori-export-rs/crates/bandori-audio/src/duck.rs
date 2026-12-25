//! CRI ACF gains and voice-activated ducking for BGM / SE.
//!
//! * ACF channel gains: BGM `0.75`, SE `0.80`, VOICE `0.90`, mono pan `1/√2`.
//! * Voice ducks BGM to `0.65` and SE to `0.80` with an **instantaneous drop**
//!   and a `0.5 s` release ramp (voice: CRI `SquareReverse(0.5)`
//!   `1 - (1 - x)^1.5`, SE: linear `x`).
//! * Overlapping voice spans take the per-sample `min` of the envelopes.
//! * `end_sample` is clamped to the buffer length **before** the release ramp is
//!   sliced — the MSST `duck.rs` precondition panic is impossible here.

/// ACF gain applied to the BGM bus.
pub const ACF_BGM_GAIN: f32 = 0.75;
/// ACF gain applied to the SE bus.
pub const ACF_SE_GAIN: f32 = 0.80;
/// ACF gain applied to the voice bus.
pub const ACF_VOICE_GAIN: f32 = 0.90;
/// Mono sources are panned with `1/√2` so the total power stays constant.
pub const MONO_PAN_GAIN: f32 = std::f32::consts::FRAC_1_SQRT_2;

/// Ducking target for the BGM bus while a voice is playing.
pub const BGM_DUCK_GAIN: f32 = 0.65;
/// Ducking target for the SE bus while a voice is playing.
pub const SE_DUCK_GAIN: f32 = 0.80;
/// Release ramp length in seconds.
pub const DUCK_RELEASE_SEC: f32 = 0.5;

/// Shape of the release ramp back to unity gain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DuckCurve {
    /// CRI `SquareReverse(0.5)`: `1 - (1 - x)^1.5` (voice).
    SquareReverse,
    /// Linear `x` (SE).
    Linear,
}

impl DuckCurve {
    /// Evaluate the curve for `x` in `[0, 1]`.
    pub fn eval(self, x: f32) -> f32 {
        let x = x.clamp(0.0, 1.0);
        match self {
            DuckCurve::SquareReverse => 1.0 - (1.0 - x).powf(1.5),
            DuckCurve::Linear => x,
        }
    }
}

/// Number of samples in the release ramp for `sample_rate`.
pub fn release_samples(sample_rate: u32) -> usize {
    ((sample_rate as f32) * DUCK_RELEASE_SEC).round() as usize
}

/// Build the per-sample duck envelope for `total_samples` at `sample_rate`.
///
/// `spans` are half-open `[start_sample, end_sample)` voice activity ranges.
/// The returned envelope is `1.0` outside voice activity, drops instantly to
/// `duck_gain` inside a span, and ramps back to `1.0` over
/// [`DUCK_RELEASE_SEC`]. Overlapping spans combine with `min`.
pub fn compute_duck_envelope(
    total_samples: usize,
    sample_rate: u32,
    spans: &[(u64, u64)],
    duck_gain: f32,
    curve: DuckCurve,
) -> Vec<f32> {
    let mut envelope = vec![1.0f32; total_samples];
    let duck_gain = duck_gain.clamp(0.0, 1.0);
    let release = release_samples(sample_rate);

    for &(raw_start, raw_end) in spans {
        // Clamp BOTH ends before slicing the release ramp — this is the fix for
        // the MSST `duck.rs` precondition panic.
        let start = (raw_start.min(total_samples as u64)) as usize;
        let end = (raw_end.min(total_samples as u64)) as usize;
        let end = end.max(start);

        for sample in &mut envelope[start..end] {
            *sample = sample.min(duck_gain);
        }

        if release == 0 {
            continue;
        }
        let release_end = end.saturating_add(release).min(total_samples);
        for (i, sample) in envelope[end..release_end].iter_mut().enumerate() {
            let x = (i + 1) as f32 / release as f32;
            let gain = duck_gain + (1.0 - duck_gain) * curve.eval(x);
            *sample = sample.min(gain);
        }
    }

    envelope
}

/// Multiply `samples` (interleaved) by a per-frame envelope, in place.
pub fn apply_duck_envelope(samples: &mut [f32], channels: u16, envelope: &[f32]) {
    if channels == 0 {
        return;
    }
    let channels = usize::from(channels);
    for (frame, gain) in envelope.iter().enumerate() {
        let base = frame * channels;
        if base >= samples.len() {
            break;
        }
        let end = (base + channels).min(samples.len());
        for sample in &mut samples[base..end] {
            *sample *= *gain;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acf_gains_match_the_cri_table() {
        assert_eq!(ACF_BGM_GAIN, 0.75);
        assert_eq!(ACF_SE_GAIN, 0.80);
        assert_eq!(ACF_VOICE_GAIN, 0.90);
        assert!((MONO_PAN_GAIN - 0.70710678).abs() < 1e-6);
        assert_eq!(BGM_DUCK_GAIN, 0.65);
        assert_eq!(SE_DUCK_GAIN, 0.80);
        assert_eq!(DUCK_RELEASE_SEC, 0.5);
    }

    #[test]
    fn release_curve_shapes_match_cri() {
        assert_eq!(DuckCurve::Linear.eval(0.0), 0.0);
        assert_eq!(DuckCurve::Linear.eval(0.5), 0.5);
        assert_eq!(DuckCurve::Linear.eval(1.0), 1.0);
        assert!((DuckCurve::SquareReverse.eval(0.5) - 0.646_446_6).abs() < 1e-5);
        assert_eq!(DuckCurve::SquareReverse.eval(1.0), 1.0);
        assert_eq!(DuckCurve::SquareReverse.eval(2.0), 1.0);
    }

    #[test]
    fn release_is_half_a_second_at_48k() {
        assert_eq!(release_samples(48_000), 24_000);
        assert_eq!(release_samples(1000), 500);
    }

    #[test]
    fn envelope_is_unity_outside_voice_activity() {
        let env = compute_duck_envelope(1000, 1000, &[], BGM_DUCK_GAIN, DuckCurve::Linear);
        assert!(env.iter().all(|v| *v == 1.0));
    }

    #[test]
    fn ducking_drops_instantly_and_releases_over_half_a_second() {
        let total = 1000usize;
        let env = compute_duck_envelope(
            total,
            1000,
            &[(100, 200)],
            BGM_DUCK_GAIN,
            DuckCurve::Linear,
        );
        assert!(env[..100].iter().all(|v| *v == 1.0));
        assert!(env[100..200].iter().all(|v| *v == BGM_DUCK_GAIN));
        // Release ramp: 500 samples starting at 200.
        assert!((env[200] - (BGM_DUCK_GAIN + (1.0 - BGM_DUCK_GAIN) * (1.0 / 500.0))).abs() < 1e-6);
        assert!((env[449] - (BGM_DUCK_GAIN + (1.0 - BGM_DUCK_GAIN) * 0.5)).abs() < 1e-5);
        assert!((env[699] - 1.0).abs() < 1e-6);
        assert!(env[700..].iter().all(|v| *v == 1.0));
    }

    #[test]
    fn square_reverse_release_matches_the_voice_curve() {
        let env = compute_duck_envelope(
            1000,
            1000,
            &[(0, 100)],
            BGM_DUCK_GAIN,
            DuckCurve::SquareReverse,
        );
        let expected = BGM_DUCK_GAIN + (1.0 - BGM_DUCK_GAIN) * DuckCurve::SquareReverse.eval(0.5);
        assert!((env[100 + 249] - expected).abs() < 1e-4, "{}", env[349]);
    }

    #[test]
    fn end_sample_past_the_buffer_is_clamped_without_panicking() {
        // MSST `duck.rs` used to slice the release ramp past `total_samples`.
        let env = compute_duck_envelope(100, 48_000, &[(0, 999_999)], BGM_DUCK_GAIN, DuckCurve::Linear);
        assert_eq!(env.len(), 100);
        assert!(env.iter().all(|v| *v == BGM_DUCK_GAIN));

        // A span starting past the buffer is also harmless.
        let env = compute_duck_envelope(100, 1000, &[(500, 600)], BGM_DUCK_GAIN, DuckCurve::Linear);
        assert!(env.iter().all(|v| *v == 1.0));
    }

    #[test]
    fn overlapping_spans_take_the_per_sample_minimum() {
        let env = compute_duck_envelope(
            1000,
            1000,
            &[(100, 300), (200, 400)],
            BGM_DUCK_GAIN,
            DuckCurve::Linear,
        );
        // 100..400 is fully ducked (the second span re-ducks the first release).
        assert!(env[100..400].iter().all(|v| *v == BGM_DUCK_GAIN));
        // After 400 the release ramps from 400.
        assert!(env[400] < 1.0);
        assert!((env[400] - (BGM_DUCK_GAIN + (1.0 - BGM_DUCK_GAIN) * 0.002)).abs() < 1e-6);
    }

    #[test]
    fn se_ducking_uses_the_080_target_with_a_linear_release() {
        let env = compute_duck_envelope(1000, 1000, &[(0, 100)], SE_DUCK_GAIN, DuckCurve::Linear);
        assert_eq!(env[0], SE_DUCK_GAIN);
        assert!((env[100] - (SE_DUCK_GAIN + (1.0 - SE_DUCK_GAIN) * 0.002)).abs() < 1e-6);
    }

    #[test]
    fn apply_envelope_scales_every_channel_of_a_frame() {
        let mut samples = vec![1.0f32; 8]; // 4 stereo frames
        let env = vec![0.5, 1.0, 0.25, 1.0];
        apply_duck_envelope(&mut samples, 2, &env);
        assert_eq!(samples[0], 0.5);
        assert_eq!(samples[1], 0.5);
        assert_eq!(samples[2], 1.0);
        assert_eq!(samples[3], 1.0);
        assert_eq!(samples[4], 0.25);
        assert_eq!(samples[5], 0.25);
        assert_eq!(samples[6], 1.0);
        assert_eq!(samples[7], 1.0);
    }

    #[test]
    fn apply_envelope_ignores_trailing_samples_beyond_the_envelope() {
        let mut samples = vec![1.0f32; 8];
        apply_duck_envelope(&mut samples, 2, &[0.5]);
        assert_eq!(samples[0], 0.5);
        assert_eq!(samples[2], 1.0);
        // Zero channels is a no-op instead of a division by zero.
        apply_duck_envelope(&mut samples, 0, &[0.1]);
    }
}
