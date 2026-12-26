//! `bandori-napi` — the NAPI-RS addon (`bandori-export-napi.node`).
//!
//! In-process twin of the `bandori-export-rs` CLI: identical semantics, camelCase
//! method names (see `BandoriNativeAddon` in `src/common/rustTypes.ts`). Every
//! fallible export maps a [`BandoriError`] onto a JS exception whose message is
//! `"<code>: <message>"`.
//!
//! The `/bridge/rs-stream` WebSocket server itself lives in the host
//! (`bandori-bridge` only owns the wire contract), so this addon exposes the
//! plan/audio/pipe/media surface and leaves the socket to Node.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bandori_audio::{
    MixAudioPlan, lip_sync_from_pcm, lip_sync_from_samples, mix_audio_plan, read_wav_file,
};
use bandori_core::{
    BandoriError, ErrorCode, Result as BandoriResult, StoryPlan, analyze_static_spans,
    dedup_report, plan_segments_json,
};
use bandori_media::{
    ConcatMixSpec, DEFAULT_VAAPI_DEVICE, EncoderProbeResult, RemuxSpec,
    run_concat_mix, run_remux,
};
use bandori_pipe::{PipeAbortHandle, PipeSession, PipeSessionOptions};
use napi::bindgen_prelude::{AsyncTask, Env, Status, Task, Uint8Array};
use napi_derive::napi;

/// Protocol version reported by the addon (`BandoriNativeAddon` contract).
pub const NAPI_PROTOCOL: u32 = 1;

/// Translate a workspace error into a JS exception.
fn js_error(error: BandoriError) -> napi::Error {
    let status = match error.code() {
        ErrorCode::InvalidArgument | ErrorCode::InvalidInput => Status::InvalidArg,
        ErrorCode::Aborted => Status::Cancelled,
        _ => Status::GenericFailure,
    };
    napi::Error::new(status, error.to_string())
}

fn parse_json<T: serde::de::DeserializeOwned>(json: &str, what: &str) -> napi::Result<T> {
    serde_json::from_str(json)
        .map_err(|error| js_error(BandoriError::Json {
            message: format!("parse {what}"),
            source: error,
        }))
}

fn to_json<T: serde::Serialize>(value: &T) -> BandoriResult<String> {
    Ok(serde_json::to_string(value)?)
}

fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else if let Some(text) = payload.downcast_ref::<&'static str>() {
        (*text).to_string()
    } else {
        "unknown Rust panic payload".to_string()
    }
}

/// Catch panics *inside* Rust before they cross an `extern "C"` boundary.
///
/// `napi` v2 (with `default-features = false`) only emits `catch_unwind` when a
/// macro flag is set, and `AsyncTask::compute` runs on libuv worker threads. An
/// uncaught panic unwinding out of an `extern "C"` callback aborts the entire
/// Node process even under `panic = "unwind"`, so every fallible boundary wraps
/// its body here and surfaces a normal JS `Error` / rejected Promise instead.
fn catch_napi_panic<T, F>(work: F) -> napi::Result<T>
where
    F: FnOnce() -> napi::Result<T>,
{
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
        .map_err(|payload| {
            napi::Error::new(
                Status::GenericFailure,
                format!("Rust panic caught: {}", panic_payload_message(payload)),
            )
        })?
}

/// `ffmpeg` binary used by the media exports: explicit arg > env > `PATH`.
fn resolve_ffmpeg(ffmpeg_path: Option<String>) -> String {
    bandori_media::resolve_ffmpeg_binary(ffmpeg_path.as_deref())
}

/// `vaapiDevice` used by `probeEncoders`: env override > `/dev/dri/renderD128`.
fn resolve_vaapi_device() -> String {
    std::env::var("BANDORI_VAAPI_DEVICE")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_VAAPI_DEVICE.to_string())
}

// ---------------------------------------------------------------------------
// version / encoder probe
// ---------------------------------------------------------------------------

/// Semantic version of the `bandori-export-rs` workspace.
#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Addon protocol version (always `1` for this surface).
#[napi]
pub fn protocol_version() -> u32 {
    NAPI_PROTOCOL
}

/// One row of `probeEncoders()` (camelCase on the JS side).
#[napi(object)]
#[derive(Debug, Clone)]
pub struct JsEncoderProbeResult {
    pub codec: String,
    pub backend: String,
    pub encoder: String,
    pub available: bool,
    pub hardware: bool,
    pub low_power: bool,
    pub device: Option<String>,
    pub reason: Option<String>,
}

impl From<EncoderProbeResult> for JsEncoderProbeResult {
    fn from(result: EncoderProbeResult) -> Self {
        Self {
            codec: result.codec.as_str().to_string(),
            backend: result.backend.as_str().to_string(),
            encoder: result.encoder,
            available: result.available,
            hardware: result.hardware,
            low_power: result.low_power,
            device: result.device,
            reason: result.reason,
        }
    }
}

/// Probe every encoder candidate for `ffmpeg_path` (hardware priority, then
/// the software fallback). Never throws: a failed probe marks every row
/// unavailable with the reason attached.
#[napi]
pub fn probe_encoders(ffmpeg_path: Option<String>) -> napi::Result<Vec<JsEncoderProbeResult>> {
    catch_napi_panic(|| {
        let ffmpeg = resolve_ffmpeg(ffmpeg_path);
        Ok(bandori_media::probe_encoders(&ffmpeg, &resolve_vaapi_device())
            .into_iter()
            .map(JsEncoderProbeResult::from)
            .collect())
    })
}

// ---------------------------------------------------------------------------
// segment planner / story plan
// ---------------------------------------------------------------------------

/// GOP-aligned segment plan as one-line JSON (`SegmentPlan`).
#[napi]
pub fn plan_segments(range_json: String, jobs: u32) -> napi::Result<String> {
    catch_napi_panic(|| plan_segments_json(&range_json, jobs).map_err(js_error))
}

/// Normalise a 60 Hz StoryPlan timeline (fps default 60, totalFrames filled,
/// beats sorted) and return it as JSON.
#[napi]
pub fn bake_story_plan(story_json: String) -> napi::Result<String> {
    catch_napi_panic(|| {
        let mut plan: StoryPlan = parse_json(&story_json, "story plan")?;
        plan.normalize();
        to_json(&plan).map_err(js_error)
    })
}

/// `BlackoutCovered` / `Wait` / `IdleHold` static spans as JSON.
#[napi]
pub fn analyze_static_spans_json(plan_json: String) -> napi::Result<String> {
    catch_napi_panic(|| {
        let plan: StoryPlan = parse_json(&plan_json, "story plan")?;
        let report = dedup_report(&analyze_static_spans(&plan));
        to_json(&report).map_err(js_error)
    })
}

// ---------------------------------------------------------------------------
// lip-sync
// ---------------------------------------------------------------------------

/// Lip-sync envelope (`[0, 1]` per video frame) from interleaved `s16le` PCM.
#[napi]
pub fn compute_lip_sync_from_pcm(
    pcm: Uint8Array,
    sample_rate: u32,
    fps: u32,
) -> napi::Result<Vec<f32>> {
    catch_napi_panic(|| Ok(lip_sync_from_pcm(pcm.as_ref(), sample_rate, fps, 1)))
}

/// Lip-sync envelope from a WAV file on disk.
#[napi]
pub fn compute_lip_sync_from_file(path: String, fps: u32) -> napi::Result<Vec<f32>> {
    catch_napi_panic(|| {
        let data = read_wav_file(&path).map_err(js_error)?;
        Ok(lip_sync_from_samples(
            &data.samples,
            data.spec.sample_rate,
            fps,
            data.spec.channels,
        ))
    })
}

/// Lip-sync envelope from an in-memory buffer (`wav` or raw `s16le` PCM).
#[napi]
pub fn compute_lip_sync_from_bytes(
    bytes: Uint8Array,
    ext: String,
    fps: u32,
) -> napi::Result<Vec<f32>> {
    catch_napi_panic(|| bandori_audio::lip_sync_from_bytes(bytes.as_ref(), &ext, fps).map_err(js_error))
}

/// Guarded panic self-test for release unwind verification (`BANDORI_NAPI_PANIC_SELFTEST=1`).
///
/// Disabled by default (returns `InvalidArg` without panicking) so it cannot be
/// used to crash a production host; when explicitly opted in, it triggers a real
/// Rust slice out-of-bounds panic inside `catch_napi_panic`.
#[napi]
pub fn debug_panic_selftest() -> napi::Result<String> {
    if std::env::var("BANDORI_NAPI_PANIC_SELFTEST").as_deref() != Ok("1") {
        return Err(js_error(BandoriError::invalid_argument(
            "debug_panic_selftest is disabled (set BANDORI_NAPI_PANIC_SELFTEST=1 to opt in)",
        )));
    }
    catch_napi_panic(|| {
        let empty: Vec<u32> = Vec::new();
        let _value = empty[0];
        Ok("unreachable".to_string())
    })
}

/// Precomputed drift-free 60 Hz lip-sync track JSON `{ values, frameMs, releaseStep }`.
#[napi]
pub fn compute_lip_sync_track_from_file(path: String) -> napi::Result<String> {
    catch_napi_panic(|| {
        let data = read_wav_file(&path).map_err(js_error)?;
        let track = bandori_audio::build_lip_sync_track(
            &data.samples,
            data.spec.sample_rate,
            data.spec.channels,
        );
        to_json(&track).map_err(js_error)
    })
}

// ---------------------------------------------------------------------------
// pipe sessions
// ---------------------------------------------------------------------------

struct PipeState {
    session: Option<PipeSession>,
    last_frame: Vec<u8>,
}

struct PipeEntry {
    state: Mutex<PipeState>,
    abort: PipeAbortHandle,
    finishing: AtomicBool,
}

fn remove_session_handle(handle: u32) {
    if let Ok(mut map) = sessions().lock() {
        map.remove(&handle);
    }
}

fn ensure_not_finishing(entry: &PipeEntry) -> napi::Result<()> {
    if entry.finishing.load(Ordering::SeqCst) {
        Err(napi::Error::from_reason("pipe session is finishing or finished"))
    } else {
        Ok(())
    }
}

fn sessions() -> &'static Mutex<HashMap<u32, Arc<PipeEntry>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<u32, Arc<PipeEntry>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);

fn registry_error() -> napi::Error {
    napi::Error::from_reason("pipe session registry is poisoned")
}

fn state_error() -> napi::Error {
    napi::Error::from_reason("pipe session is poisoned")
}

fn lookup_session(handle: u32) -> napi::Result<Arc<PipeEntry>> {
    sessions()
        .lock()
        .map_err(|_| registry_error())?
        .get(&handle)
        .cloned()
        .ok_or_else(|| {
            napi::Error::new(
                Status::InvalidArg,
                format!("unknown pipe session handle: {handle}"),
            )
        })
}

/// Open a pipe session and return its handle (`crf = 30`, `dedup = true` by
/// default via [`PipeSessionOptions`]).
#[napi]
pub fn open_pipe_session(opts_json: String) -> napi::Result<u32> {
    catch_napi_panic(|| {
        let opts: PipeSessionOptions = parse_json(&opts_json, "pipe session options")?;
        let session = PipeSession::spawn(opts).map_err(js_error)?;
        let abort = session.abort_handle();
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::SeqCst);
        let entry = Arc::new(PipeEntry {
            state: Mutex::new(PipeState {
                session: Some(session),
                last_frame: Vec::new(),
            }),
            abort,
            finishing: AtomicBool::new(false),
        });
        sessions()
            .lock()
            .map_err(|_| registry_error())?
            .insert(handle, entry);
        Ok(handle)
    })
}

pub struct WriteFrameTask {
    entry: Arc<PipeEntry>,
    frame: Vec<u8>,
    repeat: u32,
}

impl Task for WriteFrameTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        catch_napi_panic(|| {
            let mut state = self.entry.state.lock().map_err(|_| state_error())?;
            ensure_not_finishing(&self.entry)?;
            let frames_written = {
                let session = state
                    .session
                    .as_mut()
                    .ok_or_else(|| napi::Error::from_reason("pipe session is already finished"))?;
                if self.repeat > 1 {
                    session
                        .write_frame_repeated(&self.frame, self.repeat)
                        .map_err(js_error)?;
                } else {
                    session.write_frame(&self.frame).map_err(js_error)?;
                }
                session.frames_written()
            };
            state.last_frame = std::mem::take(&mut self.frame);
            Ok(frames_written.min(u64::from(u32::MAX)) as u32)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Write one raw frame (optionally repeated `repeat_count` times) on the
/// libuv thread pool. Resolves with the total number of frames written.
#[napi]
pub fn write_pipe_frame_async(
    handle: u32,
    frame: Uint8Array,
    repeat_count: Option<u32>,
) -> napi::Result<AsyncTask<WriteFrameTask>> {
    catch_napi_panic(|| {
        let entry = lookup_session(handle)?;
        ensure_not_finishing(&entry)?;
        Ok(AsyncTask::new(WriteFrameTask {
            entry,
            frame: frame.as_ref().to_vec(),
            repeat: repeat_count.unwrap_or(1).max(1),
        }))
    })
}

pub struct RepeatFrameTask {
    entry: Arc<PipeEntry>,
    count: u32,
}

impl Task for RepeatFrameTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        catch_napi_panic(|| {
            let mut state = self.entry.state.lock().map_err(|_| state_error())?;
            ensure_not_finishing(&self.entry)?;
            if state.last_frame.is_empty() {
                return Err(napi::Error::from_reason(
                    "repeatPipeFrameAsync requires a previously written frame",
                ));
            }
            let last_frame = std::mem::take(&mut state.last_frame);
            let frames_written = {
                let session = state
                    .session
                    .as_mut()
                    .ok_or_else(|| napi::Error::from_reason("pipe session is already finished"))?;
                session
                    .write_frame_repeated(&last_frame, self.count)
                    .map_err(js_error)
                    .map(|()| session.frames_written())
            };
            state.last_frame = last_frame;
            Ok(frames_written?.min(u64::from(u32::MAX)) as u32)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Repeat the previously written frame `count` times.
#[napi]
pub fn repeat_pipe_frame_async(handle: u32, count: u32) -> napi::Result<AsyncTask<RepeatFrameTask>> {
    if count == 0 {
        return Err(js_error(BandoriError::invalid_argument(
            "repeat count must be >= 1",
        )));
    }
    catch_napi_panic(|| {
        let entry = lookup_session(handle)?;
        ensure_not_finishing(&entry)?;
        Ok(AsyncTask::new(RepeatFrameTask { entry, count }))
    })
}

pub struct FinishPipeTask {
    handle: u32,
    entry: Arc<PipeEntry>,
}

impl Task for FinishPipeTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        catch_napi_panic(|| {
            let mut state = self.entry.state.lock().map_err(|_| state_error())?;
            let session = state
                .session
                .take()
                .ok_or_else(|| napi::Error::from_reason("pipe session is already finished"))?;
            let report = session.finish().map_err(js_error)?;
            to_json(&report).map_err(js_error)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        remove_session_handle(self.handle);
        Ok(output)
    }

    fn reject(&mut self, _env: Env, err: napi::Error) -> napi::Result<Self::JsValue> {
        remove_session_handle(self.handle);
        Err(err)
    }

    fn finally(&mut self, _env: Env) -> napi::Result<()> {
        remove_session_handle(self.handle);
        Ok(())
    }
}

impl Drop for FinishPipeTask {
    fn drop(&mut self) {
        // Also runs when the JS side drops/cancels the task without settling,
        // guaranteeing the registry handle never leaks.
        remove_session_handle(self.handle);
    }
}

/// Close stdin, wait for FFmpeg and resolve with the `PipeReport` JSON. The
/// handle STAYS in the registry while finishing so `abortPipeSession` remains
/// effective during the final encode/rename window; new writes are rejected via
/// `entry.finishing` and the handle is reaped on settle/drop.
#[napi]
pub fn finish_pipe_session_async(handle: u32) -> napi::Result<AsyncTask<FinishPipeTask>> {
    catch_napi_panic(|| {
        let entry = lookup_session(handle)?;
        if entry.finishing.swap(true, Ordering::SeqCst) {
            return Err(napi::Error::new(
                Status::InvalidArg,
                format!("pipe session {handle} is already finishing"),
            ));
        }
        Ok(AsyncTask::new(FinishPipeTask { handle, entry }))
    })
}

/// Abort a session: flip the lock-free flag *before* touching the session
/// mutex so a worker blocked on stdin can always be cancelled. Returns `true`
/// iff `handle` was still registered (including while `finish` is in flight).
#[napi]
pub fn abort_pipe_session(handle: u32) -> bool {
    let entry = sessions()
        .lock()
        .ok()
        .and_then(|map| map.get(&handle).cloned());
    let Some(entry) = entry else {
        return false;
    };
    entry.abort.abort_now();
    if let Ok(mut state) = entry.state.try_lock() {
        if let Some(mut session) = state.session.take() {
            let _ = session.abort();
        }
        // Standalone abort (no finish task active) reaps its own registry slot
        // immediately; during finish, FinishPipeTask reaps on settle/drop.
        if !entry.finishing.load(Ordering::SeqCst) {
            drop(state);
            remove_session_handle(handle);
        }
    }
    true
}

// ---------------------------------------------------------------------------
// async media / audio exports (one-line JSON reports)
// ---------------------------------------------------------------------------

pub struct JsonTask {
    work: Option<Box<dyn FnOnce() -> BandoriResult<String> + Send + 'static>>,
}

impl Task for JsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        catch_napi_panic(|| {
            let work = self
                .work
                .take()
                .ok_or_else(|| napi::Error::from_reason("task already consumed"))?;
            work().map_err(js_error)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

fn json_task<F>(work: F) -> AsyncTask<JsonTask>
where
    F: FnOnce() -> BandoriResult<String> + Send + 'static,
{
    AsyncTask::new(JsonTask {
        work: Some(Box::new(work)),
    })
}

fn mix_plan_json(spec_json: String, out_path: Option<String>) -> BandoriResult<String> {
    let plan: MixAudioPlan = serde_json::from_str(&spec_json)?;
    let report = mix_audio_plan(&plan, out_path.as_deref())?;
    to_json(&report)
}

/// Mix a `MixAudioPlan` into a 48 kHz 16-bit PCM WAV; resolves with the
/// `MixReport` JSON. `out_path` overrides `plan.outPath` when provided.
#[napi]
pub fn mix_audio_plan_async(plan_json: String, out_path: Option<String>) -> AsyncTask<JsonTask> {
    json_task(move || mix_plan_json(plan_json, out_path))
}

/// Alias of [`mix_audio_plan_async`] matching the `mixWavAsync` contract.
#[napi]
pub fn mix_wav_async(spec_json: String, out_path: Option<String>) -> AsyncTask<JsonTask> {
    json_task(move || mix_plan_json(spec_json, out_path))
}

/// Stream-copy remux with the BT.709 VUI bitstream filter (CRF transcode when
/// the `maxOutputMbps` gate trips); resolves with the `RemuxReport` JSON.
#[napi]
pub fn run_remux_async(spec_json: String, ffmpeg_path: Option<String>) -> AsyncTask<JsonTask> {
    json_task(move || {
        let spec: RemuxSpec = serde_json::from_str(&spec_json)?;
        let report = run_remux(&resolve_ffmpeg(ffmpeg_path), &spec)?;
        to_json(&report)
    })
}

/// Lossless `ffconcat -c:v copy` concat + VUI BSF + AAC mux; resolves with the
/// `ConcatMixReport` JSON.
#[napi]
pub fn concat_segments_async(spec_json: String, ffmpeg_path: Option<String>) -> AsyncTask<JsonTask> {
    json_task(move || {
        let spec: ConcatMixSpec = serde_json::from_str(&spec_json)?;
        let report = run_concat_mix(&resolve_ffmpeg(ffmpeg_path), &spec)?;
        to_json(&report)
    })
}
