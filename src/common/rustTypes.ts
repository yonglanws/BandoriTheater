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

export const ENCODER_BACKENDS = ['auto', 'nvidia', 'intel', 'amd', 'videotoolbox', 'cpu'] as const;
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

/** Returned by `startBridgeServer` — ephemeral loopback port, never `server.port`. */
export interface BridgeServerInfo {
  host: string;
  port: number;
  /** Always `/bridge/rs-stream`. */
  path: string;
  /** `ws://127.0.0.1:<port>/bridge/rs-stream` */
  url: string;
  /** 64-hex (32 random bytes) per-boot token checked via constant-time compare. */
  token: string;
}

export interface BridgeServerOptions {
  /** Host API port that MUST be rejected (default `9882`). */
  rejectPort?: number;
  /** Fixed token for tests; random 32-byte hex when omitted. */
  token?: string;
  host?: string;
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

export interface LipSyncEnvelope {
  fps: number;
  /** Normalized RMS envelope in `[0, 1]`, one value per video frame. */
  values: number[];
}

/** NAPI-RS addon surface — camelCase, async methods return Promises. */
export interface BandoriNativeAddon {
  version(): string;
  /** Cached (`OnceLock`) by `(ffmpeg, codec, backend, lowPower, vaapiDevice)`. */
  probeEncoders(ffmpegPath?: string): EncoderProbeResult[];
  /** `MIN_SEGMENT_FRAMES = 300`, enforces `jobs >= 1`. */
  planSegments(rangeJson: string, jobs: number): string;
  /** 60 Hz StoryPlan timeline JSON. */
  bakeStoryPlan(storyJson: string): string;
  /** `BlackoutCovered` / `Wait` / `IdleHold` static spans. */
  analyzeStaticSpansJson(planJson: string): string;
  /** `pcm` is any `Uint8Array` (a Node `Buffer` is assignable). */
  computeLipSyncFromPcm(pcm: Uint8Array, sampleRate: number, fps: number): number[];
  computeLipSyncFromFile(path: string, fps: number): number[];
  computeLipSyncFromBytes(bytes: Uint8Array, ext: string, fps: number): number[];
  /** Returns a `sessionHandle` (defaults `crf = 30`, `dedup = true`). */
  openPipeSession(optsJson: string): number;
  writePipeFrameAsync(handle: number, frame: Uint8Array, repeatCount?: number): Promise<number>;
  repeatPipeFrameAsync(handle: number, count: number): Promise<number>;
  /** Atomic `*.partial.mp4` → rename + report JSON. */
  finishPipeSessionAsync(handle: number): Promise<string>;
  /** Lock-free `PipeAbortHandle::abort_now()` BEFORE taking the mutex. */
  abortPipeSession(handle: number): boolean;
  /** Rejects the host API port; constant-time token check. */
  startBridgeServer(optsJson: string): BridgeServerInfo;
  getBridgeServerInfo(): BridgeServerInfo | null;
  stopBridgeServer(): boolean;
  mixAudioPlanAsync(planJson: string, outPath: string): Promise<string>;
  mixWavAsync(specJson: string, outPath: string): Promise<string>;
  /** BT.709 VUI BSF + `maxOutputMbps` gate. */
  runRemuxAsync(specJson: string): Promise<string>;
  /** Lossless `ffconcat -c:v copy` + VUI BSF + AAC mux (`ffmpegPath` -> Rust `Option<String>`). */
  concatSegmentsAsync(specJson: string, ffmpegPath?: string | null): Promise<string>;
}

/** Result envelope of the standalone `bandori-export-rs` CLI (single-line JSON stdout). */
export interface BandoriCliResult<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}
