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
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bandori_audio::{
    MixAudioPlan, lip_sync_from_pcm, lip_sync_from_samples, mix_audio_plan, read_wav,
    read_wav_file,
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

/// `ffmpeg` binary used by the media exports: explicit arg > env > `PATH`.
fn resolve_ffmpeg(ffmpeg_path: Option<String>) -> String {
    if let Some(explicit) = ffmpeg_path
        && !explicit.is_empty()
    {
        return explicit;
    }
    if let Ok(from_env) = std::env::var("BANDORI_FFMPEG_PATH")
        && !from_env.is_empty()
    {
        return from_env;
    }
    "ffmpeg".to_string()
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
pub fn probe_encoders(ffmpeg_path: Option<String>) -> Vec<JsEncoderProbeResult> {
    let ffmpeg = resolve_ffmpeg(ffmpeg_path);
    bandori_media::probe_encoders(&ffmpeg, &resolve_vaapi_device())
        .into_iter()
        .map(JsEncoderProbeResult::from)
        .collect()
}

// ---------------------------------------------------------------------------
// segment planner / story plan
// ---------------------------------------------------------------------------

/// GOP-aligned segment plan as one-line JSON (`SegmentPlan`).
#[napi]
pub fn plan_segments(range_json: String, jobs: u32) -> napi::Result<String> {
    plan_segments_json(&range_json, jobs).map_err(js_error)
}

/// Normalise a 60 Hz StoryPlan timeline (fps default 60, totalFrames filled,
/// beats sorted) and return it as JSON.
#[napi]
pub fn bake_story_plan(story_json: String) -> napi::Result<String> {
    let mut plan: StoryPlan = parse_json(&story_json, "story plan")?;
    if plan.fps == 0 {
        plan.fps = 60;
    }
    plan.total_frames = plan.effective_total_frames();
    plan.beats.sort_by_key(|beat| (beat.start_frame, beat.end_frame));
    to_json(&plan).map_err(js_error)
}

/// `BlackoutCovered` / `Wait` / `IdleHold` static spans as JSON.
#[napi]
pub fn analyze_static_spans_json(plan_json: String) -> napi::Result<String> {
    let plan: StoryPlan = parse_json(&plan_json, "story plan")?;
    let report = dedup_report(&analyze_static_spans(&plan));
    to_json(&report).map_err(js_error)
}

// ---------------------------------------------------------------------------
// lip-sync
// ---------------------------------------------------------------------------

/// Lip-sync envelope (`[0, 1]` per video frame) from interleaved `s16le` PCM.
#[napi]
pub fn compute_lip_sync_from_pcm(pcm: Uint8Array, sample_rate: u32, fps: u32) -> Vec<f32> {
    lip_sync_from_pcm(pcm.as_ref(), sample_rate, fps, 1)
}

/// Lip-sync envelope from a WAV file on disk.
#[napi]
pub fn compute_lip_sync_from_file(path: String, fps: u32) -> napi::Result<Vec<f32>> {
    let data = read_wav_file(&path).map_err(js_error)?;
    Ok(lip_sync_from_samples(
        &data.samples,
        data.spec.sample_rate,
        fps,
        data.spec.channels,
    ))
}

/// Lip-sync envelope from an in-memory buffer (`wav` or raw `s16le` PCM).
#[napi]
pub fn compute_lip_sync_from_bytes(
    bytes: Uint8Array,
    ext: String,
    fps: u32,
) -> napi::Result<Vec<f32>> {
    let normalized = ext.trim_start_matches('.').to_ascii_lowercase();
    match normalized.as_str() {
        "wav" => {
            let data = read_wav(bytes.as_ref()).map_err(js_error)?;
            Ok(lip_sync_from_samples(
                &data.samples,
                data.spec.sample_rate,
                fps,
                data.spec.channels,
            ))
        }
        "pcm" | "s16le" | "raw" => Ok(lip_sync_from_pcm(bytes.as_ref(), 48_000, fps, 1)),
        other => Err(js_error(BandoriError::invalid_argument(format!(
            "unsupported lip-sync input extension: {other} (expected wav or pcm)"
        )))),
    }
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
    });
    sessions()
        .lock()
        .map_err(|_| registry_error())?
        .insert(handle, entry);
    Ok(handle)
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
        let mut state = self.entry.state.lock().map_err(|_| state_error())?;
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
    let entry = lookup_session(handle)?;
    Ok(AsyncTask::new(WriteFrameTask {
        entry,
        frame: frame.as_ref().to_vec(),
        repeat: repeat_count.unwrap_or(1).max(1),
    }))
}

pub struct RepeatFrameTask {
    entry: Arc<PipeEntry>,
    count: u32,
}

impl Task for RepeatFrameTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let mut state = self.entry.state.lock().map_err(|_| state_error())?;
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
    let entry = lookup_session(handle)?;
    Ok(AsyncTask::new(RepeatFrameTask { entry, count }))
}

pub struct FinishPipeTask {
    entry: Arc<PipeEntry>,
}

impl Task for FinishPipeTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let mut state = self.entry.state.lock().map_err(|_| state_error())?;
        let session = state
            .session
            .take()
            .ok_or_else(|| napi::Error::from_reason("pipe session is already finished"))?;
        let report = session.finish().map_err(js_error)?;
        to_json(&report).map_err(js_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Close stdin, wait for FFmpeg and resolve with the `PipeReport` JSON. The
/// handle is retired before the wait so no further writes can race the rename.
#[napi]
pub fn finish_pipe_session_async(handle: u32) -> napi::Result<AsyncTask<FinishPipeTask>> {
    let entry = sessions()
        .lock()
        .map_err(|_| registry_error())?
        .remove(&handle)
        .ok_or_else(|| {
            napi::Error::new(
                Status::InvalidArg,
                format!("unknown pipe session handle: {handle}"),
            )
        })?;
    Ok(AsyncTask::new(FinishPipeTask { entry }))
}

/// Abort a session: flip the lock-free flag *before* touching the session
/// mutex so a worker blocked on stdin can always be cancelled.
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
    if let Ok(mut state) = entry.state.try_lock()
        && let Some(mut session) = state.session.take()
    {
        let _ = session.abort();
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
        let work = self
            .work
            .take()
            .ok_or_else(|| napi::Error::from_reason("task already consumed"))?;
        work().map_err(js_error)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_version_is_stable() {
        assert_eq!(NAPI_PROTOCOL, 1);
        assert_eq!(protocol_version(), 1);
        assert!(!version().is_empty());
    }

    #[test]
    fn plan_segments_exposes_the_core_planner() {
        let json = plan_segments(r#"{"startFrame":0,"endFrame":3600,"fps":30}"#.to_string(), 2)
            .unwrap();
        assert!(json.contains("\"jobs\":2"), "{json}");
        assert!(json.contains("\"totalFrames\":3600"), "{json}");
        assert!(plan_segments("not json".to_string(), 1).is_err());
    }

    #[test]
    fn bake_story_plan_fills_fps_and_total_frames() {
        let json = bake_story_plan(
            r#"{"beats":[{"kind":"say","startFrame":30,"endFrame":60},{"kind":"wait","startFrame":0,"endFrame":30}]}"#
                .to_string(),
        )
        .unwrap();
        assert!(json.contains("\"fps\":60"), "{json}");
        assert!(json.contains("\"totalFrames\":60"), "{json}");
        // Sorted by startFrame: the wait beat comes first.
        let first_wait = json.find("\"wait\"").unwrap();
        let first_say = json.find("\"say\"").unwrap();
        assert!(first_wait < first_say, "{json}");
    }

    #[test]
    fn analyze_static_spans_json_reports_wait_spans() {
        let json = analyze_static_spans_json(
            r#"{"fps":30,"totalFrames":90,"beats":[{"kind":"wait","startFrame":0,"endFrame":60}]}"#
                .to_string(),
        )
        .unwrap();
        assert!(json.contains("\"Wait\""), "{json}");
        assert!(json.contains("\"totalFrames\":90"), "{json}");
    }

    #[test]
    fn lip_sync_from_pcm_is_normalised() {
        let sample_rate = 48_000u32;
        let samples: Vec<i16> = (0..sample_rate)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.6 * 32767.0) as i16
            })
            .collect();
        let pcm: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let values = compute_lip_sync_from_pcm(Uint8Array::new(pcm), sample_rate, 30);
        assert_eq!(values.len(), 30);
        assert!(values.iter().all(|v| (0.0..=1.0).contains(v)));
        assert!(values.iter().any(|v| *v > 0.3));
    }

    #[test]
    fn lip_sync_from_bytes_rejects_unknown_extensions() {
        let err = compute_lip_sync_from_bytes(Uint8Array::new(vec![0u8; 16]), "ogg".to_string(), 30)
            .unwrap_err();
        assert!(err.reason.contains("unsupported"), "{}", err.reason);
    }

    #[test]
    fn ffmpeg_resolution_prefers_explicit_then_env() {
        assert_eq!(resolve_ffmpeg(Some("C:/ffmpeg.exe".to_string())), "C:/ffmpeg.exe");
        assert_eq!(resolve_ffmpeg(None), resolve_ffmpeg(Some(String::new())));
    }

    #[test]
    fn unknown_pipe_handles_are_rejected() {
        assert!(lookup_session(9_999_999).is_err());
        assert!(!abort_pipe_session(9_999_999));
    }
}
