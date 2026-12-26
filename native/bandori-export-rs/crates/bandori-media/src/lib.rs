//! `bandori-media` — encoder probing, BT.709 filter chains, `concat-mix` and
//! `remux` argument builders for the BandoriTheater export pipeline.
//!
//! * [`encoder`] — backend / family tables, hardware encoder flags, fallback chain
//! * [`probe`] — `ffmpeg -encoders` parsing + the `OnceLock` probe cache
//! * [`filter`] — [`filter_chain_for_input`] (always `setparams` before `scale`)
//! * [`concat`] — lossless `concat-mix` and `remux` (VUI BSF + bitrate gate)
//! * [`ffmpeg`] — process + atomic `*.partial.mp4` helpers

pub mod concat;
pub mod encoder;
pub mod ffmpeg;
pub mod filter;
pub mod probe;

pub use concat::{
    ConcatMixReport, ConcatMixSpec, DEFAULT_AUDIO_BITRATE, RemuxReport, RemuxSpec,
    concat_manifest, concat_mix_args, remux_args, run_concat_mix, run_remux,
    should_force_transcode,
};
pub use encoder::{
    DEFAULT_CRF, DEFAULT_VAAPI_DEVICE, EncoderBackend, EncoderFamily, EncoderProbeResult,
    EncoderStep, backend_pixel_format, encoder_args, fallback_chain, families_for_backend,
    platform_priority,
};
pub use ffmpeg::{
    FfmpegOutput, cleanup_partial, finalize_partial, partial_path, resolve_ffmpeg_binary,
    resolve_ffmpeg_from, run_ffmpeg,
};
pub use filter::{filter_chain_for_input, normalize_pixel_format, software_filter_chain};
pub use probe::{
    cached_lp_probe_with, clear_lp_probe_cache, clear_probe_cache, parse_encoder_list,
    probe_encoders, probe_encoders_cached, probe_low_power_ffmpeg,
    probe_results_from_names, probe_trial_ffmpeg_uncached, select_working_low_power,
};

/// Crate name reported by `version`.
pub const CRATE_NAME: &str = "bandori-media";
