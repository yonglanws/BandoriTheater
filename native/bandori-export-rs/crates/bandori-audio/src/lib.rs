//! `bandori-audio` — WAV I/O, multi-track mixing, ACF ducking and the 60 Hz
//! RMS lip-sync envelope.
//!
//! * [`wav`] — RIFF/WAVE reader (PCM 16/24/32 + f32) and canonical writer
//! * [`mixer`] — [`mix_tracks`] plus the `mix-wav` plan runner
//! * [`duck`] — voice-activated BGM/SE ducking (0.65 / 0.80, clamped release)
//! * [`lipsync`] — 60 Hz RMS envelope extraction and FPS resampling

pub mod duck;
pub mod lipsync;
pub mod mixer;
pub mod wav;

pub use duck::{
    ACF_BGM_GAIN, ACF_SE_GAIN, ACF_VOICE_GAIN, BGM_DUCK_GAIN, DUCK_RELEASE_SEC, DuckCurve,
    MONO_PAN_GAIN, SE_DUCK_GAIN, apply_duck_envelope, compute_duck_envelope, release_samples,
};
pub use lipsync::{
    LIPSYNC_FLOOR, LIPSYNC_HZ, LIPSYNC_MIN_OPEN, LipSyncTrack, build_lip_sync_track, decode_s16le,
    lip_sync_from_pcm, lip_sync_from_samples, resample_to_fps, rms_envelope_60hz, shape_lipsync,
    smooth_envelope,
};
pub use mixer::{
    AudioClip, AudioCue, BgmCue, DEFAULT_CHANNELS, DEFAULT_FPS, DEFAULT_SAMPLE_RATE, LIMIT_CEILING,
    LIMIT_KNEE, LIMIT_RANGE, MixAudioPlan, MixReport, MixTrack, mix_audio_plan, mix_tracks,
    soft_limit_sample,
};
pub use wav::{
    WAV_HEADER_BYTES, WavData, WavSpec, read_wav, read_wav_file, write_wav, write_wav_file,
};

use bandori_core::Result;

/// Crate name reported by `version`.
pub const CRATE_NAME: &str = "bandori-audio";

/// Decode a WAV file and compute its lip-sync envelope at `fps`.
pub fn lip_sync_from_wav_file(path: &str, fps: u32) -> Result<Vec<f32>> {
    let data = read_wav_file(path)?;
    Ok(lip_sync_from_samples(
        &data.samples,
        data.spec.sample_rate,
        fps,
        data.spec.channels,
    ))
}

/// Compute a lip-sync envelope from in-memory `wav` or raw `s16le` PCM bytes.
pub fn lip_sync_from_bytes(bytes: &[u8], ext: &str, fps: u32) -> Result<Vec<f32>> {
    let normalized = ext.trim_start_matches('.').to_ascii_lowercase();
    match normalized.as_str() {
        "wav" => {
            let data = read_wav(bytes)?;
            Ok(lip_sync_from_samples(
                &data.samples,
                data.spec.sample_rate,
                fps,
                data.spec.channels,
            ))
        }
        "pcm" | "s16le" | "raw" => Ok(lip_sync_from_pcm(bytes, 48_000, fps, 1)),
        other => Err(bandori_core::BandoriError::invalid_argument(format!(
            "unsupported lip-sync input extension: {other} (expected wav or pcm)"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_file_lip_sync_matches_the_in_memory_pipeline() {
        let dir = std::env::temp_dir().join(format!("bandori-audio-lipsync-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tone.wav");
        let path_str = path.to_string_lossy().to_string();

        let sample_rate = 48_000u32;
        let samples: Vec<f32> = (0..sample_rate)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.6
            })
            .collect();
        write_wav_file(
            &path_str,
            WavSpec {
                sample_rate,
                channels: 1,
            },
            &samples,
        )
        .unwrap();

        let from_file = lip_sync_from_wav_file(&path_str, 30).unwrap();
        let direct = lip_sync_from_samples(&samples, sample_rate, 30, 1);
        assert_eq!(from_file.len(), 30);
        assert_eq!(from_file.len(), direct.len());
        for (a, b) in from_file.iter().zip(&direct) {
            assert!((a - b).abs() < 0.02, "{a} vs {b}");
        }
        assert!(from_file.iter().any(|v| *v > 0.3));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_wav_files_return_an_io_error() {
        let err = lip_sync_from_wav_file("/definitely/missing.wav", 30).unwrap_err();
        assert_eq!(err.code(), bandori_core::ErrorCode::Io);
    }

    #[test]
    fn pcm_lip_sync_is_normalised_to_requested_frame_rate() {
        let sample_rate = 48_000u32;
        let pcm: Vec<u8> = (0..sample_rate)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                (((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.6) * 32767.0) as i16
            })
            .flat_map(|s: i16| s.to_le_bytes())
            .collect();
        let values = lip_sync_from_pcm(&pcm, sample_rate, 30, 1);
        assert_eq!(values.len(), 30);
        assert!(values.iter().all(|v| (0.0..=1.0).contains(v)));
        assert!(values.iter().any(|v| *v > 0.3));
    }

    #[test]
    fn lip_sync_from_bytes_handles_pcm_and_rejects_unknown_extensions() {
        // 64,000 s16le bytes = 32,000 samples at 48 kHz = 2/3 s -> 20 frames at 30 fps.
        let pcm = [0u8; 64_000];
        let values = lip_sync_from_bytes(&pcm, ".pcm", 30).unwrap();
        assert_eq!(values.len(), 20);
        let err = lip_sync_from_bytes(&[0u8; 16], "ogg", 30).unwrap_err();
        assert!(err.to_string().contains("unsupported"), "{err}");
    }
}
