//! Multi-track mixer and the `mix-wav` plan runner.
//!
//! Tracks are mixed into a 48 kHz interleaved `f32` buffer: the clip is
//! linearly resampled to the output rate, mapped to the output channel layout,
//! optionally looped, faded in/out and summed. Voice activity then ducks the
//! BGM and SE buses through [`crate::duck`].

use bandori_core::{BandoriError, Result};
use serde::{Deserialize, Serialize};

use crate::duck::{
    ACF_BGM_GAIN, ACF_SE_GAIN, ACF_VOICE_GAIN, BGM_DUCK_GAIN, DuckCurve, SE_DUCK_GAIN,
    apply_duck_envelope, compute_duck_envelope,
};
use crate::wav::{WavSpec, read_wav_file, write_wav_file};

/// Default sample rate for the mixed WAV (`RUST_EXPORT_DEFAULTS.sampleRate`).
pub const DEFAULT_SAMPLE_RATE: u32 = 48_000;
/// Default channel count (`RUST_EXPORT_DEFAULTS.channels`).
pub const DEFAULT_CHANNELS: u16 = 2;
/// Default encode FPS used to turn frame counts into seconds.
pub const DEFAULT_FPS: u32 = 30;

/// A decoded audio clip (interleaved `f32`).
#[derive(Debug, Clone, PartialEq)]
pub struct AudioClip {
    pub spec: WavSpec,
    pub samples: Vec<f32>,
}

impl AudioClip {
    /// Decode a WAV file from disk.
    pub fn from_wav_file(path: &str) -> Result<Self> {
        let data = read_wav_file(path)?;
        Ok(Self {
            spec: data.spec,
            samples: data.samples,
        })
    }

    /// Frames (samples per channel) in the clip.
    pub fn frames(&self) -> usize {
        if self.spec.channels == 0 {
            0
        } else {
            self.samples.len() / usize::from(self.spec.channels)
        }
    }

    /// Duration in seconds.
    pub fn duration_sec(&self) -> f64 {
        if self.spec.sample_rate == 0 {
            0.0
        } else {
            self.frames() as f64 / f64::from(self.spec.sample_rate)
        }
    }
}

/// One track placed on the output timeline.
#[derive(Debug, Clone)]
pub struct MixTrack {
    pub clip: AudioClip,
    /// Output frame where the clip starts.
    pub start_sample: u64,
    pub gain: f32,
    pub fade_in_samples: u32,
    pub fade_out_samples: u32,
    /// When set, the track covers this many output samples (trimmed to span length).
    pub length_samples: Option<u64>,
    /// Whether the source wraps around inside `length_samples` (loop) rather than
    /// stopping at the clip end. Defaults to `true` for `length_samples` callers.
    pub loop_wrap: bool,
}

impl MixTrack {
    /// Track with no fades and unity gain at frame 0.
    pub fn new(clip: AudioClip) -> Self {
        Self {
            clip,
            start_sample: 0,
            gain: 1.0,
            fade_in_samples: 0,
            fade_out_samples: 0,
            length_samples: None,
            loop_wrap: true,
        }
    }
}

/// Read one sample of `clip` for `out_channel` of `out_channels`.
fn clip_sample(clip: &AudioClip, src_frame: usize, out_channel: usize, out_channels: usize) -> f32 {
    let clip_channels = usize::from(clip.spec.channels.max(1));
    let index = if clip_channels == out_channels {
        src_frame * clip_channels + out_channel
    } else if clip_channels == 1 {
        src_frame
    } else {
        src_frame * clip_channels + (out_channel % clip_channels)
    };
    clip.samples.get(index).copied().unwrap_or(0.0)
}

/// Number of output frames a track covers.
fn track_output_frames(track: &MixTrack, sample_rate: u32) -> u64 {
    if let Some(length) = track.length_samples {
        return length;
    }
    let clip = &track.clip;
    if clip.spec.sample_rate == 0 {
        return 0;
    }
    let frames = clip.frames() as u64;
    if clip.spec.sample_rate == sample_rate {
        frames
    } else {
        (frames * u64::from(sample_rate) + u64::from(clip.spec.sample_rate) / 2)
            / u64::from(clip.spec.sample_rate)
    }
}

/// Soft-knee threshold (`-2.5 dBFS`); below this magnitude samples pass through untouched.
pub const LIMIT_KNEE: f32 = 0.75;
/// Soft-knee ceiling (`-1.0 dBFS`, `10^(-1/20)`).
pub const LIMIT_CEILING: f32 = 0.891_250_9;
/// Width of the tanh soft-knee transition band.
pub const LIMIT_RANGE: f32 = LIMIT_CEILING - LIMIT_KNEE;

/// Single-pass `-1 dBFS` soft-knee limiter applied only on the master output bus.
///
/// Non-finite samples collapse to `0`; `|x| <= KNEE` is untouched; above the knee
/// a `tanh` curve asymptotically approaches (and is capped at) `CEILING`.
pub fn soft_limit_sample(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let a = x.abs();
    if a <= LIMIT_KNEE {
        return x;
    }
    let shaped = LIMIT_KNEE + LIMIT_RANGE * ((a - LIMIT_KNEE) / LIMIT_RANGE).tanh();
    x.signum() * shaped.min(LIMIT_CEILING)
}

/// Mix `tracks` into `total_samples` interleaved frames, clamped to `[-1, 1]`.
pub fn mix_tracks(
    total_samples: usize,
    channels: u16,
    sample_rate: u32,
    tracks: &[MixTrack],
) -> Vec<f32> {
    let mut out = mix_tracks_bus_unclamped(total_samples, channels, sample_rate, tracks);
    for sample in &mut out {
        *sample = sample.clamp(-1.0, 1.0);
    }
    out
}

/// Internal bus accumulator without hard clipping (used by `mix_audio_plan` so
/// per-bus peaks survive for ducking and a single master soft-knee pass).
fn mix_tracks_bus_unclamped(
    total_samples: usize,
    channels: u16,
    sample_rate: u32,
    tracks: &[MixTrack],
) -> Vec<f32> {
    let channels = channels.max(1);
    let channel_count = usize::from(channels);
    let mut out = vec![0.0f32; total_samples * channel_count];
    if sample_rate == 0 {
        return out;
    }

    for track in tracks {
        let clip = &track.clip;
        let clip_frames = clip.frames();
        if clip_frames == 0 || clip.spec.sample_rate == 0 {
            continue;
        }
        let clip_rate = clip.spec.sample_rate;
        let total_track_frames = track_output_frames(track, sample_rate);
        if total_track_frames == 0 {
            continue;
        }

        for i in 0..total_track_frames {
            let out_frame = track.start_sample + i;
            if out_frame >= total_samples as u64 {
                break;
            }

            let src_frame = if clip_rate == sample_rate {
                i
            } else {
                i * u64::from(clip_rate) / u64::from(sample_rate)
            };
            let src_frame = if track.length_samples.is_some() && track.loop_wrap {
                // Looping: wrap around the clip.
                (src_frame % clip_frames as u64) as usize
            } else if src_frame >= clip_frames as u64 {
                break;
            } else {
                src_frame as usize
            };

            let mut gain = track.gain;
            if track.fade_in_samples > 0 && i < u64::from(track.fade_in_samples) {
                gain *= i as f32 / track.fade_in_samples as f32;
            }
            if track.fade_out_samples > 0 {
                let remaining = total_track_frames - i;
                if remaining <= u64::from(track.fade_out_samples) {
                    gain *= remaining as f32 / track.fade_out_samples as f32;
                }
            }

            let base = out_frame as usize * channel_count;
            for channel in 0..channel_count {
                out[base + channel] += clip_sample(clip, src_frame, channel, channel_count) * gain;
            }
        }
    }

    out
}

// ---------------------------------------------------------------------------
// mix-wav plan
// ---------------------------------------------------------------------------

fn one() -> f32 {
    1.0
}

fn default_sample_rate() -> u32 {
    DEFAULT_SAMPLE_RATE
}

fn default_channels() -> u16 {
    DEFAULT_CHANNELS
}

fn default_fps() -> u32 {
    DEFAULT_FPS
}

/// One BGM cue of a [`MixAudioPlan`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BgmCue {
    pub path: String,
    #[serde(default, alias = "start_sec")]
    pub start_sec: f64,
    /// `0` plays the whole clip (or the full `totalFrames` when looping).
    #[serde(default, alias = "duration_sec")]
    pub duration_sec: f64,
    #[serde(default = "one")]
    pub volume: f32,
    #[serde(default, alias = "fade_in_sec")]
    pub fade_in_sec: f32,
    #[serde(default, alias = "fade_out_sec")]
    pub fade_out_sec: f32,
    #[serde(default, rename = "loop")]
    pub looped: bool,
}

/// One SE / voice cue of a [`MixAudioPlan`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCue {
    pub path: String,
    #[serde(default, alias = "at_sec")]
    pub at_sec: f64,
    #[serde(default = "one")]
    pub volume: f32,
}

/// `mix-wav` request (mirrors `MixAudioPlanRequest` in `src/common/rustTypes.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixAudioPlan {
    #[serde(default = "default_sample_rate", alias = "sample_rate")]
    pub sample_rate: u32,
    #[serde(default = "default_channels")]
    pub channels: u16,
    #[serde(default, alias = "total_frames")]
    pub total_frames: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default)]
    pub bgm: Vec<BgmCue>,
    #[serde(default)]
    pub se: Vec<AudioCue>,
    #[serde(default)]
    pub voice: Vec<AudioCue>,
    #[serde(default, alias = "out_path")]
    pub out_path: String,
}

impl Default for MixAudioPlan {
    fn default() -> Self {
        Self {
            sample_rate: DEFAULT_SAMPLE_RATE,
            channels: DEFAULT_CHANNELS,
            total_frames: 0,
            fps: DEFAULT_FPS,
            bgm: Vec::new(),
            se: Vec::new(),
            voice: Vec::new(),
            out_path: String::new(),
        }
    }
}

impl MixAudioPlan {
    /// Total output frames requested by `totalFrames` / `fps`.
    pub fn requested_samples(&self) -> usize {
        if self.total_frames == 0 || self.fps == 0 {
            return 0;
        }
        (u64::from(self.total_frames) * u64::from(self.sample_rate) / u64::from(self.fps)) as usize
    }
}

/// Result of a `mix-wav` run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixReport {
    #[serde(alias = "out_path")]
    pub out_path: String,
    #[serde(alias = "sample_rate")]
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: usize,
    #[serde(alias = "duration_sec")]
    pub duration_sec: f64,
    #[serde(alias = "bgm_tracks")]
    pub bgm_tracks: usize,
    #[serde(alias = "se_tracks")]
    pub se_tracks: usize,
    #[serde(alias = "voice_tracks")]
    pub voice_tracks: usize,
    pub warnings: Vec<String>,
    /// Source paths of cues that failed to decode/load and were skipped.
    #[serde(default)]
    pub failed_cues: Vec<String>,
    /// Number of cues dropped because they could not be loaded.
    #[serde(default, alias = "dropped_cue_count")]
    pub dropped_cue_count: usize,
    pub bytes: usize,
}

fn load_clip(
    path: &str,
    warnings: &mut Vec<String>,
    failed_cues: &mut Vec<String>,
) -> Option<AudioClip> {
    match AudioClip::from_wav_file(path) {
        Ok(clip) => Some(clip),
        Err(error) => {
            warnings.push(format!("skipping {path}: {}", error.message()));
            failed_cues.push(path.to_string());
            None
        }
    }
}

/// Mix a [`MixAudioPlan`] and write the result as a 16-bit PCM WAV.
///
/// `out_path` overrides `plan.out_path` when provided. Missing or undecodable
/// clips are skipped with a warning instead of failing the whole mix.
pub fn mix_audio_plan(plan: &MixAudioPlan, out_path: Option<&str>) -> Result<MixReport> {
    if plan.sample_rate == 0 {
        return Err(BandoriError::invalid_argument(
            "mix plan sampleRate must be >= 1",
        ));
    }
    let out_path = out_path
        .map(|p| p.to_string())
        .unwrap_or_else(|| plan.out_path.clone());
    if out_path.is_empty() {
        return Err(BandoriError::invalid_argument(
            "mix plan requires an outPath",
        ));
    }

    let sample_rate = plan.sample_rate;
    let channels = plan.channels.max(1);
    let mut warnings: Vec<String> = Vec::new();
    let mut failed_cues: Vec<String> = Vec::new();

    let mut bgm_tracks: Vec<MixTrack> = Vec::new();
    let mut se_tracks: Vec<MixTrack> = Vec::new();
    let mut voice_tracks: Vec<MixTrack> = Vec::new();
    let mut voice_spans: Vec<(u64, u64)> = Vec::new();

    let to_samples = |sec: f64| -> u64 {
        if !sec.is_finite() || sec <= 0.0 {
            0
        } else {
            (sec * f64::from(sample_rate)).round() as u64
        }
    };

    for cue in &plan.bgm {
        let Some(clip) = load_clip(&cue.path, &mut warnings, &mut failed_cues) else {
            continue;
        };
        let start = to_samples(cue.start_sec);
        let clip_frames = clip.frames() as u64;
        let mut length = to_samples(cue.duration_sec);
        if length == 0 {
            length = clip_frames;
        }
        bgm_tracks.push(MixTrack {
            clip,
            start_sample: start,
            gain: cue.volume * ACF_BGM_GAIN,
            fade_in_samples: to_samples(f64::from(cue.fade_in_sec)) as u32,
            fade_out_samples: to_samples(f64::from(cue.fade_out_sec)) as u32,
            // Always bound the span to `length`: loop_wrap decides whether a short
            // source repeats to fill the span; a long source is trimmed to span end.
            length_samples: if length > 0 { Some(length) } else { None },
            loop_wrap: cue.looped,
        });
    }

    for cue in &plan.se {
        let Some(clip) = load_clip(&cue.path, &mut warnings, &mut failed_cues) else {
            continue;
        };
        se_tracks.push(MixTrack {
            clip,
            start_sample: to_samples(cue.at_sec),
            gain: cue.volume * ACF_SE_GAIN,
            fade_in_samples: 0,
            fade_out_samples: 0,
            length_samples: None,
            loop_wrap: false,
        });
    }

    for cue in &plan.voice {
        let Some(clip) = load_clip(&cue.path, &mut warnings, &mut failed_cues) else {
            continue;
        };
        let start = to_samples(cue.at_sec);
        let length = (clip.frames() as u64) * u64::from(sample_rate) / u64::from(clip.spec.sample_rate.max(1));
        voice_spans.push((start, start + length));
        voice_tracks.push(MixTrack {
            clip,
            start_sample: start,
            gain: cue.volume * ACF_VOICE_GAIN,
            fade_in_samples: 0,
            fade_out_samples: 0,
            length_samples: None,
            loop_wrap: false,
        });
    }

    // Total length: the explicit `totalFrames`, or the furthest cue end.
    let mut total_samples = plan.requested_samples();
    if total_samples == 0 {
        let mut furthest = 0u64;
        for track in bgm_tracks.iter().chain(&se_tracks).chain(&voice_tracks) {
            let end = track.start_sample + track_output_frames(track, sample_rate);
            furthest = furthest.max(end);
        }
        total_samples = furthest as usize;
    }
    if total_samples == 0 {
        return Err(BandoriError::invalid_argument(
            "mix plan has no frames and no cues",
        ));
    }

    let mut bgm_buf = mix_tracks_bus_unclamped(total_samples, channels, sample_rate, &bgm_tracks);
    let mut se_buf = mix_tracks_bus_unclamped(total_samples, channels, sample_rate, &se_tracks);
    let voice_buf = mix_tracks_bus_unclamped(total_samples, channels, sample_rate, &voice_tracks);

    if !voice_spans.is_empty() {
        let bgm_duck = compute_duck_envelope(
            total_samples,
            sample_rate,
            &voice_spans,
            BGM_DUCK_GAIN,
            DuckCurve::SquareReverse,
        );
        apply_duck_envelope(&mut bgm_buf, channels, &bgm_duck);
        let se_duck = compute_duck_envelope(
            total_samples,
            sample_rate,
            &voice_spans,
            SE_DUCK_GAIN,
            DuckCurve::Linear,
        );
        apply_duck_envelope(&mut se_buf, channels, &se_duck);
    }

    let mut mixed = vec![0.0f32; total_samples * usize::from(channels)];
    for (index, slot) in mixed.iter_mut().enumerate() {
        let value = bgm_buf[index] + se_buf[index] + voice_buf[index];
        *slot = soft_limit_sample(value);
    }

    let spec = WavSpec {
        sample_rate,
        channels,
    };
    let bytes = write_wav_file(&out_path, spec, &mixed)?;

    Ok(MixReport {
        out_path,
        sample_rate,
        channels,
        samples: total_samples,
        duration_sec: total_samples as f64 / f64::from(sample_rate),
        bgm_tracks: bgm_tracks.len(),
        se_tracks: se_tracks.len(),
        voice_tracks: voice_tracks.len(),
        warnings,
        dropped_cue_count: failed_cues.len(),
        failed_cues,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wav::write_wav_file;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("bandori-audio-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn clip(frames: usize, channels: u16, sample_rate: u32, value: f32) -> AudioClip {
        AudioClip {
            spec: WavSpec {
                sample_rate,
                channels,
            },
            samples: vec![value; frames * usize::from(channels)],
        }
    }

    #[test]
    fn a_single_track_is_copied_verbatim() {
        let track = MixTrack::new(clip(4, 1, 48_000, 0.5));
        let mixed = mix_tracks(4, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![0.5, 0.5, 0.5, 0.5]);
    }

    #[test]
    fn tracks_sum_and_clamp_to_full_scale() {
        let a = MixTrack::new(clip(2, 1, 48_000, 0.8));
        let b = MixTrack::new(clip(2, 1, 48_000, 0.8));
        let mixed = mix_tracks(2, 1, 48_000, &[a, b]);
        assert_eq!(mixed, vec![1.0, 1.0]);
    }

    #[test]
    fn start_offset_places_the_clip_on_the_timeline() {
        let mut track = MixTrack::new(clip(2, 1, 48_000, 0.5));
        track.start_sample = 2;
        let mixed = mix_tracks(5, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![0.0, 0.0, 0.5, 0.5, 0.0]);
    }

    #[test]
    fn mono_clips_replicate_across_the_stereo_field() {
        let track = MixTrack::new(clip(2, 1, 48_000, 0.25));
        let mixed = mix_tracks(2, 2, 48_000, &[track]);
        assert_eq!(mixed, vec![0.25, 0.25, 0.25, 0.25]);
    }

    #[test]
    fn stereo_clips_downmix_by_channel_index() {
        let stereo = AudioClip {
            spec: WavSpec {
                sample_rate: 48_000,
                channels: 2,
            },
            samples: vec![0.5, -0.5],
        };
        let mixed = mix_tracks(1, 1, 48_000, &[MixTrack::new(stereo)]);
        assert_eq!(mixed, vec![0.5]);
    }

    #[test]
    fn linear_resampling_maps_44k_clips_onto_the_48k_timeline() {
        let clip = clip(44_100, 1, 44_100, 0.5);
        let track = MixTrack::new(clip);
        let mixed = mix_tracks(48_000, 1, 48_000, &[track]);
        assert_eq!(mixed.len(), 48_000);
        assert!(mixed.iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }

    #[test]
    fn fade_in_and_fade_out_are_linear_ramps() {
        let mut track = MixTrack::new(clip(4, 1, 48_000, 1.0));
        track.fade_in_samples = 4;
        let mixed = mix_tracks(4, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![0.0, 0.25, 0.5, 0.75]);

        let mut track = MixTrack::new(clip(4, 1, 48_000, 1.0));
        track.fade_out_samples = 4;
        let mixed = mix_tracks(4, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![1.0, 0.75, 0.5, 0.25]);
    }

    #[test]
    fn looping_tracks_repeat_until_length_samples() {
        let mut track = MixTrack::new(clip(2, 1, 48_000, 1.0));
        track.length_samples = Some(5);
        let mixed = mix_tracks(5, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![1.0; 5]);
    }

    #[test]
    fn gain_scales_the_track() {
        let mut track = MixTrack::new(clip(2, 1, 48_000, 1.0));
        track.gain = 0.25;
        let mixed = mix_tracks(2, 1, 48_000, &[track]);
        assert_eq!(mixed, vec![0.25, 0.25]);
    }

    #[test]
    fn empty_tracks_produce_silence() {
        let mixed = mix_tracks(3, 2, 48_000, &[]);
        assert_eq!(mixed.len(), 6);
        assert!(mixed.iter().all(|v| *v == 0.0));
        // A zero sample rate is a no-op instead of a divide-by-zero.
        let mixed = mix_tracks(2, 1, 0, &[MixTrack::new(clip(2, 1, 48_000, 1.0))]);
        assert_eq!(mixed, vec![0.0, 0.0]);
    }

    #[test]
    fn mix_plan_mixes_bgm_se_and_voice_with_ducking() {
        let dir = temp_dir("plan");
        let bgm_path = dir.join("bgm.wav").to_string_lossy().to_string();
        let voice_path = dir.join("voice.wav").to_string_lossy().to_string();
        let out_path = dir.join("mix.wav").to_string_lossy().to_string();

        write_wav_file(
            &bgm_path,
            WavSpec {
                sample_rate: 48_000,
                channels: 1,
            },
            &vec![0.5f32; 48_000],
        )
        .unwrap();
        write_wav_file(
            &voice_path,
            WavSpec {
                sample_rate: 48_000,
                channels: 1,
            },
            &vec![0.5f32; 24_000],
        )
        .unwrap();

        let plan = MixAudioPlan {
            sample_rate: 48_000,
            channels: 2,
            total_frames: 30,
            fps: 30,
            bgm: vec![BgmCue {
                path: bgm_path.clone(),
                start_sec: 0.0,
                duration_sec: 1.0,
                volume: 1.0,
                fade_in_sec: 0.0,
                fade_out_sec: 0.0,
                looped: false,
            }],
            se: vec![],
            voice: vec![AudioCue {
                path: voice_path.clone(),
                at_sec: 0.0,
                volume: 1.0,
            }],
            out_path: out_path.clone(),
        };

        let report = mix_audio_plan(&plan, None).unwrap();
        assert_eq!(report.sample_rate, 48_000);
        assert_eq!(report.channels, 2);
        assert_eq!(report.samples, 48_000);
        assert_eq!(report.bgm_tracks, 1);
        assert_eq!(report.voice_tracks, 1);
        assert!(report.warnings.is_empty());
        assert!(report.bytes > 44);

        let decoded = read_wav_file(&out_path).unwrap();
        assert_eq!(decoded.spec.channels, 2);
        assert_eq!(decoded.samples.len(), 48_000 * 2);
        // Voice present -> the BGM bus is ducked to 0.65 for the first half.
        let first_half = &decoded.samples[..48_000];
        assert!(first_half.iter().any(|v| v.abs() > 0.1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_clips_are_skipped_with_a_warning() {
        let dir = temp_dir("missing");
        let out_path = dir.join("mix.wav").to_string_lossy().to_string();
        let bgm_path = dir.join("bgm.wav").to_string_lossy().to_string();
        write_wav_file(
            &bgm_path,
            WavSpec {
                sample_rate: 48_000,
                channels: 1,
            },
            &vec![0.25f32; 4_800],
        )
        .unwrap();

        let plan = MixAudioPlan {
            sample_rate: 48_000,
            channels: 2,
            total_frames: 30,
            fps: 30,
            bgm: vec![BgmCue {
                path: bgm_path,
                start_sec: 0.0,
                duration_sec: 0.0,
                volume: 1.0,
                fade_in_sec: 0.0,
                fade_out_sec: 0.0,
                looped: false,
            }],
            se: vec![AudioCue {
                path: dir.join("nope.wav").to_string_lossy().to_string(),
                at_sec: 0.0,
                volume: 1.0,
            }],
            voice: vec![],
            out_path: out_path.clone(),
        };
        let report = mix_audio_plan(&plan, None).unwrap();
        assert_eq!(report.se_tracks, 0);
        assert_eq!(report.warnings.len(), 1);
        assert!(report.warnings[0].contains("nope.wav"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_plan_without_frames_or_cues_is_rejected() {
        let plan = MixAudioPlan::default();
        assert!(mix_audio_plan(&plan, None).is_err());
        let plan = MixAudioPlan {
            out_path: "/tmp/x.wav".to_string(),
            ..MixAudioPlan::default()
        };
        assert!(mix_audio_plan(&plan, None).is_err());
        let plan = MixAudioPlan {
            sample_rate: 0,
            ..MixAudioPlan::default()
        };
        assert!(mix_audio_plan(&plan, Some("/tmp/x.wav")).is_err());
    }

    #[test]
    fn plan_json_accepts_the_typescript_field_names() {
        let json = r#"{
            "sampleRate": 48000,
            "channels": 2,
            "totalFrames": 300,
            "fps": 30,
            "bgm": [{"path":"a.wav","startSec":0,"durationSec":10,"volume":0.35,"fadeInSec":0.5,"fadeOutSec":1,"loop":true}],
            "se": [{"path":"b.wav","atSec":1.5,"volume":0.8}],
            "voice": [{"path":"c.wav","atSec":0.5,"volume":1}],
            "outPath": "out.wav"
        }"#;
        let plan: MixAudioPlan = serde_json::from_str(json).unwrap();
        assert_eq!(plan.sample_rate, 48_000);
        assert_eq!(plan.channels, 2);
        assert_eq!(plan.total_frames, 300);
        assert_eq!(plan.fps, 30);
        assert_eq!(plan.bgm.len(), 1);
        assert!(plan.bgm[0].looped);
        assert_eq!(plan.bgm[0].volume, 0.35);
        assert_eq!(plan.se.len(), 1);
        assert_eq!(plan.voice.len(), 1);
        assert_eq!(plan.out_path, "out.wav");
        assert_eq!(plan.requested_samples(), 480_000);
    }

    #[test]
    fn report_serialises_camel_case() {
        let report = MixReport {
            out_path: "x.wav".to_string(),
            sample_rate: 48_000,
            channels: 2,
            samples: 4800,
            duration_sec: 0.1,
            bgm_tracks: 1,
            se_tracks: 0,
            voice_tracks: 0,
            warnings: vec![],
            failed_cues: vec![],
            dropped_cue_count: 0,
            bytes: 1234,
        };
        let json = serde_json::to_string(&report).unwrap();
        assert!(json.contains("\"sampleRate\":48000"), "{json}");
        assert!(json.contains("\"durationSec\":0.1"), "{json}");
        assert!(json.contains("\"bgmTracks\":1"), "{json}");
        assert!(json.contains("\"failedCues\":[]"), "{json}");
        assert!(json.contains("\"droppedCueCount\":0"), "{json}");
    }

    #[test]
    fn soft_limit_sample_numeric_contract() {
        assert_eq!(soft_limit_sample(0.5), 0.5);
        assert_eq!(soft_limit_sample(-0.75), -0.75);
        assert_eq!(soft_limit_sample(0.75), 0.75);
        assert_eq!(soft_limit_sample(f32::NAN), 0.0);
        assert_eq!(soft_limit_sample(f32::INFINITY), 0.0);
        assert_eq!(soft_limit_sample(f32::NEG_INFINITY), 0.0);
        let s15 = soft_limit_sample(1.5);
        assert!(s15 > 0.75 && s15 <= 0.891_250_9, "{s15}");
        let sn15 = soft_limit_sample(-1.5);
        assert!(sn15 >= -0.891_250_9 && sn15 < -0.75, "{sn15}");
        assert!((soft_limit_sample(1e9) - LIMIT_CEILING).abs() < 1e-5);
        assert!(soft_limit_sample(1e9) <= 0.891_251);
        assert!(soft_limit_sample(10.0) <= LIMIT_CEILING);
        assert_eq!(soft_limit_sample(-2.0), -soft_limit_sample(2.0));
    }

    #[test]
    fn mix_audio_plan_soft_limits_overlapping_full_scale_sines_once() {
        let dir = temp_dir("softlimit");
        let p1 = dir.join("tone1.wav").to_string_lossy().to_string();
        let p2 = dir.join("tone2.wav").to_string_lossy().to_string();
        let out_path = dir.join("limited.wav").to_string_lossy().to_string();

        let sr = 48_000u32;
        let samples: Vec<f32> = (0..sr / 2)
            .map(|i| {
                let t = i as f32 / sr as f32;
                (2.0 * std::f32::consts::PI * 200.0 * t).sin()
            })
            .collect();
        write_wav_file(&p1, WavSpec { sample_rate: sr, channels: 1 }, &samples).unwrap();
        write_wav_file(&p2, WavSpec { sample_rate: sr, channels: 1 }, &samples).unwrap();

        // Two in-phase 0 dBFS sines on the SE bus (gain 0.8 each) sum to ~1.6 peak,
        // which previously got hard-clamped at [-1, 1] per bus and master.
        let plan = MixAudioPlan {
            sample_rate: sr,
            channels: 2,
            total_frames: 15,
            fps: 30,
            bgm: vec![],
            se: vec![
                AudioCue { path: p1, at_sec: 0.0, volume: 1.0 },
                AudioCue { path: p2, at_sec: 0.0, volume: 1.0 },
            ],
            voice: vec![],
            out_path: out_path.clone(),
        };
        let report = mix_audio_plan(&plan, None).unwrap();
        assert!(report.warnings.is_empty());
        let decoded = read_wav_file(&out_path).unwrap();
        let max_abs = decoded.samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        assert!(max_abs <= LIMIT_CEILING + 1e-4, "master peak exceeded -1 dBFS: {max_abs}");
        // Loud content still peaks well above the knee region minimum — not squashed to silence.
        assert!(max_abs > 0.80, "unexpectedly quiet master peak: {max_abs}");
        // And soft limiter leaves rounded peaks without a run of identical +/-32767 flat-top samples.
        let full_scale_count = decoded.samples.iter().filter(|s| s.abs() >= 0.999).count();
        assert_eq!(full_scale_count, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mix_audio_plan_reports_failed_cues_and_dropped_count() {
        let dir = temp_dir("failed-cues");
        let good_path = dir.join("good.wav").to_string_lossy().to_string();
        let bad_path = dir.join("corrupt.wav").to_string_lossy().to_string();
        let missing_path = dir.join("missing.wav").to_string_lossy().to_string();
        let out_path = dir.join("mix.wav").to_string_lossy().to_string();

        write_wav_file(
            &good_path,
            WavSpec { sample_rate: 48_000, channels: 1 },
            &vec![0.3f32; 4_800],
        )
        .unwrap();
        std::fs::write(&bad_path, b"this is not a RIFF/WAVE file at all........").unwrap();

        let plan = MixAudioPlan {
            sample_rate: 48_000,
            channels: 2,
            total_frames: 30,
            fps: 30,
            bgm: vec![BgmCue {
                path: good_path,
                start_sec: 0.0,
                duration_sec: 0.1,
                volume: 1.0,
                fade_in_sec: 0.0,
                fade_out_sec: 0.0,
                looped: false,
            }],
            se: vec![AudioCue { path: bad_path.clone(), at_sec: 0.0, volume: 1.0 }],
            voice: vec![AudioCue { path: missing_path.clone(), at_sec: 0.0, volume: 1.0 }],
            out_path,
        };

        let report = mix_audio_plan(&plan, None).unwrap();
        assert_eq!(report.failed_cues.len(), 2, "{:?}", report.failed_cues);
        assert_eq!(report.dropped_cue_count, 2);
        assert!(report.failed_cues.contains(&bad_path));
        assert!(report.failed_cues.contains(&missing_path));
        assert_eq!(report.warnings.len(), 2);
        assert_eq!(report.se_tracks, 0);
        assert_eq!(report.voice_tracks, 0);
        assert_eq!(report.bgm_tracks, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bgm_span_is_trimmed_to_duration_and_overlapping_spans_sum() {
        let dir = temp_dir("span-trim");
        let a_path = dir.join("a.wav").to_string_lossy().to_string();
        let b_path = dir.join("b.wav").to_string_lossy().to_string();
        let out_path = dir.join("mix.wav").to_string_lossy().to_string();
        let sr = 48_000u32;

        // 4-second constant-level sources (longer than the 1-second span).
        write_wav_file(
            &a_path,
            WavSpec { sample_rate: sr, channels: 1 },
            &vec![0.4f32; sr as usize * 4],
        )
        .unwrap();
        write_wav_file(
            &b_path,
            WavSpec { sample_rate: sr, channels: 1 },
            &vec![0.2f32; sr as usize * 4],
        )
        .unwrap();

        let plan = MixAudioPlan {
            sample_rate: sr,
            channels: 1,
            total_frames: 90, // 3 s at 30 fps
            fps: 30,
            bgm: vec![
                BgmCue {
                    path: a_path,
                    start_sec: 0.0,
                    duration_sec: 1.2, // overlaps B by 0.2 s
                    volume: 1.0,
                    fade_in_sec: 0.0,
                    fade_out_sec: 0.0,
                    looped: true,
                },
                BgmCue {
                    path: b_path,
                    start_sec: 1.0,
                    duration_sec: 1.0, // ends at 2.0 s; after 2.0 s output must be silent
                    volume: 1.0,
                    fade_in_sec: 0.0,
                    fade_out_sec: 0.0,
                    looped: true,
                },
            ],
            se: vec![],
            voice: vec![],
            out_path: out_path.clone(),
        };
        mix_audio_plan(&plan, None).unwrap();
        let decoded = read_wav_file(&out_path).unwrap();
        let sample_at = |t: f64| -> f32 { decoded.samples[(t * sr as f64) as usize] };
        // Only A alone (0.5 s): ~0.4 * 0.75 = 0.30
        assert!((sample_at(0.5) - 0.30).abs() < 0.01, "a alone={}", sample_at(0.5));
        // Overlap (1.05 s): both summed -> ~0.30 + 0.15 = 0.45 (> either alone!)
        assert!((sample_at(1.05) - 0.45).abs() < 0.01, "overlap={}", sample_at(1.05));
        // Only B (1.5 s): ~0.15; span A trimmed at 1.2 s so A no longer plays.
        assert!((sample_at(1.5) - 0.15).abs() < 0.01, "b alone={}", sample_at(1.5));
        // After both spans end (2.5 s): silence (no 4 s clip overrun).
        assert_eq!(sample_at(2.5), 0.0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
