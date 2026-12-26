//! Raw frame layouts accepted by the pipe encoder.

use bandori_core::{BandoriError, Result};
use serde::{Deserialize, Serialize};

/// Pixel layout of one raw frame written into FFmpeg's stdin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PipeFormat {
    /// Semi-planar YUV 4:2:0 (`nv12`) — Intel QSV / VAAPI / AMF.
    Nv12,
    /// Planar YUV 4:2:0 (`yuv420p`) — NVENC / VideoToolbox / libx264.
    #[serde(alias = "yuv420p", alias = "yuv420")]
    I420,
    /// Packed RGBA (`rgba`).
    Rgba,
}

impl Default for PipeFormat {
    fn default() -> Self {
        PipeFormat::Nv12
    }
}

impl PipeFormat {
    /// Parse `nv12` / `yuv420p` / `i420` / `rgba` (case-insensitive).
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "nv12" => Ok(PipeFormat::Nv12),
            "yuv420p" | "i420" | "yuv420" => Ok(PipeFormat::I420),
            "rgba" | "rgb32" | "bgra" => Ok(PipeFormat::Rgba),
            other => Err(BandoriError::invalid_argument(format!(
                "unsupported pipe format: {other} (expected nv12, yuv420p or rgba)"
            ))),
        }
    }

    /// Canonical name (`nv12` | `yuv420p` | `rgba`).
    pub const fn as_str(self) -> &'static str {
        match self {
            PipeFormat::Nv12 => "nv12",
            PipeFormat::I420 => "yuv420p",
            PipeFormat::Rgba => "rgba",
        }
    }

    /// `-pix_fmt` value for `-f rawvideo`.
    pub const fn ffmpeg_pix_fmt(self) -> &'static str {
        self.as_str()
    }

    /// Number of planes in the layout.
    pub const fn plane_count(self) -> usize {
        match self {
            PipeFormat::Nv12 => 2,
            PipeFormat::I420 => 3,
            PipeFormat::Rgba => 1,
        }
    }

    /// Bytes per pixel (fractional for 4:2:0 — kept as a numerator/denominator).
    pub const fn bits_per_pixel(self) -> u32 {
        match self {
            PipeFormat::Nv12 | PipeFormat::I420 => 12,
            PipeFormat::Rgba => 32,
        }
    }

    /// Exact size in bytes of one frame of `width`x`height`.
    pub const fn frame_bytes(self, width: u32, height: u32) -> usize {
        let pixels = (width as usize) * (height as usize);
        match self {
            PipeFormat::Rgba => pixels * 4,
            PipeFormat::Nv12 | PipeFormat::I420 => pixels * 3 / 2,
        }
    }

    /// Reject a frame whose length does not match the layout.
    pub fn validate_frame_len(self, width: u32, height: u32, len: usize) -> Result<()> {
        let expected = self.frame_bytes(width, height);
        if len != expected {
            return Err(BandoriError::invalid_input(format!(
                "{} frame for {width}x{height} must be {expected} bytes (got {len})",
                self.as_str()
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parsing_accepts_the_bridge_spellings() {
        assert_eq!(PipeFormat::parse("nv12").unwrap(), PipeFormat::Nv12);
        assert_eq!(PipeFormat::parse("YUV420P").unwrap(), PipeFormat::I420);
        assert_eq!(PipeFormat::parse("i420").unwrap(), PipeFormat::I420);
        assert_eq!(PipeFormat::parse("rgba").unwrap(), PipeFormat::Rgba);
        assert!(PipeFormat::parse("mjpeg").is_err());
        assert_eq!(PipeFormat::default(), PipeFormat::Nv12);
    }

    #[test]
    fn ffmpeg_pixel_formats_are_canonical() {
        assert_eq!(PipeFormat::Nv12.ffmpeg_pix_fmt(), "nv12");
        assert_eq!(PipeFormat::I420.ffmpeg_pix_fmt(), "yuv420p");
        assert_eq!(PipeFormat::Rgba.ffmpeg_pix_fmt(), "rgba");
    }

    #[test]
    fn frame_bytes_math_matches_the_webgl_contract() {
        // 1920x1080 NV12 / I420 = 3,110,400 bytes; RGBA = 8,294,400.
        assert_eq!(PipeFormat::Nv12.frame_bytes(1920, 1080), 3_110_400);
        assert_eq!(PipeFormat::I420.frame_bytes(1920, 1080), 3_110_400);
        assert_eq!(PipeFormat::Rgba.frame_bytes(1920, 1080), 8_294_400);
        assert_eq!(PipeFormat::Nv12.frame_bytes(1280, 720), 1_382_400);
        assert_eq!(PipeFormat::Rgba.frame_bytes(1280, 720), 3_686_400);
        assert_eq!(PipeFormat::Nv12.frame_bytes(16, 16), 384);
    }

    #[test]
    fn validate_frame_len_rejects_wrong_sizes() {
        assert!(PipeFormat::Nv12.validate_frame_len(1920, 1080, 3_110_400).is_ok());
        let err = PipeFormat::Nv12.validate_frame_len(1920, 1080, 42).unwrap_err();
        assert!(err.message().contains("3110400"));
        assert!(err.message().contains("got 42"));
    }

    #[test]
    fn plane_and_bit_depth_metadata() {
        assert_eq!(PipeFormat::Nv12.plane_count(), 2);
        assert_eq!(PipeFormat::I420.plane_count(), 3);
        assert_eq!(PipeFormat::Rgba.plane_count(), 1);
        assert_eq!(PipeFormat::Nv12.bits_per_pixel(), 12);
        assert_eq!(PipeFormat::Rgba.bits_per_pixel(), 32);
    }

    #[test]
    fn serde_uses_lowercase_names() {
        assert_eq!(serde_json::to_string(&PipeFormat::I420).unwrap(), "\"i420\"");
        assert_eq!(
            serde_json::from_str::<PipeFormat>("\"nv12\"").unwrap(),
            PipeFormat::Nv12
        );
    }
}
