//! `P2-8` B-side golden vector tests for `bandori-audio` (clean-room B implementation
//! tested directly against byte-identical cross-repo JSON vectors).
//!
//! Vectors live at `<repo>/test-vectors/*.json` (never modified, sha256-locked; TS
//! `tests/unit/golden-vectors.test.ts` also checks their sha256).
//! Runs with `cargo test` without modifying any Cargo.toml dependencies.

use bandori_audio::{
    build_lip_sync_track, compute_duck_envelope, soft_limit_sample, DuckCurve,
};
use serde::Deserialize;

const SOFT_LIMITER_JSON: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../test-vectors/audio-soft-limiter.json"));
const DUCK_JSON: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../test-vectors/duck-envelope.json"));
const LIPSYNC_JSON: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../test-vectors/lipsync-60hz.json"));

#[derive(Debug, Deserialize)]
struct SoftLimiterVector {
    knee: f64,
    ceiling: f64,
    tolerance: f64,
    cases: Vec<SoftLimiterCase>,
}

#[derive(Debug, Deserialize)]
struct SoftLimiterCase {
    input: serde_json::Value,
    expected: f64,
}

fn decode_soft_input(v: &serde_json::Value) -> f32 {
    match v {
        serde_json::Value::Number(n) => n.as_f64().expect("numeric input") as f32,
        serde_json::Value::String(s) => match s.as_str() {
            "NaN" => f32::NAN,
            "Infinity" => f32::INFINITY,
            "-Infinity" => f32::NEG_INFINITY,
            other => panic!("unexpected string input sentinel: {other}"),
        },
        other => panic!("unexpected soft-limiter input: {other}"),
    }
}

#[test]
fn golden_audio_soft_limiter_matches_vector() {
    let v: SoftLimiterVector =
        serde_json::from_str(SOFT_LIMITER_JSON).expect("parse audio-soft-limiter.json");
    assert_eq!(v.cases.len(), 15, "expected 15 soft limiter cases");
    println!(
        "soft-limiter spec knee={} ceiling={} tolerance={}",
        v.knee, v.ceiling, v.tolerance
    );
    assert!((v.knee - 0.75).abs() < 1e-9);
    assert!((v.ceiling - 0.8912509).abs() < 1e-6);

    let tol = v.tolerance;
    let mut max_err = 0.0f64;
    for c in &v.cases {
        let input = decode_soft_input(&c.input);
        let out = soft_limit_sample(input);
        assert!(out.is_finite(), "soft_limit_sample returned non-finite for {input}: {out}");
        if !input.is_finite() {
            assert_eq!(out, 0.0, "non-finite input {input} must map to exact 0.0 (got {out})");
        }
        let err = (out as f64 - c.expected).abs();
        if err > max_err {
            max_err = err;
        }
        assert!(
            err <= tol,
            "soft_limit_sample mismatch: input={:?} out={} expected={} abs_err={} tol={}",
            c.input,
            out,
            c.expected,
            err,
            tol
        );
    }
    println!("soft-limiter 15 cases PASS; max abs error vs sample expected = {max_err:.9} (tol {tol})");
}

#[derive(Debug, Deserialize)]
struct DuckVector {
    #[serde(rename = "sampleRate")]
    sample_rate: u32,
    #[serde(rename = "totalSamples")]
    total_samples: usize,
    tolerance: f64,
    cases: Vec<DuckCase>,
}

#[derive(Debug, Deserialize)]
struct DuckCase {
    name: String,
    spans: Vec<DuckSpan>,
    #[serde(rename = "samplePoints")]
    sample_points: Vec<DuckPoint>,
    #[serde(rename = "minExpected")]
    min_expected: f64,
    #[serde(rename = "maxExpected")]
    max_expected: f64,
    #[serde(rename = "rangeAssertions")]
    range_assertions: Vec<DuckRange>,
}

#[derive(Debug, Deserialize)]
struct DuckSpan {
    #[serde(rename = "startSample")]
    start_sample: u64,
    #[serde(rename = "endSample")]
    end_sample: Option<u64>,
    kind: String,
}

#[derive(Debug, Deserialize)]
struct DuckPoint {
    index: usize,
    expected: f64,
}

#[derive(Debug, Deserialize)]
struct DuckRange {
    from: usize,
    to: usize,
    min: f64,
    max: f64,
}

#[test]
fn golden_duck_envelope_voice_se_min_combined() {
    let v: DuckVector = serde_json::from_str(DUCK_JSON).expect("parse duck-envelope.json");
    assert_eq!(v.cases.len(), 6, "expected 6 duck cases");
    let total_samples = v.total_samples;
    let sample_rate = v.sample_rate;
    let tol = v.tolerance; // 0.0005 (5e-4) from JSON — never relaxed

    for c in &v.cases {
        // B's compute_duck_envelope takes one curve/gain per call: split voice vs se
        // spans and combine per-sample `min`. `startSample` is passed verbatim as u64
        // (so `start-greater-than-end` relies on B's own `end.max(start)` logic);
        // `endSample == null` maps to `totalSamples`.
        let mut voice_spans: Vec<(u64, u64)> = Vec::new();
        let mut se_spans: Vec<(u64, u64)> = Vec::new();
        for s in &c.spans {
            let start = s.start_sample;
            let end = s.end_sample.unwrap_or(total_samples as u64);
            match s.kind.as_str() {
                "voice" => voice_spans.push((start, end)),
                "se" => se_spans.push((start, end)),
                other => panic!("unknown span kind: {other}"),
            }
        }

        let voice_env =
            compute_duck_envelope(total_samples, sample_rate, &voice_spans, 0.65, DuckCurve::SquareReverse);
        let se_env = compute_duck_envelope(total_samples, sample_rate, &se_spans, 0.80, DuckCurve::Linear);
        assert_eq!(voice_env.len(), total_samples);
        assert_eq!(se_env.len(), total_samples);
        let combined: Vec<f32> = (0..total_samples).map(|i| voice_env[i].min(se_env[i])).collect();

        let mut max_point_err = 0.0f64;
        for p in &c.sample_points {
            assert!(p.index < total_samples, "samplePoint index {} out of range", p.index);
            let actual = combined[p.index] as f64;
            let err = (actual - p.expected).abs();
            if err > max_point_err {
                max_point_err = err;
            }
            assert!(
                err <= tol,
                "case '{}' samplePoint[{}]: actual={} expected={} err={} tol={}",
                c.name,
                p.index,
                actual,
                p.expected,
                err,
                tol
            );
        }

        let min_actual = combined.iter().copied().fold(f32::INFINITY, f32::min) as f64;
        let max_actual = combined.iter().copied().fold(f32::NEG_INFINITY, f32::max) as f64;
        assert!(
            (min_actual - c.min_expected).abs() <= tol,
            "case '{}' global min: actual={} expected={} tol={}",
            c.name,
            min_actual,
            c.min_expected,
            tol
        );
        assert!(
            (max_actual - c.max_expected).abs() <= tol,
            "case '{}' global max: actual={} expected={} tol={}",
            c.name,
            max_actual,
            c.max_expected,
            tol
        );

        // Half-open [from, to) for EVERY rangeAssertion — ZERO contradiction allowance.
        let mut range_samples_checked = 0usize;
        for r in &c.range_assertions {
            assert!(r.from <= r.to, "case '{}' invalid range {}..{}", c.name, r.from, r.to);
            let to = r.to.min(total_samples);
            for i in r.from..to {
                let val = combined[i] as f64;
                assert!(
                    val >= r.min - tol && val <= r.max + tol,
                    "case '{}' rangeAssertion [{}, {}): i={} val={} expected in [{}, {}] (tol {})",
                    c.name,
                    r.from,
                    to,
                    i,
                    val,
                    r.min,
                    r.max,
                    tol
                );
                range_samples_checked += 1;
            }
        }

        println!(
            "duck case '{}' PASS: samplePoints={} max_point_err={:.8}, global_min={:.6} max={:.6}, rangeAssertions={} rangeSamples={} (tol={})",
            c.name,
            c.sample_points.len(),
            max_point_err,
            min_actual,
            max_actual,
            c.range_assertions.len(),
            range_samples_checked,
            tol
        );
    }
}

#[derive(Debug, Deserialize)]
struct LipsyncVector {
    signal: LipsyncSignal,
    #[serde(rename = "timingBounds")]
    timing_bounds: TimingBounds,
}

#[derive(Debug, Deserialize)]
struct LipsyncSignal {
    #[serde(rename = "sampleRate")]
    sample_rate: u32,
    channels: u16,
    #[serde(rename = "totalSamples")]
    total_samples: usize,
    fps: u32,
    segments: Vec<SegmentSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum SegmentSpec {
    #[serde(rename = "silence")]
    Silence {
        #[serde(rename = "startSample")]
        start_sample: usize,
        #[serde(rename = "endSampleExclusive")]
        end_sample_exclusive: usize,
    },
    #[serde(rename = "sine")]
    Sine {
        #[serde(rename = "startSample")]
        start_sample: usize,
        #[serde(rename = "endSampleExclusive")]
        end_sample_exclusive: usize,
        #[serde(rename = "frequencyHz")]
        frequency_hz: f64,
        amplitude: f64,
        #[serde(rename = "phaseOriginSample")]
        phase_origin_sample: usize,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimingBounds {
    must_be_zero_step_range: [usize; 2],
    first_non_zero_step_range: [usize; 2],
    active_mean_step_range: [usize; 2],
    active_mean_range: [f64; 2],
    quiet_tail_step_range: [usize; 2],
    quiet_tail_max_value: f64,
    release_step_if_present_max_value: f64,
}

/// `P2-8` B-side lipsync golden test: asserts ONLY `timingBounds`.
/// `snReferenceSpotChecks` is the S/N official 60 Hz RMS curve reference (tolerance 1e-3)
/// and is intentionally NOT asserted on B's precomputed track (per JSON description & brief).
#[test]
fn golden_lipsync_60hz_timing_bounds_only() {
    let v: LipsyncVector = serde_json::from_str(LIPSYNC_JSON).expect("parse lipsync-60hz.json");
    let sig = &v.signal;
    assert_eq!(sig.sample_rate, 48_000);
    assert_eq!(sig.channels, 1);
    assert_eq!(sig.total_samples, 144_000);
    assert_eq!(sig.fps, 60);

    // Synthesize deterministic PCM from segment fields in JSON (no formula string eval).
    let mut pcm = vec![0.0f32; sig.total_samples];
    for seg in &sig.segments {
        match seg {
            SegmentSpec::Silence {
                start_sample,
                end_sample_exclusive,
            } => {
                let start = (*start_sample).min(pcm.len());
                let end = (*end_sample_exclusive).min(pcm.len());
                for s in &mut pcm[start..end] {
                    *s = 0.0;
                }
            }
            SegmentSpec::Sine {
                start_sample,
                end_sample_exclusive,
                frequency_hz,
                amplitude,
                phase_origin_sample,
            } => {
                let start = (*start_sample).min(pcm.len());
                let end = (*end_sample_exclusive).min(pcm.len());
                for i in start..end {
                    let phase = 2.0 * std::f64::consts::PI * frequency_hz
                        * ((i as f64) - (*phase_origin_sample as f64))
                        / (sig.sample_rate as f64);
                    pcm[i] = (amplitude * phase.sin()) as f32;
                }
            }
        }
    }

    let track = build_lip_sync_track(&pcm, sig.sample_rate, sig.channels);
    let values = &track.values;
    let tb = &v.timing_bounds;
    assert!(values.len() > 88, "track must cover activeMean window (len={})", values.len());

    // 1) mustBeZeroStepRange [0, 29] -> half-open [0, 29).
    let zero_start = tb.must_be_zero_step_range[0];
    let zero_end = tb.must_be_zero_step_range[1];
    assert!(zero_end <= values.len());
    for i in zero_start..zero_end {
        assert_eq!(values[i], 0.0, "values[{i}] in [{zero_start},{zero_end}) must be 0.0 (got {})", values[i]);
    }

    // 2) firstNonZeroStepRange [30, 33] -> closed bounds [30, 33].
    let first_nz = values
        .iter()
        .position(|&v| v > 0.0)
        .expect("track must contain at least one value > 0.0");
    let first_lo = tb.first_non_zero_step_range[0];
    let first_hi = tb.first_non_zero_step_range[1];
    assert!(
        first_nz >= first_lo && first_nz <= first_hi,
        "firstNonZero index {first_nz} must be in closed [{first_lo}, {first_hi}]"
    );

    // 3) activeMeanStepRange [40, 88) -> 48 samples mean in activeMeanRange [0.15, 1].
    let am_start = tb.active_mean_step_range[0];
    let am_end = tb.active_mean_step_range[1];
    assert!(am_end <= values.len() && am_end > am_start);
    let active_mean = values[am_start..am_end].iter().map(|&v| v as f64).sum::<f64>()
        / (am_end - am_start) as f64;
    assert!(
        active_mean >= tb.active_mean_range[0] && active_mean <= tb.active_mean_range[1],
        "active mean over [{am_start},{am_end}) = {active_mean} not in [{}, {}]",
        tb.active_mean_range[0],
        tb.active_mean_range[1]
    );

    // 4) quietTailStepRange [130, 178] -> INCLUSIVE 130..=178 (bounded by values.len()).
    let qt_start = tb.quiet_tail_step_range[0];
    let qt_end = tb.quiet_tail_step_range[1];
    let mut max_quiet = 0.0f32;
    let mut quiet_checked = 0usize;
    for i in qt_start..=qt_end {
        if i < values.len() {
            assert!(
                (values[i] as f64) <= tb.quiet_tail_max_value,
                "quietTail values[{i}] = {} exceeds {}",
                values[i],
                tb.quiet_tail_max_value
            );
            if values[i] > max_quiet {
                max_quiet = values[i];
            }
            quiet_checked += 1;
        }
    }

    // 5) releaseStepIfPresentMaxValue: B's `release_step` marks the FIRST post-audio step
    // where smooth decay fell below 0.001 and B already pushes `0.0` there and for every
    // subsequent step. So `values[release_step]` itself is 0.0 (<= 0.002 ceiling) and the
    // whole tail from `release_step` onward is exact 0.0. Print measured values explicitly.
    let release_value = if track.release_step < values.len() {
        Some(values[track.release_step])
    } else {
        None
    };
    println!(
        "lipsync measured: values.len={} release_step={} values[release_step]={:?} firstNz={} activeMean={:.6} maxQuietTail={:.8} (over {} steps) frame_ms={}",
        values.len(),
        track.release_step,
        release_value,
        first_nz,
        active_mean,
        max_quiet,
        quiet_checked,
        track.frame_ms
    );
    if let Some(rv) = release_value {
        assert!(
            (rv as f64) <= tb.release_step_if_present_max_value,
            "values[release_step={}] = {} exceeds releaseStepIfPresentMaxValue={}",
            track.release_step,
            rv,
            tb.release_step_if_present_max_value
        );
        for (i, &v) in values.iter().enumerate().skip(track.release_step) {
            assert_eq!(v, 0.0, "values[{i}] at/after release_step must be exact 0.0 (got {v})");
        }
    } else {
        println!(
            "note: track.release_step {} >= values.len() {} — releaseStepIfPresentMaxValue not applicable to indexable steps",
            track.release_step,
            values.len()
        );
    }

    // 6) frame_ms ≈ 1000/60 (tolerance < 1e-9).
    assert!((track.frame_ms - 1000.0 / 60.0).abs() < 1e-9, "frame_ms={} not ~1000/60", track.frame_ms);
}
