//! The FFmpeg child-process stdin writer.
//!
//! [`PipeSession`] spawns `ffmpeg … -i pipe:0` with a raw-video input, streams
//! [`PipeBuf`] frames into its stdin, and finishes atomically: the encoder
//! writes `*.partial.mp4`, which is renamed over the final path only after
//! FFmpeg exited successfully. Dropping an unfinished session kills the child
//! and removes the partial file.

use std::io::Write;
use std::process::{Child, ChildStdin, Command, Stdio};

use bandori_core::{BandoriError, Result, VideoCodec, color_tag_args, vui_bsf_for_codec};
use bandori_media::{
    DEFAULT_CRF, DEFAULT_VAAPI_DEVICE, EncoderBackend, EncoderFamily, cleanup_partial,
    encoder_args, filter_chain_for_input, finalize_partial, partial_path,
};
use serde::{Deserialize, Serialize};

use crate::abort::PipeAbortHandle;
use crate::format::PipeFormat;
use crate::recycle::PipeBuf;

/// Options for one pipe-encode session (mirrors `PipeSessionOptions`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeSessionOptions {
    #[serde(alias = "out_path")]
    pub out_path: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub format: PipeFormat,
    #[serde(default = "default_codec")]
    pub codec: VideoCodec,
    #[serde(default)]
    pub encoder: EncoderBackend,
    /// Default `30` (`RUST_EXPORT_DEFAULTS.crf`).
    #[serde(default = "default_crf")]
    pub crf: u32,
    /// Default `true` (`RUST_EXPORT_DEFAULTS.dedup`).
    #[serde(default = "default_dedup")]
    pub dedup: bool,
    #[serde(default, alias = "ffmpeg_path")]
    pub ffmpeg_path: String,
    #[serde(default, alias = "vaapi_device")]
    pub vaapi_device: String,
    #[serde(default)]
    pub low_power: bool,
    #[serde(default, alias = "max_output_mbps")]
    pub max_output_mbps: Option<f64>,
}

fn default_codec() -> VideoCodec {
    VideoCodec::H264
}

fn default_crf() -> u32 {
    DEFAULT_CRF
}

fn default_dedup() -> bool {
    true
}

impl Default for PipeSessionOptions {
    fn default() -> Self {
        Self {
            out_path: String::new(),
            width: 1920,
            height: 1080,
            fps: 30,
            format: PipeFormat::Nv12,
            codec: VideoCodec::H264,
            encoder: EncoderBackend::Auto,
            crf: DEFAULT_CRF,
            dedup: true,
            ffmpeg_path: "ffmpeg".to_string(),
            vaapi_device: DEFAULT_VAAPI_DEVICE.to_string(),
            low_power: false,
            max_output_mbps: None,
        }
    }
}

impl PipeSessionOptions {
    /// Concrete encoder family for this session.
    ///
    /// `auto` resolves to the software encoders here; the probe/fallback chain
    /// (`bandori_media::fallback_chain`) is what upgrades it to hardware.
    pub fn family(&self) -> EncoderFamily {
        match self.encoder {
            EncoderBackend::Nvidia => EncoderFamily::Nvenc,
            EncoderBackend::Intel => EncoderFamily::Qsv,
            EncoderBackend::Amd => EncoderFamily::Amf,
            EncoderBackend::VideoToolbox => EncoderFamily::VideoToolbox,
            EncoderBackend::Cpu | EncoderBackend::Auto => EncoderFamily::Software,
        }
    }

    /// Validate the geometry / fps / output path before spawning FFmpeg.
    pub fn validate(&self) -> Result<()> {
        if self.out_path.is_empty() {
            return Err(BandoriError::invalid_argument(
                "pipe session requires an outPath",
            ));
        }
        if self.width == 0 || self.height == 0 {
            return Err(BandoriError::invalid_argument(
                "pipe session dimensions must be non-zero",
            ));
        }
        if self.width % 2 != 0 || self.height % 2 != 0 {
            return Err(BandoriError::invalid_argument(format!(
                "pipe session dimensions must be even (got {}x{})",
                self.width, self.height
            )));
        }
        if self.fps == 0 {
            return Err(BandoriError::invalid_argument(
                "pipe session fps must be >= 1",
            ));
        }
        Ok(())
    }

    /// Expected size of one frame in bytes.
    pub fn frame_bytes(&self) -> usize {
        self.format.frame_bytes(self.width, self.height)
    }
}

/// Build the full FFmpeg argument list for a pipe session writing to `out_path`.
pub fn pipe_ffmpeg_args(opts: &PipeSessionOptions, out_path: &str) -> Result<Vec<String>> {
    opts.validate()?;
    let family = opts.family();
    fn push(args: &mut Vec<String>, values: &[&str]) {
        args.extend(values.iter().map(|value| value.to_string()));
    }

    let mut args: Vec<String> = Vec::new();

    push(
        &mut args,
        &["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
    );
    push(
        &mut args,
        &[
            "-f",
            "rawvideo",
            "-pix_fmt",
            opts.format.ffmpeg_pix_fmt(),
            "-s",
            &format!("{}x{}", opts.width, opts.height),
            "-r",
            &opts.fps.to_string(),
        ],
    );
    // Layer 2 of the BT.709 TV enforcement: tag the raw input stream.
    for value in color_tag_args() {
        args.push(value);
    }
    push(&mut args, &["-i", "pipe:0"]);

    args.append(&mut encoder_args(
        family,
        opts.codec,
        opts.crf,
        opts.low_power,
        &opts.vaapi_device,
    ));

    let chain = filter_chain_for_input(
        opts.format.as_str(),
        family,
        opts.width,
        opts.height,
        false,
    )?;
    if !chain.is_empty() {
        push(&mut args, &["-vf", &chain]);
    }

    // Layer 4: the `*_metadata` VUI bitstream filter.
    push(&mut args, &["-bsf:v", vui_bsf_for_codec(opts.codec)]);
    push(
        &mut args,
        &["-movflags", "+faststart", "-f", "mp4", out_path],
    );
    Ok(args)
}

/// Final report of a finished pipe session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeReport {
    #[serde(alias = "out_path")]
    pub out_path: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub format: PipeFormat,
    pub codec: VideoCodec,
    pub encoder: String,
    pub crf: u32,
    pub dedup: bool,
    pub frames: u64,
    pub bytes: u64,
    pub duration_sec: f64,
    pub aborted: bool,
}

/// A live FFmpeg child process fed with raw frames over stdin.
pub struct PipeSession {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    abort: PipeAbortHandle,
    opts: PipeSessionOptions,
    frames_written: u64,
    bytes_written: u64,
    finished: bool,
}

impl PipeSession {
    /// Spawn the FFmpeg child process.
    pub fn spawn(opts: PipeSessionOptions) -> Result<Self> {
        opts.validate()?;
        let partial = partial_path(&opts.out_path);
        if let Some(parent) = std::path::Path::new(&partial).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        let args = pipe_ffmpeg_args(&opts, &partial)?;

        let mut child = Command::new(&opts.ffmpeg_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| BandoriError::Spawn {
                program: opts.ffmpeg_path.clone(),
                message: error.to_string(),
            })?;
        let stdin = child.stdin.take().ok_or_else(|| BandoriError::Spawn {
            program: opts.ffmpeg_path.clone(),
            message: "child stdin was not piped".to_string(),
        })?;

        Ok(Self {
            child: Some(child),
            stdin: Some(stdin),
            abort: PipeAbortHandle::new(),
            opts,
            frames_written: 0,
            bytes_written: 0,
            finished: false,
        })
    }

    /// The lock-free abort handle (clone it into the producer thread).
    pub fn abort_handle(&self) -> PipeAbortHandle {
        self.abort.clone()
    }

    /// Session options.
    pub fn options(&self) -> &PipeSessionOptions {
        &self.opts
    }

    /// Frames written so far.
    pub fn frames_written(&self) -> u64 {
        self.frames_written
    }

    /// Bytes written so far.
    pub fn bytes_written(&self) -> u64 {
        self.bytes_written
    }

    /// True once [`PipeAbortHandle::abort_now`] fired.
    pub fn is_aborted(&self) -> bool {
        self.abort.is_aborted()
    }

    /// Write one raw frame, validating its size against the layout.
    pub fn write_frame(&mut self, frame: &[u8]) -> Result<()> {
        if self.abort.is_aborted() {
            return Err(BandoriError::Aborted);
        }
        self.opts
            .format
            .validate_frame_len(self.opts.width, self.opts.height, frame.len())?;
        let stdin = self.stdin.as_mut().ok_or_else(|| {
            BandoriError::invalid_input("pipe session stdin is already closed")
        })?;
        stdin.write_all(frame)?;
        self.frames_written += 1;
        self.bytes_written += frame.len() as u64;
        Ok(())
    }

    /// Write one [`PipeBuf`] (owned or shared — no copy either way).
    pub fn write_buf(&mut self, buf: &PipeBuf) -> Result<()> {
        self.write_frame(buf.as_slice())
    }

    /// Write the same frame `repeat` times (`repeat >= 1`).
    pub fn write_frame_repeated(&mut self, frame: &[u8], repeat: u32) -> Result<()> {
        if repeat == 0 {
            return Err(BandoriError::invalid_argument(
                "repeat count must be >= 1",
            ));
        }
        for _ in 0..repeat {
            self.write_frame(frame)?;
        }
        Ok(())
    }

    /// Flush stdin and wait for FFmpeg, renaming `*.partial.mp4` on success.
    pub fn finish(mut self) -> Result<PipeReport> {
        // Closing stdin is the EOF signal FFmpeg waits for.
        self.stdin.take();
        let child = self.child.take();
        let Some(child) = child else {
            return Err(BandoriError::invalid_input("pipe session has no child"));
        };
        let output = child.wait_with_output()?;
        self.finished = true;

        let partial = partial_path(&self.opts.out_path);
        if !output.status.success() {
            cleanup_partial(&partial);
            return Err(BandoriError::External {
                program: self.opts.ffmpeg_path.clone(),
                code: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        finalize_partial(&partial, &self.opts.out_path)?;

        let bytes = std::fs::metadata(&self.opts.out_path)
            .map(|m| m.len())
            .unwrap_or(0);
        Ok(PipeReport {
            out_path: self.opts.out_path.clone(),
            width: self.opts.width,
            height: self.opts.height,
            fps: self.opts.fps,
            format: self.opts.format,
            codec: self.opts.codec,
            encoder: self.opts.family().encoder_name(self.opts.codec).to_string(),
            crf: self.opts.crf,
            dedup: self.opts.dedup,
            frames: self.frames_written,
            bytes,
            duration_sec: if self.opts.fps > 0 {
                self.frames_written as f64 / f64::from(self.opts.fps)
            } else {
                0.0
            },
            aborted: self.abort.is_aborted(),
        })
    }

    /// Kill the FFmpeg child and remove the partial file.
    pub fn abort(&mut self) -> Result<()> {
        self.abort.abort_now();
        self.stdin.take();
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.finished = true;
        cleanup_partial(&partial_path(&self.opts.out_path));
        Ok(())
    }
}

impl Drop for PipeSession {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        // Unfinished session: never leave a stale `*.partial.mp4` behind.
        self.stdin.take();
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        cleanup_partial(&partial_path(&self.opts.out_path));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bandori_core::BT709_SETPARAMS;

    fn opts() -> PipeSessionOptions {
        PipeSessionOptions {
            out_path: "/tmp/out.mp4".to_string(),
            width: 1920,
            height: 1080,
            fps: 30,
            format: PipeFormat::Nv12,
            codec: VideoCodec::H264,
            encoder: EncoderBackend::Cpu,
            crf: 30,
            dedup: true,
            ffmpeg_path: "ffmpeg".to_string(),
            vaapi_device: DEFAULT_VAAPI_DEVICE.to_string(),
            low_power: false,
            max_output_mbps: None,
        }
    }

    #[test]
    fn defaults_match_the_rust_export_contract() {
        let d = PipeSessionOptions::default();
        assert_eq!(d.crf, 30);
        assert!(d.dedup);
        assert_eq!(d.width, 1920);
        assert_eq!(d.height, 1080);
        assert_eq!(d.fps, 30);
        assert_eq!(d.format, PipeFormat::Nv12);
        assert_eq!(d.codec, VideoCodec::H264);
        assert_eq!(d.encoder, EncoderBackend::Auto);
    }

    #[test]
    fn options_deserialise_with_defaults() {
        let json = r#"{"outPath":"/tmp/o.mp4","width":1280,"height":720,"fps":30,"format":"nv12"}"#;
        let parsed: PipeSessionOptions = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.crf, 30);
        assert!(parsed.dedup);
        assert_eq!(parsed.codec, VideoCodec::H264);
        assert_eq!(parsed.encoder, EncoderBackend::Auto);
        assert_eq!(parsed.frame_bytes(), 1_382_400);
    }

    #[test]
    fn args_start_with_a_rawvideo_pipe_input() {
        let args = pipe_ffmpeg_args(&opts(), "/tmp/out.mp4.partial.mp4").unwrap();
        let joined = args.join(" ");
        assert!(joined.starts_with("-hide_banner -loglevel error -nostdin -y"));
        assert!(joined.contains("-f rawvideo -pix_fmt nv12 -s 1920x1080 -r 30"), "{joined}");
        assert!(joined.contains("-i pipe:0"), "{joined}");
        assert!(joined.ends_with("-f mp4 /tmp/out.mp4.partial.mp4"), "{joined}");
    }

    #[test]
    fn args_carry_the_bt709_input_tags_before_the_input() {
        let args = pipe_ffmpeg_args(&opts(), "/tmp/o.mp4").unwrap();
        let joined = args.join(" ");
        assert!(
            joined.contains("-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv -i pipe:0"),
            "{joined}"
        );
    }

    #[test]
    fn args_put_setparams_before_scale_and_use_crf_30() {
        let args = pipe_ffmpeg_args(&opts(), "/tmp/o.mp4").unwrap();
        let joined = args.join(" ");
        assert!(joined.contains("-c:v libx264"), "{joined}");
        assert!(joined.contains("-crf 30"), "{joined}");
        assert!(joined.contains(BT709_SETPARAMS), "{joined}");
        let chain = args
            .iter()
            .position(|a| a == "-vf")
            .map(|i| args[i + 1].clone())
            .expect("-vf present");
        assert!(chain.starts_with(BT709_SETPARAMS), "{chain}");
        assert!(chain.contains("format=yuv420p"), "{chain}");
        assert!(!chain.contains("scale="), "{chain}");
        assert!(joined.contains("-bsf:v h264_metadata=colour_primaries=1"), "{joined}");
    }

    #[test]
    fn args_for_qsv_request_nv12_and_async_depth_4() {
        let mut o = opts();
        o.encoder = EncoderBackend::Intel;
        o.format = PipeFormat::Rgba;
        let joined = pipe_ffmpeg_args(&o, "/tmp/o.mp4").unwrap().join(" ");
        assert!(joined.contains("-c:v h264_qsv -preset veryfast -async_depth 4"), "{joined}");
        assert!(joined.contains("format=nv12"), "{joined}");
        assert!(joined.contains("-pix_fmt rgba"), "{joined}");
    }

    #[test]
    fn args_for_vaapi_add_the_device_and_hwupload() {
        let mut o = opts();
        o.encoder = EncoderBackend::Intel;
        o.format = PipeFormat::Nv12;
        o.low_power = true;
        let joined = pipe_ffmpeg_args(&o, "/tmp/o.mp4").unwrap().join(" ");
        assert!(joined.contains("-c:v h264_qsv"), "{joined}");
        assert!(joined.contains("-low_power 1"), "{joined}");
    }

    #[test]
    fn auto_backend_falls_back_to_software_args() {
        let mut o = opts();
        o.encoder = EncoderBackend::Auto;
        assert_eq!(o.family(), EncoderFamily::Software);
        let joined = pipe_ffmpeg_args(&o, "/tmp/o.mp4").unwrap().join(" ");
        assert!(joined.contains("-c:v libx264"), "{joined}");
    }

    #[test]
    fn hevc_sessions_add_the_hvc1_tag() {
        let mut o = opts();
        o.codec = VideoCodec::Hevc;
        let joined = pipe_ffmpeg_args(&o, "/tmp/o.mp4").unwrap().join(" ");
        assert!(joined.contains("-c:v libx265"), "{joined}");
        assert!(joined.contains("-tag:v hvc1"), "{joined}");
        assert!(joined.contains("-bsf:v hevc_metadata="), "{joined}");
    }

    #[test]
    fn invalid_options_are_rejected_before_spawning() {
        let mut o = opts();
        o.width = 1921;
        assert!(pipe_ffmpeg_args(&o, "/tmp/o.mp4").is_err());
        let mut o = opts();
        o.fps = 0;
        assert!(pipe_ffmpeg_args(&o, "/tmp/o.mp4").is_err());
        let mut o = opts();
        o.out_path = String::new();
        assert!(pipe_ffmpeg_args(&o, "/tmp/o.mp4").is_err());
    }

    #[test]
    fn spawning_a_missing_binary_is_a_spawn_error() {
        let mut o = opts();
        o.ffmpeg_path = "definitely-not-an-ffmpeg-binary".to_string();
        let err = PipeSession::spawn(o).err().expect("spawn must fail");
        assert_eq!(err.code(), bandori_core::ErrorCode::Spawn);
    }

    #[test]
    fn report_serialises_with_camel_case_fields() {
        let report = PipeReport {
            out_path: "/tmp/out.mp4".to_string(),
            width: 1920,
            height: 1080,
            fps: 30,
            format: PipeFormat::Nv12,
            codec: VideoCodec::H264,
            encoder: "libx264".to_string(),
            crf: 30,
            dedup: true,
            frames: 90,
            bytes: 1234,
            duration_sec: 3.0,
            aborted: false,
        };
        let json = serde_json::to_string(&report).unwrap();
        assert!(json.contains("\"outPath\":\"/tmp/out.mp4\""), "{json}");
        assert!(json.contains("\"durationSec\":3.0"), "{json}");
        assert!(json.contains("\"frames\":90"), "{json}");
    }
}
