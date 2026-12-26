/**
 * Host ↔ Rust NAPI-RS contract (`native/bandori-export-rs`).
 *
 * `bandori-napi` (`bandori-export-napi.node`, camelCase) and `bandori-cli`
 * (`bandori-export-rs`, kebab-case flags, 1-line JSON stdout) expose identical
 * semantics. Defaults declared here are the single source of truth shared with
 * `bandori-core` / `bandori-encode` / `bandori-bridge`.
 */

export const PIPE_FORMATS = ['yuv420p', 'nv12', 'rgba', 'mjpeg'] as const;
export type PipeFormat = (typeof PIPE_FORMATS)[number];

export const ENCODER_BACKENDS = [
  'auto',
  'nvidia',
  'intel',
  'amd',
  'videotoolbox',
  'cpu',
  'vaapi',
  'qsv',
] as const;
export type EncoderBackend = (typeof ENCODER_BACKENDS)[number];

export const VIDEO_CODECS = ['h264', 'hevc'] as const;
export type VideoCodec = (typeof VIDEO_CODECS)[number];

/** Single source of truth for native + host defaults. */
export const RUST_EXPORT_DEFAULTS = {
  crf: 30,
  dedup: true,
  queuedFrames: 8,
  recycleSlots: 10,
  sampleRate: 48000,
  channels: 2,
  /** `bandori-core::MIN_SEGMENT_FRAMES` */
  minSegmentFrames: 300,
  /** Parallel segments only kick in at or above this frame count. */
  minParallelSegmentFrames: 1800,
} as const;

export interface EncoderProbeResult {
  codec: VideoCodec;
  backend: Exclude<EncoderBackend, 'auto'>;
  /** FFmpeg encoder name, e.g. `h264_nvenc`, `hevc_qsv`, `libx264`. */
  encoder: string;
  available: boolean;
  hardware: boolean;
  lowPower: boolean;
  device?: string;
  reason?: string;
}

export interface PipeSessionOptions {
  outPath: string;
  width: number;
  height: number;
  fps: number;
  format: PipeFormat;
  codec: VideoCodec;
  encoder: EncoderBackend;
  /** Default `30` (`RUST_EXPORT_DEFAULTS.crf`). */
  crf?: number;
  /** Default `true` (`RUST_EXPORT_DEFAULTS.dedup`). */
  dedup?: boolean;
  ffmpegPath?: string;
  vaapiDevice?: string;
  maxOutputMbps?: number;
  lowPower?: boolean;
  /** Called with the final report JSON when the session is finished. */
  reportPath?: string;
}

export interface SegmentRange {
  startFrame: number;
  endFrame: number;
  fps: number;
}

export interface SegmentPlan {
  jobs: number;
  totalFrames: number;
  segments: Array<{
    index: number;
    startFrame: number;
    endFrame: number;
    frameCount: number;
  }>;
}

export interface MixAudioPlanRequest {
  sampleRate: number;
  channels: number;
  totalFrames: number;
  fps: number;
  bgm?: Array<{
    path: string;
    startSec: number;
    durationSec: number;
    volume: number;
    fadeInSec?: number;
    fadeOutSec?: number;
    loop?: boolean;
  }>;
  se?: Array<{ path: string; atSec: number; volume: number }>;
  voice?: Array<{ path: string; atSec: number; volume: number }>;
  outPath: string;
}

/** Result of `mix-wav` / `mixWavAsync` (`bandori-audio::MixReport` JSON). */
export interface MixWavReport {
  outPath: string;
  sampleRate: number;
  channels: number;
  samples: number;
  durationSec: number;
  bgmTracks: number;
  seTracks: number;
  voiceTracks: number;
  warnings: string[];
  /** Source paths that failed WAV decode and were skipped by Rust mixer. */
  failedCues?: string[];
  /** Number of dropped cues; `> 0` means tracks are missing from the mix. */
  droppedCueCount?: number;
  bytes: number;
}

export interface LipSyncEnvelope {
  fps: number;
  /** Normalized RMS envelope in `[0, 1]`, one value per video frame. */
  values: number[];
}

/** Precomputed 60 Hz mouth-opening track (`compute_lip_sync_track_from_file`). */
export interface LipSyncTrackData {
  readonly values: readonly number[];
  /** Frame interval in ms (`1000 / 60`). */
  readonly frameMs: number;
  /** 60 Hz frame index from which the mouth is fully released (all values >= index are 0). */
  readonly releaseStep: number;
}

/**
 * NAPI-RS addon surface — camelCase, async `AsyncTask` methods return Promises.
 *
 * Mirrors `native/bandori-export-rs/crates/bandori-napi/src/lib.rs` `#[napi]`
 * functions one-for-one (snake_case in Rust becomes camelCase on JS). The
 * `/bridge/rs-stream` WebSocket server lives in Node, not in this addon.
 */
export interface BandoriNativeAddon {
  version(): string;
  protocolVersion(): number;
  /** Cached (`OnceLock`) by `(ffmpeg, codec, backend, lowPower, vaapiDevice)`. */
  probeEncoders(ffmpegPath?: string | null): EncoderProbeResult[];
  /** `MIN_SEGMENT_FRAMES`, enforces `jobs >= 1`; returns `SegmentPlan` JSON string. */
  planSegments(rangeJson: string, jobs: number): string;
  /** 60 Hz StoryPlan timeline JSON string. */
  bakeStoryPlan(storyJson: string): string;
  /** `BlackoutCovered` / `Wait` / `IdleHold` static spans report JSON string. */
  analyzeStaticSpansJson(planJson: string): string;
  /** `pcm` is any `Uint8Array` (a Node `Buffer` is assignable); returns plain JS `number[]`. */
  computeLipSyncFromPcm(pcm: Uint8Array, sampleRate: number, fps: number): number[];
  computeLipSyncFromFile(path: string, fps: number): number[];
  computeLipSyncFromBytes(bytes: Uint8Array, ext: string, fps: number): number[];
  /** Returns JSON string `{ values, frameMs, releaseStep }` (`LipSyncTrackData`). */
  computeLipSyncTrackFromFile(path: string): string;
  /** Returns a `sessionHandle` (defaults `crf = 30`, `dedup = true`). */
  openPipeSession(optsJson: string): number;
  writePipeFrameAsync(handle: number, frame: Uint8Array, repeatCount?: number): Promise<number>;
  repeatPipeFrameAsync(handle: number, count: number): Promise<number>;
  /** Atomic `*.partial.mp4` → rename + report JSON string. */
  finishPipeSessionAsync(handle: number): Promise<string>;
  /** Lock-free `PipeAbortHandle::abort_now()` BEFORE taking the mutex; `true` iff handle known. */
  abortPipeSession(handle: number): boolean;
  mixAudioPlanAsync(planJson: string, outPath?: string | null): Promise<string>;
  mixWavAsync(specJson: string, outPath?: string | null): Promise<string>;
  /** BT.709 VUI BSF + `maxOutputMbps` gate (`ffmpegPath` -> Rust `Option<String>`). */
  runRemuxAsync(specJson: string, ffmpegPath?: string | null): Promise<string>;
  /** Lossless `ffconcat -c:v copy` + VUI BSF + AAC mux (`ffmpegPath` -> Rust `Option<String>`). */
  concatSegmentsAsync(specJson: string, ffmpegPath?: string | null): Promise<string>;
}

/**
 * NAPI exports relied on by the host (`BandoriNativeAddon` contract surface).
 * Validated against both the loaded `.node` binary and `lib.rs` `#[napi]` fns.
 */
export const REQUIRED_NAPI_EXPORTS = [
  'version',
  'protocolVersion',
  'probeEncoders',
  'planSegments',
  'bakeStoryPlan',
  'analyzeStaticSpansJson',
  'computeLipSyncFromPcm',
  'computeLipSyncFromFile',
  'computeLipSyncFromBytes',
  'computeLipSyncTrackFromFile',
  'openPipeSession',
  'writePipeFrameAsync',
  'repeatPipeFrameAsync',
  'finishPipeSessionAsync',
  'abortPipeSession',
  'mixAudioPlanAsync',
  'mixWavAsync',
  'runRemuxAsync',
  'concatSegmentsAsync',
] as const satisfies readonly (keyof BandoriNativeAddon)[];

export type RequiredNapiExport = (typeof REQUIRED_NAPI_EXPORTS)[number];

/** Convert a camelCase NAPI method name (`computeLipSyncFromPcm`) to Rust snake_case. */
export function napiExportToSnakeCase(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z0-9]+)/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/** Extract snake_case `pub fn` names exported with `#[napi]` (excludes `#[napi(object)]` structs). */
export function listNativeNapiFunctions(libRsSource: string): string[] {
  const re = /#\s*\[\s*napi(?:\([^)]*\))?\s*\]\s*pub\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  const out = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(libRsSource)) !== null) {
    const name = match[1];
    if (name !== undefined) out.add(name);
  }
  return [...out];
}

/**
 * Static subset guard: returns every `exportNames` entry that has no matching
 * `#[napi] pub fn` in `libRsSource` (catches ghost declarations such as
 * `startBridgeServer` and non-existent sync variants like `writePipeFrame`).
 */
export function findMissingNativeExports(
  exportNames: readonly string[],
  libRsSource: string,
): string[] {
  const native = new Set(listNativeNapiFunctions(libRsSource));
  return exportNames.filter((name) => !native.has(napiExportToSnakeCase(name)));
}

/** Result envelope of the standalone `bandori-export-rs` CLI (single-line JSON stdout). */
export interface BandoriCliResult<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}
