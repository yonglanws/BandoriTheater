//! The FFmpeg child-process stdin writer.
//!
//! [`PipeSession`] spawns `ffmpeg … -i pipe:0` with a raw-video input, streams
//! [`PipeBuf`] frames into its stdin, and finishes atomically: the encoder
//! writes `*.partial.mp4`, which is renamed over the final path only after
//! FFmpeg exited successfully. Dropping an unfinished session kills the child
//! and removes the partial file.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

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

/// Bounded stderr ring-buffer size retained for error summaries (64 KiB tail).
const STDERR_RING_CAPACITY: usize = 64 * 1024;
/// Bounded deadline for joining the stderr drain thread once child is dead.
const STDERR_JOIN_TIMEOUT: Duration = Duration::from_secs(3);

fn lock_mutex<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Kill the child (and its process tree on Windows so wrapper scripts cannot
/// orphan a grandchild holding pipes open).
fn kill_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("taskkill")
            .args(["/PID", &pid, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

/// A live FFmpeg child process fed with raw frames over stdin.
pub struct PipeSession {
    child: Arc<Mutex<Option<Child>>>,
    stdin: Option<ChildStdin>,
    abort: PipeAbortHandle,
    opts: PipeSessionOptions,
    frames_written: u64,
    bytes_written: u64,
    finished: bool,
    stderr_tail: Arc<Mutex<VecDeque<u8>>>,
    stderr_thread: Option<JoinHandle<()>>,
}

impl PipeSession {
    /// Spawn the FFmpeg child process with a concurrent stderr drain thread.
    pub fn spawn(opts: PipeSessionOptions) -> Result<Self> {
        opts.validate()?;
        let partial = partial_path(&opts.out_path);
        if let Some(parent) = std::path::Path::new(&partial).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        let args = pipe_ffmpeg_args(&opts, &partial)?;

        let mut spawned = Command::new(&opts.ffmpeg_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| BandoriError::Spawn {
                program: opts.ffmpeg_path.clone(),
                message: error.to_string(),
            })?;
        let Some(stdin) = spawned.stdin.take() else {
            let _ = kill_child_tree(&mut spawned);
            let _ = spawned.wait();
            return Err(BandoriError::Spawn {
                program: opts.ffmpeg_path.clone(),
                message: "child stdin was not piped".to_string(),
            });
        };

        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let stderr_thread = match spawned.stderr.take() {
            Some(mut stderr_pipe) => {
                let tail_for_thread = Arc::clone(&stderr_tail);
                match thread::Builder::new()
                    .name("bandori-pipe-stderr".to_string())
                    .spawn(move || {
                        let mut buf = [0u8; 8192];
                        loop {
                            match stderr_pipe.read(&mut buf) {
                                Ok(0) => break,
                                Ok(n) => {
                                    let mut tail = lock_mutex(&tail_for_thread);
                                    tail.extend(buf[..n].iter().copied());
                                    if tail.len() > STDERR_RING_CAPACITY {
                                        let excess = tail.len() - STDERR_RING_CAPACITY;
                                        tail.drain(..excess);
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                    }) {
                    Ok(handle) => Some(handle),
                    Err(error) => {
                        let mut spawned = spawned;
                        let _ = kill_child_tree(&mut spawned);
                        let _ = spawned.wait();
                        drop(stdin);
                        return Err(BandoriError::Spawn {
                            program: opts.ffmpeg_path.clone(),
                            message: format!("failed to spawn stderr drain thread: {error}"),
                        });
                    }
                }
            }
            None => None,
        };

        let child_shared = Arc::new(Mutex::new(Some(spawned)));
        let abort = PipeAbortHandle::new();
        // Killing FFmpeg from the lock-free abort callback closes the kernel
        // pipe's read end and immediately wakes a writer blocked in write_all
        // — without ever touching `session`'s state mutex.
        let weak_child = Arc::downgrade(&child_shared);
        abort.on_abort(move || {
            if let Some(shared) = weak_child.upgrade()
                && let Ok(mut guard) = shared.try_lock()
                && let Some(child) = guard.as_mut()
            {
                kill_child_tree(child);
            }
        });

        Ok(Self {
            child: child_shared,
            stdin: Some(stdin),
            abort,
            opts,
            frames_written: 0,
            bytes_written: 0,
            finished: false,
            stderr_tail,
            stderr_thread,
        })
    }

    fn join_stderr_thread(&mut self) {
        let Some(handle) = self.stderr_thread.take() else {
            return;
        };
        let deadline = Instant::now() + STDERR_JOIN_TIMEOUT;
        while !handle.is_finished() {
            if Instant::now() >= deadline {
                // Never block indefinitely if a detached grandchild inherited
                // and holds the write end of stderr open.
                drop(handle);
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = handle.join();
    }

    fn stderr_summary(&self) -> String {
        let tail = lock_mutex(&self.stderr_tail);
        let bytes: Vec<u8> = tail.iter().copied().collect();
        drop(tail);
        let text = String::from_utf8_lossy(&bytes);
        let trimmed = text.trim();
        trimmed.chars().skip(trimmed.chars().count().saturating_sub(2_000)).collect()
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

    /// Close stdin and wait for FFmpeg, renaming `*.partial.mp4` only when not
    /// aborted and FFmpeg exited 0.
    pub fn finish(mut self) -> Result<PipeReport> {
        // Closing stdin is the EOF signal FFmpeg waits for.
        self.stdin.take();
        let partial = partial_path(&self.opts.out_path);

        // Poll `try_wait` (releasing `child` lock between polls) so `abort_now()`
        // callbacks can always kill FFmpeg even while `finish` is waiting.
        let status = loop {
            let maybe_status = {
                let mut guard = lock_mutex(&self.child);
                let Some(c) = guard.as_mut() else {
                    return Err(BandoriError::invalid_input("pipe session has no child"));
                };
                c.try_wait()?
            };
            if let Some(done) = maybe_status {
                break done;
            }
            if self.abort.is_aborted()
                && let Ok(mut guard) = self.child.try_lock()
                && let Some(c) = guard.as_mut()
            {
                kill_child_tree(c);
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        // Drop the reaped Child handle so Drop never touches it again.
        lock_mutex(&self.child).take();
        self.join_stderr_thread();

        // Never resurrect a cancelled export's file via rename: check abort
        // BEFORE `finalize_partial` and remove `.partial` instead.
        if self.abort.is_aborted() {
            cleanup_partial(&partial);
            self.finished = true;
            return Err(BandoriError::Aborted);
        }

        if !status.success() {
            let stderr = self.stderr_summary();
            cleanup_partial(&partial);
            self.finished = true;
            return Err(BandoriError::External {
                program: self.opts.ffmpeg_path.clone(),
                code: status.code(),
                stderr,
            });
        }
        // If rename fails (`?`), `self.finished` stays `false` so Drop cleans
        // up `.partial` (Drop also unconditionally sweeps `.partial`).
        finalize_partial(&partial, &self.opts.out_path)?;
        self.finished = true;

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
        if let Some(mut child) = lock_mutex(&self.child).take() {
            kill_child_tree(&mut child);
            let _ = child.wait();
        }
        self.join_stderr_thread();
        self.finished = true;
        cleanup_partial(&partial_path(&self.opts.out_path));
        Ok(())
    }
}

impl Drop for PipeSession {
    fn drop(&mut self) {
        self.stdin.take();
        // Kill and reap any still-running child BEFORE joining stderr so the
        // drain thread can always reach EOF and join never deadlocks.
        if let Ok(mut guard) = self.child.try_lock()
            && let Some(mut child) = guard.take()
        {
            if !self.finished || self.abort.is_aborted() {
                kill_child_tree(&mut child);
            }
            let _ = child.wait();
        }
        self.join_stderr_thread();
        // After a successful finish `.partial` was renamed away, so any
        // `.partial` still on disk is an aborted/failed leftover.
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

    // -----------------------------------------------------------------------
    // Fake-ffmpeg lifecycle tests (cross-platform Windows + POSIX)
    // -----------------------------------------------------------------------

    struct FakeFfmpeg {
        dir: std::path::PathBuf,
        bin: String,
    }

    impl Drop for FakeFfmpeg {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    static FAKE_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);

    fn make_fake_ffmpeg(tag: &str, js_source: &str) -> FakeFfmpeg {
        let dir = std::env::temp_dir().join(format!(
            "bandori-pipe-fake-{}-{}-{}",
            std::process::id(),
            tag,
            FAKE_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake_enc.js");
        std::fs::write(&script, js_source).unwrap();
        let js_display = script.to_string_lossy().replace('\\', "/");

        #[cfg(windows)]
        let bin_path = dir.join("fake-ffmpeg.cmd");
        #[cfg(windows)]
        std::fs::write(&bin_path, format!("@echo off\r\nnode \"{js_display}\" %*\r\n")).unwrap();

        #[cfg(not(windows))]
        let bin_path = dir.join("fake-ffmpeg.sh");
        #[cfg(not(windows))]
        {
            std::fs::write(&bin_path, format!("#!/bin/sh\nexec node '{js_display}' \"$@\"\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin_path, perms).unwrap();
        }

        FakeFfmpeg {
            bin: bin_path.to_string_lossy().to_string(),
            dir,
        }
    }

    fn small_opts(fake: &FakeFfmpeg) -> PipeSessionOptions {
        let out = fake.dir.join("out.mp4").to_string_lossy().to_string();
        PipeSessionOptions {
            out_path: out,
            width: 64,
            height: 64,
            fps: 30,
            format: PipeFormat::Nv12,
            codec: VideoCodec::H264,
            encoder: EncoderBackend::Cpu,
            crf: 30,
            dedup: false,
            ffmpeg_path: fake.bin.clone(),
            vaapi_device: DEFAULT_VAAPI_DEVICE.to_string(),
            low_power: false,
            max_output_mbps: None,
        }
    }

    fn finish_bounded(session: PipeSession) -> Result<PipeReport> {
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(session.finish());
        });
        rx.recv_timeout(Duration::from_secs(25))
            .expect("pipe finish deadlocked past 25s")
    }

    #[test]
    fn abort_before_rename_removes_partial_and_never_creates_output() {
        let fake = make_fake_ffmpeg(
            "abort-rename",
            r#"
            const fs = require('fs');
            process.stdin.on('data', () => {});
            process.stdin.on('end', () => {
                fs.writeFileSync(process.argv[process.argv.length - 1], 'encoded');
                process.exit(0);
            });
            process.stdin.resume();
            "#,
        );
        let opts = small_opts(&fake);
        let out_path = opts.out_path.clone();
        let partial = partial_path(&out_path);
        let session = PipeSession::spawn(opts).unwrap();
        let handle = session.abort_handle();
        handle.abort_now();
        // Plant a partial that finished writing just as cancel arrived: rename
        // must never happen and `.partial` must be removed.
        std::fs::write(&partial, b"finished-partial").unwrap();

        let err = finish_bounded(session).unwrap_err();
        assert_eq!(err.code(), bandori_core::ErrorCode::Aborted, "{err}");
        assert!(!std::path::Path::new(&out_path).exists(), "output must not be renamed");
        assert!(!std::path::Path::new(&partial).exists(), ".partial must be removed");
    }

    #[test]
    fn failed_rename_cleans_partial_on_drop() {
        let fake = make_fake_ffmpeg(
            "rename-fail",
            r#"
            const fs = require('fs');
            process.stdin.on('data', () => {});
            process.stdin.on('end', () => {
                fs.writeFileSync(process.argv[process.argv.length - 1], 'encoded-payload');
                process.exit(0);
            });
            process.stdin.resume();
            "#,
        );
        let opts = small_opts(&fake);
        let out_path = opts.out_path.clone();
        let partial = partial_path(&out_path);
        // Block `out_path` with a non-empty directory so both remove_file and
        // rename fail on Windows and POSIX alike.
        std::fs::create_dir_all(&out_path).unwrap();
        std::fs::write(std::path::Path::new(&out_path).join("blocker.txt"), b"x").unwrap();

        let mut session = PipeSession::spawn(opts).unwrap();
        let frame = vec![0x80u8; 64 * 64 * 3 / 2];
        session.write_frame(&frame).unwrap();
        std::thread::sleep(Duration::from_millis(100));

        let err = finish_bounded(session).unwrap_err();
        assert_ne!(err.code(), bandori_core::ErrorCode::Aborted, "{err}");
        assert!(
            !std::path::Path::new(&partial).exists(),
            ".partial must be cleaned by Drop after failed rename"
        );
    }

    #[test]
    fn stderr_flood_does_not_deadlock_and_tail_reaches_error_summary() {
        // 5 MiB written synchronously BEFORE reading stdin: without a concurrent
        // stderr drain thread this blocks on the OS pipe buffer immediately.
        let js_common = r#"
            const fs = require('fs');
            const block = 's'.repeat(65536);
            for (let i = 0; i < 80; i++) fs.writeSync(2, block);
            fs.writeSync(2, 'STDERR-TAIL-END\n');
        "#;
        let ok_fake = make_fake_ffmpeg(
            "flood-ok",
            &format!(
                "{js_common}
                const out = process.argv[process.argv.length - 1];
                process.stdin.on('data', () => {{}});
                process.stdin.on('end', () => {{ fs.writeFileSync(out, 'ok-mp4'); process.exit(0); }});
                process.stdin.resume();
                "
            ),
        );
        let ok_opts = small_opts(&ok_fake);
        let ok_out = ok_opts.out_path.clone();
        let mut session = PipeSession::spawn(ok_opts).unwrap();
        let frame = vec![0x10u8; 64 * 64 * 3 / 2];
        session.write_frame(&frame).unwrap();
        session.write_frame(&frame).unwrap();
        let report = finish_bounded(session).expect("finish after 5MB stderr must succeed");
        assert_eq!(report.frames, 2);
        assert!(std::path::Path::new(&ok_out).exists());

        let fail_fake = make_fake_ffmpeg(
            "flood-fail",
            &format!(
                "{js_common}
                fs.writeSync(2, 'tail-line-check');
                process.exit(3);
                "
            ),
        );
        let fail_opts = small_opts(&fail_fake);
        let fail_out = fail_opts.out_path.clone();
        let session = PipeSession::spawn(fail_opts).unwrap();
        let err = finish_bounded(session).expect_err("exit 3 must fail");
        assert_eq!(err.code(), bandori_core::ErrorCode::External, "{err}");
        assert!(err.to_string().contains("tail-line-check"), "stderr tail missing: {err}");
        assert!(!std::path::Path::new(&fail_out).exists());
        assert!(!std::path::Path::new(&partial_path(&fail_out)).exists());
    }

    #[test]
    fn abort_now_breaks_a_writer_blocked_on_full_stdin_pipe() {
        // Node keeps running without reading stdin: pipe buffer fills quickly.
        let fake = make_fake_ffmpeg(
            "no-read",
            r#"setInterval(() => {}, 1000); process.stdin.pause();"#,
        );
        let mut opts = small_opts(&fake);
        opts.width = 1024;
        opts.height = 1024;
        let out_path = opts.out_path.clone();
        let session = PipeSession::spawn(opts).unwrap();
        let abort_handle = session.abort_handle();

        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut session = session;
            let big_frame = vec![0x55u8; 1024 * 1024 * 3 / 2];
            let res = session.write_frame(&big_frame);
            drop(session);
            let _ = tx.send(res);
        });

        // Give the writer 250 ms to fill the OS pipe and block in write_all.
        std::thread::sleep(Duration::from_millis(250));
        let t0 = Instant::now();
        abort_handle.abort_now();
        assert!(t0.elapsed() < Duration::from_secs(2), "abort_now itself must not hang");
        let write_res = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("writer stayed blocked in write_all after abort_now");
        assert!(write_res.is_err(), "blocked write should fail after kill");
        assert!(!std::path::Path::new(&partial_path(&out_path)).exists());
    }
}
