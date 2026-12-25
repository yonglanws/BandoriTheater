//! Encoder backends, the hardware argument builders and the fallback chain.
//!
//! Every backend's flags are the ones proven on the reference machines:
//!
//! | family        | flags                                                                 |
//! |---------------|-----------------------------------------------------------------------|
//! | QSV           | `-preset veryfast -async_depth 4 [-low_power 1] -global_quality {qp}` |
//! | VAAPI         | `-vaapi_device … [-low_power 1] -rc_mode CQP -qp {qp}`                |
//! | NVENC         | `-preset p4 -rc vbr -cq {qp} -b:v 0`                                  |
//! | AMF           | `-rc cqp -qp_i {qp} -qp_p {qp}`                                       |
//! | VideoToolbox  | `-q:v round((51 - qp) / 0.4)`                                         |
//! | software      | `libx264 veryfast …` / `libx265 medium …`                             |

use bandori_core::{Result, VideoCodec};
use serde::{Deserialize, Serialize};

/// Default CRF / QP — mirrors `RUST_EXPORT_DEFAULTS.crf`.
pub const DEFAULT_CRF: u32 = 30;

/// Default VAAPI render node.
pub const DEFAULT_VAAPI_DEVICE: &str = "/dev/dri/renderD128";

/// The backend names accepted by `BANDORI_ENCODER` / `PipeSessionOptions.encoder`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EncoderBackend {
    Auto,
    Nvidia,
    Intel,
    Amd,
    #[serde(rename = "videotoolbox")]
    VideoToolbox,
    Cpu,
}

impl Default for EncoderBackend {
    fn default() -> Self {
        EncoderBackend::Auto
    }
}

impl EncoderBackend {
    /// Parse a backend name (case-insensitive, accepts `software` for `cpu`).
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" | "" => Ok(EncoderBackend::Auto),
            "nvidia" | "nvenc" => Ok(EncoderBackend::Nvidia),
            "intel" | "qsv" | "vaapi" => Ok(EncoderBackend::Intel),
            "amd" | "amf" => Ok(EncoderBackend::Amd),
            "videotoolbox" | "vt" => Ok(EncoderBackend::VideoToolbox),
            "cpu" | "software" | "libx264" | "libx265" => Ok(EncoderBackend::Cpu),
            other => Err(bandori_core::BandoriError::invalid_argument(format!(
                "unsupported encoder backend: {other}"
            ))),
        }
    }

    /// Canonical lowercase name.
    pub const fn as_str(self) -> &'static str {
        match self {
            EncoderBackend::Auto => "auto",
            EncoderBackend::Nvidia => "nvidia",
            EncoderBackend::Intel => "intel",
            EncoderBackend::Amd => "amd",
            EncoderBackend::VideoToolbox => "videotoolbox",
            EncoderBackend::Cpu => "cpu",
        }
    }

    /// `true` for every backend that is not `auto` or `cpu`.
    pub const fn is_hardware(self) -> bool {
        matches!(
            self,
            EncoderBackend::Nvidia
                | EncoderBackend::Intel
                | EncoderBackend::Amd
                | EncoderBackend::VideoToolbox
        )
    }
}

/// Concrete encoder family behind a [`EncoderBackend`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EncoderFamily {
    Nvenc,
    Qsv,
    Vaapi,
    Amf,
    VideoToolbox,
    Software,
}

impl EncoderFamily {
    /// The TS-visible `backend` string reported by a probe result.
    pub const fn backend(self) -> EncoderBackend {
        match self {
            EncoderFamily::Nvenc => EncoderBackend::Nvidia,
            EncoderFamily::Qsv | EncoderFamily::Vaapi => EncoderBackend::Intel,
            EncoderFamily::Amf => EncoderBackend::Amd,
            EncoderFamily::VideoToolbox => EncoderBackend::VideoToolbox,
            EncoderFamily::Software => EncoderBackend::Cpu,
        }
    }

    /// `true` when the family encodes on the GPU.
    pub const fn hardware(self) -> bool {
        !matches!(self, EncoderFamily::Software)
    }

    /// `true` when the family supports the `-low_power 1` switch.
    pub const fn supports_low_power(self) -> bool {
        matches!(self, EncoderFamily::Qsv | EncoderFamily::Vaapi)
    }

    /// FFmpeg encoder name for `codec`.
    pub const fn encoder_name(self, codec: VideoCodec) -> &'static str {
        match (self, codec) {
            (EncoderFamily::Nvenc, VideoCodec::H264) => "h264_nvenc",
            (EncoderFamily::Nvenc, VideoCodec::Hevc) => "hevc_nvenc",
            (EncoderFamily::Qsv, VideoCodec::H264) => "h264_qsv",
            (EncoderFamily::Qsv, VideoCodec::Hevc) => "hevc_qsv",
            (EncoderFamily::Vaapi, VideoCodec::H264) => "h264_vaapi",
            (EncoderFamily::Vaapi, VideoCodec::Hevc) => "hevc_vaapi",
            (EncoderFamily::Amf, VideoCodec::H264) => "h264_amf",
            (EncoderFamily::Amf, VideoCodec::Hevc) => "hevc_amf",
            (EncoderFamily::VideoToolbox, VideoCodec::H264) => "h264_videotoolbox",
            (EncoderFamily::VideoToolbox, VideoCodec::Hevc) => "hevc_videotoolbox",
            (EncoderFamily::Software, VideoCodec::H264) => "libx264",
            (EncoderFamily::Software, VideoCodec::Hevc) => "libx265",
        }
    }
}

/// One row of the `probeEncoders()` result (mirrors `EncoderProbeResult`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderProbeResult {
    pub codec: VideoCodec,
    pub backend: EncoderBackend,
    /// FFmpeg encoder name, e.g. `h264_nvenc`, `hevc_qsv`, `libx264`.
    pub encoder: String,
    pub available: bool,
    pub hardware: bool,
    #[serde(alias = "low_power")]
    pub low_power: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// One step of the encoder fallback chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderStep {
    pub family: EncoderFamily,
    #[serde(alias = "low_power")]
    pub low_power: bool,
}

/// Hardware families in platform priority order.
pub fn platform_priority() -> &'static [EncoderFamily] {
    #[cfg(target_os = "macos")]
    {
        &[EncoderFamily::VideoToolbox]
    }
    #[cfg(target_os = "windows")]
    {
        &[
            EncoderFamily::Nvenc,
            EncoderFamily::Qsv,
            EncoderFamily::Amf,
        ]
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        &[
            EncoderFamily::Nvenc,
            EncoderFamily::Vaapi,
            EncoderFamily::Qsv,
        ]
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        &[]
    }
}

/// Hardware families for an explicit backend (empty for `auto` / `cpu`).
pub fn families_for_backend(backend: EncoderBackend) -> Vec<EncoderFamily> {
    match backend {
        EncoderBackend::Auto => platform_priority().to_vec(),
        EncoderBackend::Nvidia => vec![EncoderFamily::Nvenc],
        EncoderBackend::Intel => {
            let priority = platform_priority();
            let mut out: Vec<EncoderFamily> = priority
                .iter()
                .copied()
                .filter(|f| matches!(f, EncoderFamily::Qsv | EncoderFamily::Vaapi))
                .collect();
            if out.is_empty() {
                out = vec![EncoderFamily::Qsv, EncoderFamily::Vaapi];
            }
            out
        }
        EncoderBackend::Amd => vec![EncoderFamily::Amf],
        EncoderBackend::VideoToolbox => vec![EncoderFamily::VideoToolbox],
        EncoderBackend::Cpu => Vec::new(),
    }
}

/// Fallback chain: `lp -> non-lp -> software` (hardware only), `software` only
/// for the CPU backend.
pub fn fallback_chain(backend: EncoderBackend, low_power: bool) -> Vec<EncoderStep> {
    let mut steps: Vec<EncoderStep> = Vec::new();
    for family in families_for_backend(backend) {
        if low_power && family.supports_low_power() {
            steps.push(EncoderStep {
                family,
                low_power: true,
            });
        }
        steps.push(EncoderStep {
            family,
            low_power: false,
        });
    }
    steps.push(EncoderStep {
        family: EncoderFamily::Software,
        low_power: false,
    });
    steps
}

/// Target pixel format fed to the encoder family.
pub const fn backend_pixel_format(family: EncoderFamily) -> &'static str {
    match family {
        EncoderFamily::Qsv | EncoderFamily::Vaapi | EncoderFamily::Amf => "nv12",
        EncoderFamily::Nvenc | EncoderFamily::VideoToolbox | EncoderFamily::Software => "yuv420p",
    }
}

/// FFmpeg encoder arguments (`-c:v …` and every codec-specific flag).
pub fn encoder_args(
    family: EncoderFamily,
    codec: VideoCodec,
    crf: u32,
    low_power: bool,
    vaapi_device: &str,
) -> Vec<String> {
    let encoder = family.encoder_name(codec);
    let mut args: Vec<String> = Vec::new();
    let mut push = |values: &[&str]| args.extend(values.iter().map(|v| v.to_string()));

    if family == EncoderFamily::Vaapi {
        push(&["-vaapi_device", vaapi_device]);
    }

    push(&["-c:v", encoder]);

    match family {
        EncoderFamily::Qsv => {
            push(&["-preset", "veryfast", "-async_depth", "4"]);
            if low_power {
                push(&["-low_power", "1"]);
            }
            push(&["-global_quality", &crf.to_string()]);
        }
        EncoderFamily::Vaapi => {
            if low_power {
                push(&["-low_power", "1"]);
            }
            push(&["-rc_mode", "CQP", "-qp", &crf.to_string()]);
        }
        EncoderFamily::Nvenc => {
            push(&["-preset", "p4", "-rc", "vbr", "-cq", &crf.to_string(), "-b:v", "0"]);
        }
        EncoderFamily::Amf => {
            push(&[
                "-rc",
                "cqp",
                "-qp_i",
                &crf.to_string(),
                "-qp_p",
                &crf.to_string(),
            ]);
        }
        EncoderFamily::VideoToolbox => {
            // `-q:v` is 1..100 and inverted relative to CRF.
            let q = ((51f64 - f64::from(crf.min(51))) / 0.4).round().clamp(1.0, 100.0) as i64;
            push(&["-q:v", &q.to_string()]);
        }
        EncoderFamily::Software => match codec {
            VideoCodec::H264 => {
                push(&[
                    "-preset",
                    "veryfast",
                    "-crf",
                    &crf.to_string(),
                    "-x264-params",
                    "aq-mode=3:deblock=2,2:rc-lookahead=20",
                ]);
            }
            VideoCodec::Hevc => {
                push(&[
                    "-preset",
                    "medium",
                    "-crf",
                    &crf.to_string(),
                    "-x265-params",
                    "log-level=error",
                    "-tag:v",
                    "hvc1",
                ]);
            }
        },
    }

    // HEVC always needs the `hvc1` tag for Apple players.
    if codec == VideoCodec::Hevc && family != EncoderFamily::Software {
        push(&["-tag:v", "hvc1"]);
    }

    args
}

#[cfg(test)]
mod tests {
    use super::*;

    fn joined(args: &[String]) -> String {
        args.join(" ")
    }

    #[test]
    fn backend_parsing_is_case_insensitive_with_aliases() {
        assert_eq!(EncoderBackend::parse("AUTO").unwrap(), EncoderBackend::Auto);
        assert_eq!(EncoderBackend::parse("").unwrap(), EncoderBackend::Auto);
        assert_eq!(EncoderBackend::parse("nvenc").unwrap(), EncoderBackend::Nvidia);
        assert_eq!(EncoderBackend::parse("qsv").unwrap(), EncoderBackend::Intel);
        assert_eq!(EncoderBackend::parse("vaapi").unwrap(), EncoderBackend::Intel);
        assert_eq!(EncoderBackend::parse("amf").unwrap(), EncoderBackend::Amd);
        assert_eq!(
            EncoderBackend::parse("videotoolbox").unwrap(),
            EncoderBackend::VideoToolbox
        );
        assert_eq!(EncoderBackend::parse("software").unwrap(), EncoderBackend::Cpu);
        assert!(EncoderBackend::parse("vulkan").is_err());
    }

    #[test]
    fn backend_names_round_trip_through_serde() {
        let json = serde_json::to_string(&EncoderBackend::VideoToolbox).unwrap();
        assert_eq!(json, "\"videotoolbox\"");
        assert_eq!(
            serde_json::from_str::<EncoderBackend>("\"cpu\"").unwrap(),
            EncoderBackend::Cpu
        );
        assert_eq!(EncoderBackend::default(), EncoderBackend::Auto);
        assert!(EncoderBackend::Nvidia.is_hardware());
        assert!(!EncoderBackend::Cpu.is_hardware());
        assert!(!EncoderBackend::Auto.is_hardware());
    }

    #[test]
    fn encoder_names_cover_every_codec() {
        assert_eq!(EncoderFamily::Nvenc.encoder_name(VideoCodec::H264), "h264_nvenc");
        assert_eq!(EncoderFamily::Nvenc.encoder_name(VideoCodec::Hevc), "hevc_nvenc");
        assert_eq!(EncoderFamily::Qsv.encoder_name(VideoCodec::H264), "h264_qsv");
        assert_eq!(EncoderFamily::Vaapi.encoder_name(VideoCodec::Hevc), "hevc_vaapi");
        assert_eq!(EncoderFamily::Amf.encoder_name(VideoCodec::H264), "h264_amf");
        assert_eq!(
            EncoderFamily::VideoToolbox.encoder_name(VideoCodec::H264),
            "h264_videotoolbox"
        );
        assert_eq!(EncoderFamily::Software.encoder_name(VideoCodec::H264), "libx264");
        assert_eq!(EncoderFamily::Software.encoder_name(VideoCodec::Hevc), "libx265");
    }

    #[test]
    fn family_to_backend_mapping_matches_the_ts_union() {
        assert_eq!(EncoderFamily::Nvenc.backend(), EncoderBackend::Nvidia);
        assert_eq!(EncoderFamily::Qsv.backend(), EncoderBackend::Intel);
        assert_eq!(EncoderFamily::Vaapi.backend(), EncoderBackend::Intel);
        assert_eq!(EncoderFamily::Amf.backend(), EncoderBackend::Amd);
        assert_eq!(
            EncoderFamily::VideoToolbox.backend(),
            EncoderBackend::VideoToolbox
        );
        assert_eq!(EncoderFamily::Software.backend(), EncoderBackend::Cpu);
        assert!(!EncoderFamily::Software.hardware());
    }

    #[test]
    fn qsv_uses_veryfast_and_async_depth_4() {
        let args = joined(&encoder_args(
            EncoderFamily::Qsv,
            VideoCodec::H264,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert_eq!(
            args,
            "-c:v h264_qsv -preset veryfast -async_depth 4 -global_quality 30"
        );
    }

    #[test]
    fn qsv_low_power_adds_the_flag_before_global_quality() {
        let args = joined(&encoder_args(
            EncoderFamily::Qsv,
            VideoCodec::Hevc,
            27,
            true,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert!(args.contains("-low_power 1"));
        assert!(args.contains("-global_quality 27"));
        assert!(args.ends_with("-tag:v hvc1"));
        assert!(args.find("-low_power").unwrap() < args.find("-global_quality").unwrap());
    }

    #[test]
    fn vaapi_sets_device_rc_mode_and_qp() {
        let args = joined(&encoder_args(
            EncoderFamily::Vaapi,
            VideoCodec::H264,
            30,
            true,
            "/dev/dri/renderD129",
        ));
        assert!(args.starts_with("-vaapi_device /dev/dri/renderD129 -c:v h264_vaapi"));
        assert!(args.contains("-low_power 1"));
        assert!(args.contains("-rc_mode CQP -qp 30"));
        assert!(!args.contains("-tag:v"));
    }

    #[test]
    fn nvenc_uses_p4_vbr_cq_and_zero_bitrate() {
        let args = joined(&encoder_args(
            EncoderFamily::Nvenc,
            VideoCodec::H264,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert_eq!(args, "-c:v h264_nvenc -preset p4 -rc vbr -cq 30 -b:v 0");
    }

    #[test]
    fn amf_uses_cqp_for_both_p_and_i_frames() {
        let args = joined(&encoder_args(
            EncoderFamily::Amf,
            VideoCodec::H264,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert_eq!(args, "-c:v h264_amf -rc cqp -qp_i 30 -qp_p 30");
    }

    #[test]
    fn videotoolbox_inverts_crf_into_a_quality_score() {
        let args = joined(&encoder_args(
            EncoderFamily::VideoToolbox,
            VideoCodec::H264,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        // round((51 - 30) / 0.4) = 52 (53 due to float rounding of 52.5 -> 53)
        assert!(args.starts_with("-c:v h264_videotoolbox -q:v "), "{args}");
        let q: i64 = args
            .split_whitespace()
            .last()
            .unwrap()
            .parse()
            .expect("numeric -q:v");
        assert!((52..=53).contains(&q), "unexpected quality {q}");
    }

    #[test]
    fn software_h264_uses_veryfast_with_the_x264_tuning() {
        let args = joined(&encoder_args(
            EncoderFamily::Software,
            VideoCodec::H264,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert_eq!(
            args,
            "-c:v libx264 -preset veryfast -crf 30 -x264-params aq-mode=3:deblock=2,2:rc-lookahead=20"
        );
    }

    #[test]
    fn software_hevc_uses_medium_and_the_hvc1_tag() {
        let args = joined(&encoder_args(
            EncoderFamily::Software,
            VideoCodec::Hevc,
            30,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert_eq!(
            args,
            "-c:v libx265 -preset medium -crf 30 -x265-params log-level=error -tag:v hvc1"
        );
    }

    #[test]
    fn default_crf_is_30() {
        assert_eq!(DEFAULT_CRF, 30);
        let args = joined(&encoder_args(
            EncoderFamily::Software,
            VideoCodec::H264,
            DEFAULT_CRF,
            false,
            DEFAULT_VAAPI_DEVICE,
        ));
        assert!(args.contains("-crf 30"));
    }

    #[test]
    fn fallback_chain_is_low_power_then_regular_then_software() {
        let chain = fallback_chain(EncoderBackend::Intel, true);
        let expected_first = if cfg!(all(unix, not(target_os = "macos"))) {
            EncoderFamily::Vaapi
        } else {
            EncoderFamily::Qsv
        };
        assert!(chain.len() >= 3);
        assert_eq!(chain[0].family, expected_first);
        assert!(chain[0].low_power);
        assert_eq!(chain[1].family, expected_first);
        assert!(!chain[1].low_power);
        assert_eq!(chain.last().unwrap().family, EncoderFamily::Software);
        // Every chain terminates in software.
        for backend in [
            EncoderBackend::Auto,
            EncoderBackend::Nvidia,
            EncoderBackend::Intel,
            EncoderBackend::Amd,
            EncoderBackend::VideoToolbox,
            EncoderBackend::Cpu,
        ] {
            let chain = fallback_chain(backend, false);
            assert_eq!(chain.last().unwrap().family, EncoderFamily::Software);
        }
        // The CPU backend only ever yields software.
        assert_eq!(fallback_chain(EncoderBackend::Cpu, true).len(), 1);
    }

    #[test]
    fn low_power_steps_are_only_emitted_for_supporting_families() {
        let chain = fallback_chain(EncoderBackend::Nvidia, true);
        assert!(chain.iter().all(|step| !step.low_power));
        assert!(EncoderFamily::Qsv.supports_low_power());
        assert!(EncoderFamily::Vaapi.supports_low_power());
        assert!(!EncoderFamily::Nvenc.supports_low_power());
    }

    #[test]
    fn pixel_formats_match_the_hardware_pipeline() {
        assert_eq!(backend_pixel_format(EncoderFamily::Qsv), "nv12");
        assert_eq!(backend_pixel_format(EncoderFamily::Vaapi), "nv12");
        assert_eq!(backend_pixel_format(EncoderFamily::Amf), "nv12");
        assert_eq!(backend_pixel_format(EncoderFamily::Nvenc), "yuv420p");
        assert_eq!(backend_pixel_format(EncoderFamily::Software), "yuv420p");
    }
}
