//! BT.709 limited-range (`tv`) colour enforcement for FFmpeg 7.0.2.
//!
//! FFmpeg 7.0.2 regressed `scale=out_color_matrix=bt709:out_range=pc` unless the
//! frame carries explicit BT.709 VUI parameters *before* the scaler runs. Every
//! filter chain produced here therefore starts with
//! [`BT709_SETPARAMS`] (`setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`)
//! and only then appends `fps`, `scale`, `format` and `setsar`.

use serde::{Deserialize, Serialize};

use crate::error::{BandoriError, Result};

/// The FFmpeg 7.0.2 `setparams` filter. MUST be emitted before any `scale=`.
pub const BT709_SETPARAMS: &str =
    "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";

/// Output stream colour tags (`-colorspace/-color_primaries/-color_trc/-color_range`).
pub const BT709_COLOR_TAG_ARGS: [&str; 8] = [
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
];

/// `h264_metadata` VUI bitstream filter arguments (full-range flag forced to 0).
pub const H264_VUI_BSF: &str =
    "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0";

/// `hevc_metadata` VUI bitstream filter arguments (full-range flag forced to 0).
pub const HEVC_VUI_BSF: &str =
    "hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0";

/// Video codec families the exporter can emit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodec {
    H264,
    Hevc,
}

impl VideoCodec {
    /// Parse `h264` / `h265` / `hevc` (case-insensitive).
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "h264" | "avc" | "avc1" => Ok(VideoCodec::H264),
            "hevc" | "h265" | "hvc1" => Ok(VideoCodec::Hevc),
            other => Err(BandoriError::invalid_argument(format!(
                "unsupported video codec: {other} (expected h264 or hevc)"
            ))),
        }
    }

    /// Canonical lowercase name (`h264` / `hevc`).
    pub const fn as_str(self) -> &'static str {
        match self {
            VideoCodec::H264 => "h264",
            VideoCodec::Hevc => "hevc",
        }
    }

    /// The `*_metadata` VUI bitstream filter for this codec.
    pub const fn vui_bsf(self) -> &'static str {
        match self {
            VideoCodec::H264 => H264_VUI_BSF,
            VideoCodec::Hevc => HEVC_VUI_BSF,
        }
    }
}

/// Output stream colour tag arguments (`-colorspace bt709 ... -color_range tv`).
pub fn color_tag_args() -> Vec<String> {
    BT709_COLOR_TAG_ARGS.iter().map(|s| s.to_string()).collect()
}

/// Input stream colour tag arguments for raw video pipes (identical values).
pub fn input_color_tag_args() -> Vec<String> {
    color_tag_args()
}

/// `-bsf:v` value for a stream copy (`-c:v copy`) of `codec`.
pub fn vui_bsf_for_codec(codec: VideoCodec) -> &'static str {
    codec.vui_bsf()
}

/// `-tag:v` value required so Apple players accept HEVC (`hvc1`, not `hev1`).
pub fn codec_tag_for(codec: VideoCodec) -> Option<&'static str> {
    match codec {
        VideoCodec::H264 => None,
        VideoCodec::Hevc => Some("hvc1"),
    }
}

/// `scale=` filter with BT.709 limited-range output matrix.
pub fn scale_filter(width: u32, height: u32, flags: &str) -> String {
    format!("scale={width}:{height}:flags={flags}:out_color_matrix=bt709:out_range=tv")
}

/// Description of the filter chain to build.
///
/// `Default` matches the canonical 1920x1080 BT.709 pipeline: `setparams`
/// first, `scale` (unless the input already matches), then `format`.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoFilterSpec {
    pub width: u32,
    pub height: u32,
    /// Emit `scale=W:H:...` — set to `false` when the input is already sized.
    pub needs_scale: bool,
    /// Output pixel format (`yuv420p`, `nv12`, ...); `None` leaves it alone.
    pub output_format: Option<String>,
    /// Emit the BT.709 `setparams` filter. Always `true` in production.
    pub tag_bt709: bool,
    /// Emit `setsar=1` so anamorphic sources never leak a non-square SAR.
    pub setsar: bool,
    /// Optional `fps=` normalisation filter (applied after `setparams`).
    pub fps: Option<f64>,
    /// `scale` `flags=` value (default `bicubic`).
    pub scale_flags: String,
}

impl Default for VideoFilterSpec {
    fn default() -> Self {
        Self {
            width: 1920,
            height: 1080,
            needs_scale: true,
            output_format: Some("yuv420p".to_string()),
            tag_bt709: true,
            setsar: true,
            fps: None,
            scale_flags: "bicubic".to_string(),
        }
    }
}

impl VideoFilterSpec {
    /// Convenience constructor: scale to `width`x`height` and format to `format`.
    pub fn new(width: u32, height: u32, output_format: Option<&str>) -> Self {
        Self {
            width,
            height,
            needs_scale: true,
            output_format: output_format.map(|s| s.to_string()),
            ..Self::default()
        }
    }

    /// Skip the `scale=` filter (input already has the target geometry).
    pub fn without_scale(mut self) -> Self {
        self.needs_scale = false;
        self
    }

    /// Disable the BT.709 `setparams` filter (only valid when the input already
    /// carries BT.709 TV VUI — never do this for the default export path).
    pub fn without_bt709_tag(mut self) -> Self {
        self.tag_bt709 = false;
        self
    }

    /// Set the `fps=` normalisation filter.
    pub fn with_fps(mut self, fps: f64) -> Self {
        self.fps = Some(fps);
        self
    }

    /// Validate the geometry (H.264/HEVC require even dimensions).
    pub fn validate(&self) -> Result<()> {
        if self.width == 0 || self.height == 0 {
            return Err(BandoriError::invalid_argument(
                "video filter dimensions must be non-zero",
            ));
        }
        if self.width % 2 != 0 || self.height % 2 != 0 {
            return Err(BandoriError::invalid_argument(format!(
                "video filter dimensions must be even (got {}x{})",
                self.width, self.height
            )));
        }
        if let Some(fps) = self.fps
            && (!fps.is_finite() || fps <= 0.0)
        {
            return Err(BandoriError::invalid_argument(format!(
                "invalid fps filter value: {fps}"
            )));
        }
        Ok(())
    }
}

/// Build the `-vf` chain for `spec`.
///
/// Order is fixed: `setparams` -> `fps` -> `scale` -> `format` -> `setsar`.
/// An empty string is returned when no filter is required.
pub fn build_video_filter_chain(spec: &VideoFilterSpec) -> Result<String> {
    spec.validate()?;
    let mut parts: Vec<String> = Vec::with_capacity(5);

    if spec.tag_bt709 {
        parts.push(BT709_SETPARAMS.to_string());
    }
    if let Some(fps) = spec.fps {
        parts.push(format!("fps={}", trim_float(fps)));
    }
    if spec.needs_scale {
        let flags = if spec.scale_flags.is_empty() {
            "bicubic"
        } else {
            spec.scale_flags.as_str()
        };
        parts.push(scale_filter(spec.width, spec.height, flags));
    }
    if let Some(format) = &spec.output_format
        && !format.is_empty()
    {
        parts.push(format!("format={format}"));
    }
    if spec.setsar {
        parts.push("setsar=1".to_string());
    }

    Ok(parts.join(","))
}

/// Render a float without a trailing `.0` (`30.0` -> `30`, `29.97` -> `29.97`).
fn trim_float(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// True when `setparams=...` appears before the first `scale=` (or there is no
/// `scale=` at all). This is the FFmpeg 7.0.2 regression guard.
pub fn setparams_precedes_scale(chain: &str) -> bool {
    match (chain.find(BT709_SETPARAMS), chain.find("scale=")) {
        (Some(tag), Some(scale)) => tag < scale,
        (Some(_), None) => true,
        _ => false,
    }
}

/// Assert the FFmpeg 7.0.2 invariant for a filter chain.
pub fn validate_filter_chain(chain: &str) -> Result<()> {
    if chain.contains("scale=") && !setparams_precedes_scale(chain) {
        return Err(BandoriError::invalid_argument(format!(
            "filter chain must place `{BT709_SETPARAMS}` before any `scale=` (FFmpeg 7.0.2): {chain}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setparams_constant_is_exact() {
        assert_eq!(
            BT709_SETPARAMS,
            "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709"
        );
    }

    #[test]
    fn default_chain_puts_setparams_before_scale() {
        let chain = build_video_filter_chain(&VideoFilterSpec::default()).unwrap();
        let tag = chain.find(BT709_SETPARAMS).expect("setparams present");
        let scale = chain.find("scale=1920:1080").expect("scale present");
        assert!(tag < scale, "setparams must precede scale: {chain}");
        assert!(setparams_precedes_scale(&chain));
        assert!(chain.ends_with(",format=yuv420p,setsar=1"));
    }

    #[test]
    fn chain_order_is_setparams_fps_scale_format_setsar() {
        let spec = VideoFilterSpec::new(1280, 720, Some("nv12")).with_fps(30.0);
        let chain = build_video_filter_chain(&spec).unwrap();
        let order = [
            BT709_SETPARAMS,
            "fps=30",
            "scale=1280:720:flags=bicubic:out_color_matrix=bt709:out_range=tv",
            "format=nv12",
            "setsar=1",
        ];
        let mut cursor = 0usize;
        for needle in order {
            let idx = chain[cursor..].find(needle).unwrap_or_else(|| {
                panic!("missing {needle} after byte {cursor} in {chain}");
            });
            cursor += idx + needle.len();
        }
        assert!(validate_filter_chain(&chain).is_ok());
    }

    #[test]
    fn without_scale_still_tags_colour() {
        let spec = VideoFilterSpec::new(1920, 1080, Some("yuv420p")).without_scale();
        let chain = build_video_filter_chain(&spec).unwrap();
        assert!(!chain.contains("scale="));
        assert!(chain.starts_with(BT709_SETPARAMS));
        assert!(chain.contains("format=yuv420p"));
    }

    #[test]
    fn tagging_can_be_disabled_but_then_scale_is_unprotected() {
        let spec = VideoFilterSpec::new(640, 360, None).without_bt709_tag();
        let chain = build_video_filter_chain(&spec).unwrap();
        assert!(!chain.contains("setparams"));
        assert!(chain.starts_with("scale=640:360"));
        assert!(validate_filter_chain(&chain).is_err());
    }

    #[test]
    fn empty_chain_when_nothing_is_requested() {
        let spec = VideoFilterSpec {
            needs_scale: false,
            output_format: None,
            tag_bt709: false,
            setsar: false,
            fps: None,
            ..VideoFilterSpec::default()
        };
        assert_eq!(build_video_filter_chain(&spec).unwrap(), "");
    }

    #[test]
    fn odd_dimensions_and_zero_fps_are_rejected() {
        let spec = VideoFilterSpec::new(1921, 1080, None);
        assert!(build_video_filter_chain(&spec).is_err());
        let spec = VideoFilterSpec::new(1920, 1080, None).with_fps(0.0);
        assert!(build_video_filter_chain(&spec).is_err());
    }

    #[test]
    fn color_tags_cover_all_four_bt709_fields() {
        let args = color_tag_args();
        assert_eq!(
            args,
            vec![
                "-colorspace",
                "bt709",
                "-color_primaries",
                "bt709",
                "-color_trc",
                "bt709",
                "-color_range",
                "tv",
            ]
        );
        assert_eq!(input_color_tag_args(), args);
    }

    #[test]
    fn vui_bsf_flags_force_limited_range_for_both_codecs() {
        assert!(vui_bsf_for_codec(VideoCodec::H264).starts_with("h264_metadata=colour_primaries=1"));
        assert!(vui_bsf_for_codec(VideoCodec::Hevc).starts_with("hevc_metadata=colour_primaries=1"));
        for bsf in [H264_VUI_BSF, HEVC_VUI_BSF] {
            assert!(bsf.ends_with("video_full_range_flag=0"));
            assert!(bsf.contains("transfer_characteristics=1"));
            assert!(bsf.contains("matrix_coefficients=1"));
        }
    }

    #[test]
    fn codec_parsing_and_hvc1_tag() {
        assert_eq!(VideoCodec::parse("H264").unwrap(), VideoCodec::H264);
        assert_eq!(VideoCodec::parse("hevc").unwrap(), VideoCodec::Hevc);
        assert_eq!(VideoCodec::parse("h265").unwrap(), VideoCodec::Hevc);
        assert!(VideoCodec::parse("vp9").is_err());
        assert_eq!(codec_tag_for(VideoCodec::Hevc), Some("hvc1"));
        assert_eq!(codec_tag_for(VideoCodec::H264), None);
    }

    #[test]
    fn trim_float_removes_trailing_zero() {
        assert_eq!(trim_float(30.0), "30");
        assert_eq!(trim_float(29.97), "29.97");
    }
}
