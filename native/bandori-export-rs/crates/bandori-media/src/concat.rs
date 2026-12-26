//! `concat-mix` and `remux` argument builders + runners.
//!
//! `concat-mix` performs a lossless `-f concat -safe 0 -c:v copy` join of the
//! per-segment MP4s, re-tags the stream with the BT.709 VUI bitstream filter
//! (retrying without the BSF when an older FFmpeg rejects it), adds `hvc1` for
//! HEVC and muxes the mixed AAC track.

use bandori_core::{
    ConcatEntry, Result, VideoCodec, build_concat_list, codec_tag_for, vui_bsf_for_codec,
};
use serde::{Deserialize, Serialize};

use crate::encoder::{EncoderFamily, encoder_args};
use crate::ffmpeg::{
    FfmpegOutput, cleanup_partial, finalize_partial, partial_path, run_ffmpeg,
};

/// Audio bitrate for the muxed AAC track.
pub const DEFAULT_AUDIO_BITRATE: &str = "192k";

/// Request accepted by `concat-mix` (mirrors the CLI `--spec` payload).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConcatMixSpec {
    pub out_path: String,
    pub fps: u32,
    #[serde(default)]
    pub segments: Vec<ConcatEntry>,
    #[serde(default, alias = "audio_path")]
    pub audio_path: Option<String>,
    #[serde(default)]
    pub codec: Option<VideoCodec>,
    #[serde(default, alias = "max_output_mbps")]
    pub max_output_mbps: Option<f64>,
    #[serde(default, alias = "audio_bitrate")]
    pub audio_bitrate: Option<String>,
    /// Explicit manifest path; defaults to `<outPath>.ffconcat`.
    #[serde(default, alias = "list_path")]
    pub list_path: Option<String>,
    /// Explicit total duration; derived from the segment frame counts when absent.
    #[serde(default, alias = "total_frames")]
    pub total_frames: Option<u32>,
}

impl ConcatMixSpec {
    /// Total frames across all segments.
    pub fn frames(&self) -> u32 {
        self.total_frames
            .unwrap_or_else(|| self.segments.iter().map(|s| s.frames).sum())
    }

    /// Exact output duration in seconds (`frames / fps`).
    pub fn duration_sec(&self) -> f64 {
        if self.fps == 0 {
            return 0.0;
        }
        f64::from(self.frames()) / f64::from(self.fps)
    }

    /// Codec of the segments (defaults to `h264`).
    pub fn codec(&self) -> VideoCodec {
        self.codec.unwrap_or(VideoCodec::H264)
    }

    /// Manifest path used for the `ffconcat` list.
    pub fn manifest_path(&self) -> String {
        self.list_path
            .clone()
            .unwrap_or_else(|| format!("{}.ffconcat", self.out_path))
    }
}

/// Render the `ffconcat version 1.0` manifest for `spec`.
pub fn concat_manifest(spec: &ConcatMixSpec) -> Result<String> {
    build_concat_list(spec.fps, &spec.segments)
}

/// Build the FFmpeg argument list for `concat-mix`.
///
/// `use_bsf == false` drops the `-bsf:v` pair (the retry path for FFmpeg
/// builds that reject the `*_metadata` VUI filter).
pub fn concat_mix_args(spec: &ConcatMixSpec, list_path: &str, use_bsf: bool) -> Vec<String> {
    let codec = spec.codec();
    let mut args: Vec<String> = Vec::new();
    let mut push = |values: &[&str]| args.extend(values.iter().map(|v| v.to_string()));

    push(&["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]);
    push(&["-f", "concat", "-safe", "0", "-i", list_path]);
    if let Some(audio) = spec.audio_path.as_deref()
        && !audio.is_empty()
    {
        push(&["-i", audio]);
    }
    push(&["-map", "0:v:0"]);
    if spec.audio_path.as_deref().is_some_and(|a| !a.is_empty()) {
        push(&["-map", "1:a:0"]);
    }
    push(&["-c:v", "copy"]);
    if use_bsf {
        push(&["-bsf:v", vui_bsf_for_codec(codec)]);
    }
    if let Some(tag) = codec_tag_for(codec) {
        push(&["-tag:v", tag]);
    }
    if spec.audio_path.as_deref().is_some_and(|a| !a.is_empty()) {
        let bitrate = spec
            .audio_bitrate
            .as_deref()
            .unwrap_or(DEFAULT_AUDIO_BITRATE);
        push(&["-c:a", "aac", "-b:a", bitrate, "-ar", "48000", "-ac", "2"]);
    }
    let duration = spec.duration_sec();
    if duration > 0.0 {
        push(&["-t", &format!("{duration:.6}")]);
    }
    push(&["-movflags", "+faststart", "-f", "mp4", &spec.out_path]);
    args
}

/// Result of a successful `concat-mix` run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConcatMixReport {
    pub out_path: String,
    pub list_path: String,
    pub segments: usize,
    pub frames: u32,
    pub duration_sec: f64,
    pub codec: VideoCodec,
    pub bsf_used: bool,
    pub bytes: u64,
}

/// Write the manifest, run FFmpeg (retrying without the VUI BSF) and rename the
/// finished `*.partial.mp4` over `out_path`.
pub fn run_concat_mix(ffmpeg_path: &str, spec: &ConcatMixSpec) -> Result<ConcatMixReport> {
    let manifest = concat_manifest(spec)?;
    let list_path = spec.manifest_path();
    if let Some(parent) = std::path::Path::new(&list_path).parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&list_path, manifest)?;

    let partial = partial_path(&spec.out_path);
    let mut partial_spec = spec.clone();
    partial_spec.out_path = partial.clone();

    let mut bsf_used = true;
    let mut output: FfmpegOutput = run_ffmpeg(ffmpeg_path, &concat_mix_args(&partial_spec, &list_path, true))?;
    if !output.success {
        // Older FFmpeg builds reject the `*_metadata` VUI filter: retry plainly.
        cleanup_partial(&partial);
        bsf_used = false;
        output = run_ffmpeg(
            ffmpeg_path,
            &concat_mix_args(&partial_spec, &list_path, false),
        )?;
    }
    if !output.success {
        cleanup_partial(&partial);
        return Err(bandori_core::BandoriError::External {
            program: ffmpeg_path.to_string(),
            code: output.code,
            stderr: output.error_summary(),
        });
    }
    finalize_partial(&partial, &spec.out_path)?;
    // Self-generated default manifest is scratch state; never delete an
    // explicit caller-supplied `list_path`.
    if spec.list_path.is_none() {
        let _ = std::fs::remove_file(&list_path);
    }

    let bytes = std::fs::metadata(&spec.out_path).map(|m| m.len()).unwrap_or(0);
    Ok(ConcatMixReport {
        out_path: spec.out_path.clone(),
        list_path,
        segments: spec.segments.len(),
        frames: spec.frames(),
        duration_sec: spec.duration_sec(),
        codec: spec.codec(),
        bsf_used,
        bytes,
    })
}

// ---------------------------------------------------------------------------
// Remux (BT.709 VUI BSF + maxOutputMbps gate)
// ---------------------------------------------------------------------------

/// Request accepted by `runRemuxAsync` / the `remux` subcommand.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemuxSpec {
    #[serde(alias = "input_path")]
    pub input_path: String,
    #[serde(alias = "out_path")]
    pub out_path: String,
    #[serde(default)]
    pub codec: Option<VideoCodec>,
    /// `0` disables the bitrate gate.
    #[serde(default, alias = "max_output_mbps")]
    pub max_output_mbps: f64,
    #[serde(default, alias = "duration_sec")]
    pub duration_sec: f64,
    /// Force a CRF transcode instead of `-c:v copy`.
    #[serde(default)]
    pub transcode: bool,
    #[serde(default)]
    pub crf: Option<u32>,
    /// Input size in bytes — feeds the bitrate gate.
    #[serde(default, alias = "input_bytes")]
    pub input_bytes: Option<u64>,
}

impl RemuxSpec {
    /// Codec of the source stream (defaults to `h264`).
    pub fn codec(&self) -> VideoCodec {
        self.codec.unwrap_or(VideoCodec::H264)
    }

    /// CRF used when a transcode is forced (default `30`).
    pub fn crf(&self) -> u32 {
        self.crf.unwrap_or(crate::encoder::DEFAULT_CRF)
    }

    /// Average bitrate of the source in megabits per second.
    pub fn actual_mbps(&self) -> f64 {
        if self.duration_sec <= 0.0 {
            return 0.0;
        }
        let bytes = self.input_bytes.unwrap_or(0) as f64;
        (bytes * 8.0) / self.duration_sec / 1_000_000.0
    }
}

/// The `maxOutputMbps` gate: only kick in for clips of at least 2 seconds and
/// when the source actually exceeds the cap.
pub fn should_force_transcode(spec: &RemuxSpec) -> bool {
    if spec.transcode {
        return true;
    }
    if spec.max_output_mbps <= 0.0 || spec.duration_sec < 2.0 {
        return false;
    }
    spec.actual_mbps() > spec.max_output_mbps
}

/// Build the `remux` argument list (`use_bsf == false` is the retry path).
pub fn remux_args(spec: &RemuxSpec, transcode: bool, use_bsf: bool) -> Vec<String> {
    let codec = spec.codec();
    let mut args: Vec<String> = Vec::new();
    let mut push = |values: &[&str]| args.extend(values.iter().map(|v| v.to_string()));

    push(&["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]);
    push(&["-i", &spec.input_path]);

    if transcode {
        let encoder = encoder_args(
            EncoderFamily::Software,
            codec,
            spec.crf(),
            false,
            crate::encoder::DEFAULT_VAAPI_DEVICE,
        );
        let encoder_refs: Vec<&str> = encoder.iter().map(String::as_str).collect();
        push(&encoder_refs);
        if spec.max_output_mbps > 0.0 {
            let kbps = (spec.max_output_mbps * 1000.0).round() as i64;
            push(&[
                "-maxrate",
                &format!("{kbps}k"),
                "-bufsize",
                &format!("{}k", kbps * 2),
            ]);
        }
        push(&["-c:a", "copy"]);
    } else {
        push(&["-c:v", "copy"]);
        if use_bsf {
            push(&["-bsf:v", vui_bsf_for_codec(codec)]);
        }
        if let Some(tag) = codec_tag_for(codec) {
            push(&["-tag:v", tag]);
        }
        push(&["-c:a", "copy"]);
    }

    push(&["-movflags", "+faststart", "-f", "mp4", &spec.out_path]);
    args
}

/// Result of a `remux` run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemuxReport {
    #[serde(alias = "out_path")]
    pub out_path: String,
    pub transcoded: bool,
    pub bsf_used: bool,
    #[serde(alias = "actual_mbps")]
    pub actual_mbps: f64,
    pub bytes: u64,
}

/// Run the remux pipeline: stream copy with the BT.709 VUI BSF, or a CRF
/// transcode when the `maxOutputMbps` gate trips.
pub fn run_remux(ffmpeg_path: &str, spec: &RemuxSpec) -> Result<RemuxReport> {
    let transcode = should_force_transcode(spec);
    let partial = partial_path(&spec.out_path);
    let mut partial_spec = spec.clone();
    partial_spec.out_path = partial.clone();

    let mut bsf_used = !transcode;
    let mut output = run_ffmpeg(ffmpeg_path, &remux_args(&partial_spec, transcode, bsf_used))?;
    if !output.success && bsf_used {
        cleanup_partial(&partial);
        bsf_used = false;
        output = run_ffmpeg(ffmpeg_path, &remux_args(&partial_spec, transcode, false))?;
    }
    if !output.success {
        cleanup_partial(&partial);
        return Err(bandori_core::BandoriError::External {
            program: ffmpeg_path.to_string(),
            code: output.code,
            stderr: output.error_summary(),
        });
    }
    finalize_partial(&partial, &spec.out_path)?;

    let bytes = std::fs::metadata(&spec.out_path).map(|m| m.len()).unwrap_or(0);
    let actual_mbps = if spec.duration_sec > 0.0 {
        (bytes as f64 * 8.0) / spec.duration_sec / 1_000_000.0
    } else {
        0.0
    };
    Ok(RemuxReport {
        out_path: spec.out_path.clone(),
        transcoded: transcode,
        bsf_used,
        actual_mbps,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> ConcatMixSpec {
        ConcatMixSpec {
            out_path: "/tmp/out.mp4".to_string(),
            fps: 30,
            segments: vec![
                ConcatEntry {
                    path: "/tmp/seg0.mp4".to_string(),
                    frames: 1920,
                },
                ConcatEntry {
                    path: "/tmp/seg1.mp4".to_string(),
                    frames: 1440,
                },
            ],
            audio_path: Some("/tmp/mix.wav".to_string()),
            codec: Some(VideoCodec::H264),
            max_output_mbps: Some(6.5),
            audio_bitrate: None,
            list_path: None,
            total_frames: None,
        }
    }

    #[test]
    fn manifest_path_defaults_to_the_output_stem() {
        assert_eq!(spec().manifest_path(), "/tmp/out.mp4.ffconcat");
    }

    #[test]
    fn concat_mix_args_are_lossless_with_vui_bsf_and_aac() {
        let args = concat_mix_args(&spec(), "/tmp/list.txt", true).join(" ");
        assert!(args.contains("-f concat -safe 0 -i /tmp/list.txt"), "{args}");
        assert!(args.contains("-i /tmp/mix.wav"), "{args}");
        assert!(args.contains("-map 0:v:0"), "{args}");
        assert!(args.contains("-map 1:a:0"), "{args}");
        assert!(args.contains("-c:v copy"), "{args}");
        assert!(args.contains("-bsf:v h264_metadata=colour_primaries=1"), "{args}");
        assert!(args.contains("-c:a aac -b:a 192k -ar 48000 -ac 2"), "{args}");
        assert!(args.contains("-t 112.000000"), "{args}");
        assert!(args.ends_with("-movflags +faststart -f mp4 /tmp/out.mp4"), "{args}");
    }

    #[test]
    fn concat_mix_retry_drops_the_bsf_and_hevc_adds_hvc1() {
        let mut s = spec();
        s.codec = Some(VideoCodec::Hevc);
        let with_bsf = concat_mix_args(&s, "/tmp/list.txt", true).join(" ");
        assert!(with_bsf.contains("-bsf:v hevc_metadata="), "{with_bsf}");
        assert!(with_bsf.contains("-tag:v hvc1"), "{with_bsf}");
        let without_bsf = concat_mix_args(&s, "/tmp/list.txt", false).join(" ");
        assert!(!without_bsf.contains("-bsf:v"), "{without_bsf}");
        assert!(without_bsf.contains("-tag:v hvc1"), "{without_bsf}");
    }

    #[test]
    fn concat_mix_without_audio_has_no_audio_mapping() {
        let mut s = spec();
        s.audio_path = None;
        let args = concat_mix_args(&s, "/tmp/list.txt", true).join(" ");
        assert!(!args.contains("-c:a"), "{args}");
        assert!(!args.contains("-map 1:a:0"), "{args}");
        assert!(args.contains("-map 0:v:0"), "{args}");
    }

    #[test]
    fn concat_manifest_matches_the_core_builder() {
        let manifest = concat_manifest(&spec()).unwrap();
        assert!(manifest.starts_with("ffconcat version 1.0\n"));
        assert!(manifest.contains("file '/tmp/seg0.mp4'"));
        assert!(manifest.contains("duration 64.000000"));
        assert!(manifest.contains("duration 112.000000"));
        assert_eq!(spec().duration_sec(), 112.0);
        assert_eq!(spec().frames(), 3360);
    }

    #[test]
    fn concat_manifest_rejects_zero_fps() {
        let mut s = spec();
        s.fps = 0;
        assert!(concat_manifest(&s).is_err());
    }

    fn remux_spec() -> RemuxSpec {
        RemuxSpec {
            input_path: "/tmp/in.mp4".to_string(),
            out_path: "/tmp/out.mp4".to_string(),
            codec: Some(VideoCodec::H264),
            max_output_mbps: 6.5,
            duration_sec: 10.0,
            transcode: false,
            crf: None,
            input_bytes: Some(1_000_000),
        }
    }

    #[test]
    fn remux_stream_copies_with_the_bt709_vui_bsf() {
        let args = remux_args(&remux_spec(), false, true).join(" ");
        assert!(args.contains("-c:v copy"), "{args}");
        assert!(args.contains("-bsf:v h264_metadata="), "{args}");
        assert!(args.contains("-c:a copy"), "{args}");
        assert!(args.ends_with("-movflags +faststart -f mp4 /tmp/out.mp4"), "{args}");
    }

    #[test]
    fn remux_transcode_uses_crf_30_by_default_and_caps_the_bitrate() {
        let args = remux_args(&remux_spec(), true, false).join(" ");
        assert!(args.contains("-c:v libx264"), "{args}");
        assert!(args.contains("-crf 30"), "{args}");
        assert!(args.contains("-maxrate 6500k -bufsize 13000k"), "{args}");
        assert!(!args.contains("-bsf:v"), "{args}");
    }

    #[test]
    fn max_output_mbps_gate_only_trips_for_long_oversized_clips() {
        let mut s = remux_spec();
        // 1 MB over 10 s = 0.8 Mbps -> under the 6.5 Mbps cap.
        assert!(!should_force_transcode(&s));
        s.input_bytes = Some(20_000_000); // 16 Mbps
        assert!(should_force_transcode(&s));
        // Clips shorter than 2 s never trip the gate.
        s.duration_sec = 1.5;
        assert!(!should_force_transcode(&s));
        // A zero cap disables the gate.
        s.duration_sec = 10.0;
        s.max_output_mbps = 0.0;
        assert!(!should_force_transcode(&s));
        // An explicit transcode request always wins.
        s.transcode = true;
        assert!(should_force_transcode(&s));
    }

    #[test]
    fn actual_mbps_is_zero_without_duration() {
        let mut s = remux_spec();
        s.duration_sec = 0.0;
        assert_eq!(s.actual_mbps(), 0.0);
        s.duration_sec = 10.0;
        s.input_bytes = Some(12_500_000);
        assert!((s.actual_mbps() - 10.0).abs() < 1e-9);
    }

    #[test]
    fn remux_of_a_missing_input_fails_with_external_error() {
        let mut s = remux_spec();
        s.input_path = "/definitely/missing/input.mp4".to_string();
        let err = run_remux("definitely-not-ffmpeg", &s).unwrap_err();
        assert_eq!(err.code(), bandori_core::ErrorCode::Spawn);
    }
}
