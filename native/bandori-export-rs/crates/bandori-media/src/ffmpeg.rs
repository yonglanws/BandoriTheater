//! Thin FFmpeg process helpers shared by `bandori-media` and `bandori-pipe`.
//!
//! Every spawn uses an argument array (never a shell), `-nostdin` and
//! `-hide_banner`, and every output file is written to `*.partial.mp4` first
//! and renamed only after FFmpeg exited successfully.

use std::path::Path;
use std::process::Command;

use bandori_core::{BandoriError, Result};

/// Captured result of one FFmpeg invocation.
#[derive(Debug, Clone)]
pub struct FfmpegOutput {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl FfmpegOutput {
    /// Compact one-line error message (last non-empty stderr line).
    pub fn error_summary(&self) -> String {
        let detail = self
            .stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("")
            .trim()
            .to_string();
        if detail.is_empty() {
            format!(
                "ffmpeg exited with status {}",
                self.code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_string())
            )
        } else {
            detail
        }
    }
}

/// Pure precedence rule for the FFmpeg binary: explicit non-empty > env > `ffmpeg`.
pub fn resolve_ffmpeg_from(explicit: Option<&str>, env_value: Option<&str>) -> String {
    if let Some(value) = explicit
        && !value.is_empty()
    {
        return value.to_string();
    }
    if let Some(value) = env_value
        && !value.is_empty()
    {
        return value.to_string();
    }
    "ffmpeg".to_string()
}

/// Resolve the FFmpeg binary from `explicit` > `BANDORI_FFMPEG_PATH` > `PATH` (`ffmpeg`).
pub fn resolve_ffmpeg_binary(explicit: Option<&str>) -> String {
    let env_value = std::env::var("BANDORI_FFMPEG_PATH").ok();
    resolve_ffmpeg_from(explicit, env_value.as_deref())
}

/// The sibling `*.partial.mp4` path used for atomic writes.
pub fn partial_path(out_path: &str) -> String {
    format!("{out_path}.partial.mp4")
}

/// Run FFmpeg with `args` and capture stdout/stderr.
pub fn run_ffmpeg(ffmpeg_path: &str, args: &[String]) -> Result<FfmpegOutput> {
    let output = Command::new(ffmpeg_path)
        .args(args)
        .output()
        .map_err(|error| BandoriError::Spawn {
            program: ffmpeg_path.to_string(),
            message: error.to_string(),
        })?;
    Ok(FfmpegOutput {
        success: output.status.success(),
        code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// Rename a finished `*.partial.mp4` over its final path.
pub fn finalize_partial(partial: &str, out_path: &str) -> Result<()> {
    if Path::new(out_path).exists() {
        let _ = std::fs::remove_file(out_path);
    }
    std::fs::rename(partial, out_path).map_err(|source| BandoriError::Io {
        message: format!("rename {partial} -> {out_path}"),
        source,
    })
}

/// Remove a stale partial file (best effort).
pub fn cleanup_partial(partial: &str) {
    let _ = std::fs::remove_file(partial);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_path_is_a_sibling_mp4() {
        assert_eq!(partial_path("/tmp/out.mp4"), "/tmp/out.mp4.partial.mp4");
    }

    #[test]
    fn ffmpeg_resolution_prefers_explicit_then_env() {
        assert_eq!(
            resolve_ffmpeg_from(Some("C:/ffmpeg.exe"), Some("/usr/bin/ffmpeg")),
            "C:/ffmpeg.exe"
        );
        assert_eq!(
            resolve_ffmpeg_from(Some(""), Some("/usr/bin/ffmpeg")),
            "/usr/bin/ffmpeg"
        );
        assert_eq!(resolve_ffmpeg_from(None, Some("")), "ffmpeg");
        assert_eq!(resolve_ffmpeg_from(None, None), "ffmpeg");
        assert_eq!(resolve_ffmpeg_binary(Some("C:/ffmpeg.exe")), "C:/ffmpeg.exe");
    }

    #[test]
    fn error_summary_uses_the_last_stderr_line() {
        let output = FfmpegOutput {
            success: false,
            code: Some(1),
            stdout: String::new(),
            stderr: "line one\nline two\n\n".to_string(),
        };
        assert_eq!(output.error_summary(), "line two");
        let empty = FfmpegOutput {
            success: false,
            code: Some(2),
            stdout: String::new(),
            stderr: String::new(),
        };
        assert_eq!(empty.error_summary(), "ffmpeg exited with status 2");
    }

    #[test]
    fn spawning_a_missing_binary_is_a_spawn_error() {
        let err = run_ffmpeg("definitely-not-ffmpeg", &[]).unwrap_err();
        assert_eq!(err.code(), bandori_core::ErrorCode::Spawn);
    }
}
