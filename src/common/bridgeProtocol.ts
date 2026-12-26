/**
 * Host ↔ Renderer bridge contract — Phase 0 locked (Zod v4).
 *
 * Covers:
 *  - the page-side `window.__BANDORI_THEATER__` controller API,
 *  - the `/bridge/rs-stream` 16-byte little-endian binary frame header (kinds 1–4),
 *  - the JSON control ops multiplexed on the same WebSocket.
 */
import { z } from 'zod';
import type { EncoderBackend, VideoCodec } from './rustTypes.js';
import type { StoryScript } from './storySchema.js';

// ---------------------------------------------------------------------------
// Endpoints & auth
// ---------------------------------------------------------------------------

export const BRIDGE_VERSION = '1' as const;

/** Loopback-only bridge auth header (also accepted as `?token=<hex>`). */
export const BRIDGE_TOKEN_HEADER = 'x-bandori-bridge-token' as const;
export const BRIDGE_TOKEN_QUERY_PARAM = 'token' as const;

/** Per-boot random token: 32 bytes → 64 hex chars. */
export const BRIDGE_TOKEN_BYTES = 32;
export const BRIDGE_TOKEN_HEX_LENGTH = BRIDGE_TOKEN_BYTES * 2;

/** Pipe token returned by `open-pipe`: 16 bytes → 32 hex chars. */
export const BRIDGE_PIPE_TOKEN_HEX_LENGTH = 32;

export const BRIDGE_RS_STREAM_PATH = '/bridge/rs-stream' as const;
export const BRIDGE_WS_PATH = '/bridge/ws' as const;
export const BRIDGE_INVOKE_PREFIX = '/bridge/invoke' as const;
export const BRIDGE_BIN_PREFIX = '/bridge/bin' as const;
export const BRIDGE_RS_ENDPOINT_PATH = '/bridge/rs-endpoint' as const;
export const BRIDGE_PROXY_PREFIX = '/bridge/proxy' as const;

// ---------------------------------------------------------------------------
// /bridge/rs-stream 16-byte LE binary header (kinds 1–4)
// ---------------------------------------------------------------------------
//
//  offset  size  type    field
//  0..4    4     u32 LE  streamId
//  4       1     u8      kind           1 WRITE_FILE_AT | 2 PIPE_FRAME | 3 REPEAT_FRAME | 4 PIPE_FRAME_CHUNK
//  5       1     u8      flags          kind=2: 0x02 PIPE_FLAG_DEDUP | kind=4: 0x01 FIRST, 0x02 LAST
//  6..8    2     u16 LE  reserved       always 0
//  8..16   8     u64 LE  offsetOrCountOrSeq
//  16..    ..    [u8]    payload
// ---------------------------------------------------------------------------

export const BRIDGE_HEADER_BYTES = 16;

export const BRIDGE_FRAME_KINDS = [1, 2, 3, 4] as const;
export type BridgeFrameKind = (typeof BRIDGE_FRAME_KINDS)[number];

export const BridgeFrameKind = {
  WriteFileAt: 1,
  PipeFrame: 2,
  RepeatFrame: 3,
  PipeFrameChunk: 4,
} as const satisfies Record<string, BridgeFrameKind>;

/** `kind = 2`: copy-hash dedup path (default `0` = zero-copy `Arc`). */
export const BRIDGE_PIPE_FLAG_DEDUP = 0x02;
/** `kind = 4`: first chunk of a chunked frame. */
export const BRIDGE_CHUNK_FLAG_FIRST = 0x01;
/** `kind = 4`: final chunk of a chunked frame. */
export const BRIDGE_CHUNK_FLAG_LAST = 0x02;
/** `kind = 1`: `u64::MAX` means "append to the end of the file stream". */
export const BRIDGE_APPEND_OFFSET = 0xffff_ffff_ffff_ffffn;

/** Default chunk size for `kind = 4` (`32 KiB`). */
export const BRIDGE_DEFAULT_CHUNK_BYTES = 32 * 1024;

/** Client-side backpressure watermarks for `BinaryWsClient`. */
export const BRIDGE_HIGH_WATER_BYTES = 32 * 1024 * 1024;
export const BRIDGE_LOW_WATER_BYTES = 16 * 1024 * 1024;

export interface BridgeFrameHeader {
  /** `u32` stream id allocated by `open-file` / `open-pipe`. */
  streamId: number;
  kind: BridgeFrameKind;
  flags: number;
  /** Always `0`; validated on decode. */
  reserved: number;
  /** `kind = 1`: byte offset (`BRIDGE_APPEND_OFFSET` = append); `kind = 2/3`: repeat count; `kind = 4`: chunk seq. */
  offsetOrCountOrSeq: bigint;
}

export function isBridgeFrameKind(value: number): value is BridgeFrameKind {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** Encode a 16-byte little-endian header (no payload). */
export function encodeBridgeHeader(header: BridgeFrameHeader): Uint8Array {
  const out = new Uint8Array(BRIDGE_HEADER_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, header.streamId >>> 0, true);
  view.setUint8(4, header.kind);
  view.setUint8(5, header.flags & 0xff);
  view.setUint16(6, 0, true);
  view.setBigUint64(8, BigInt.asUintN(64, header.offsetOrCountOrSeq), true);
  return out;
}

/** Decode a 16-byte little-endian header starting at `byteOffset`. */
export function decodeBridgeHeader(bytes: Uint8Array, byteOffset = 0): BridgeFrameHeader {
  if (byteOffset < 0 || bytes.byteLength - byteOffset < BRIDGE_HEADER_BYTES) {
    throw new RangeError(
      `Bridge header requires ${BRIDGE_HEADER_BYTES} bytes (got ${bytes.byteLength - byteOffset})`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, BRIDGE_HEADER_BYTES);
  const streamId = view.getUint32(0, true);
  const rawKind = view.getUint8(4);
  if (!isBridgeFrameKind(rawKind)) {
    throw new RangeError(`Invalid bridge frame kind: ${rawKind}`);
  }
  const flags = view.getUint8(5);
  const reserved = view.getUint16(6, true);
  const offsetOrCountOrSeq = view.getBigUint64(8, true);
  return { streamId, kind: rawKind, flags, reserved, offsetOrCountOrSeq };
}

/** Encode `header || payload` into a single packet. */
export function encodeBridgePacket(header: BridgeFrameHeader, payload?: Uint8Array): Uint8Array {
  const payloadLength = payload?.byteLength ?? 0;
  const out = new Uint8Array(BRIDGE_HEADER_BYTES + payloadLength);
  out.set(encodeBridgeHeader(header), 0);
  if (payload !== undefined && payloadLength > 0) out.set(payload, BRIDGE_HEADER_BYTES);
  return out;
}

/** `kind = 1` — write MP4 bytes at `offset` (`BRIDGE_APPEND_OFFSET` = append). */
export function makeWriteFileHeader(
  streamId: number,
  offset: bigint = BRIDGE_APPEND_OFFSET,
): BridgeFrameHeader {
  return {
    streamId,
    kind: BridgeFrameKind.WriteFileAt,
    flags: 0,
    reserved: 0,
    offsetOrCountOrSeq: offset,
  };
}

/** `kind = 2` — one full NV12 / I420 frame (`flags = BRIDGE_PIPE_FLAG_DEDUP` for copy-hash dedup). */
export function makePipeFrameHeader(streamId: number, flags = 0): BridgeFrameHeader {
  return { streamId, kind: BridgeFrameKind.PipeFrame, flags, reserved: 0, offsetOrCountOrSeq: 1n };
}

/** `kind = 3` — repeat the previous frame `repeatCount` times (payload is empty). */
export function makeRepeatFrameHeader(streamId: number, repeatCount: number): BridgeFrameHeader {
  if (!Number.isInteger(repeatCount) || repeatCount < 1) {
    throw new RangeError(`repeatCount must be an integer >= 1 (got ${repeatCount})`);
  }
  return {
    streamId,
    kind: BridgeFrameKind.RepeatFrame,
    flags: 0,
    reserved: 0,
    offsetOrCountOrSeq: BigInt(repeatCount),
  };
}

/** `kind = 4` — chunk `seq` of a frame split across WS messages. */
export function makeChunkHeader(streamId: number, seq: number, flags: number): BridgeFrameHeader {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new RangeError(`chunk seq must be an integer >= 0 (got ${seq})`);
  }
  return {
    streamId,
    kind: BridgeFrameKind.PipeFrameChunk,
    flags: flags & 0xff,
    reserved: 0,
    offsetOrCountOrSeq: BigInt(seq),
  };
}

/** Compose `kind = 4` chunk flags. */
export function chunkFlags(isFirst: boolean, isLast: boolean): number {
  return (isFirst ? BRIDGE_CHUNK_FLAG_FIRST : 0) | (isLast ? BRIDGE_CHUNK_FLAG_LAST : 0);
}

/** Expected payload size of one raw frame for the given pixel format. */
export function bridgeFrameBytes(
  width: number,
  height: number,
  format: 'nv12' | 'yuv420p' | 'rgba',
): number {
  if (format === 'rgba') return width * height * 4;
  return (width * height * 3) / 2;
}

// ---------------------------------------------------------------------------
// JSON control ops multiplexed on `/bridge/rs-stream`
// ---------------------------------------------------------------------------

export const BRIDGE_WS_OPS = [
  'ping',
  'open-file',
  'open-pipe',
  'attach-pipe',
  'repeat-frame',
  'close',
  'abort',
  'async-error',
] as const;
export type BridgeWsOp = (typeof BRIDGE_WS_OPS)[number];

export interface BridgePingMessage {
  op: 'ping';
  requestId?: string;
  t?: number;
}

export interface BridgePongMessage {
  op: 'pong';
  requestId?: string;
  t?: number;
}

export interface BridgeOpenFileMessage {
  op: 'open-file';
  requestId?: string;
  path: string;
  streamId?: number;
}

export interface BridgeOpenFileResult {
  op: 'open-file';
  requestId?: string;
  streamId: number;
}

export interface BridgeOpenPipeMessage {
  op: 'open-pipe';
  requestId?: string;
  streamId?: number;
  outPath?: string;
  width: number;
  height: number;
  fps: number;
  format: 'nv12' | 'yuv420p' | 'rgba';
  codec?: VideoCodec;
  encoder?: EncoderBackend;
  /** Default `30` — single source of truth. */
  crf?: number;
  /** Default `true`. */
  dedup?: boolean;
}

export interface BridgeOpenPipeResult {
  op: 'open-pipe';
  requestId?: string;
  streamId: number;
  /** 32-hex (16 bytes) capability token for `attach-pipe`. */
  pipeToken: string;
  frameBytes: number;
  crf: number;
  dedup: boolean;
}

export interface BridgeAttachPipeMessage {
  op: 'attach-pipe';
  requestId?: string;
  streamId: number;
  pipeToken: string;
}

export interface BridgeRepeatFrameMessage {
  op: 'repeat-frame';
  streamId: number;
  count?: number;
}

export interface BridgeCloseMessage {
  op: 'close';
  requestId?: string;
  streamId: number;
}

export interface BridgeAbortMessage {
  op: 'abort';
  streamId: number;
  reason?: string;
}

/** Server-pushed on async write failure so client ack queues stay aligned. */
export interface BridgeAsyncErrorMessage {
  op: 'async-error';
  streamId: number;
  message: string;
}

export interface BridgeOkResult {
  op: 'attach-pipe' | 'repeat-frame' | 'close' | 'abort';
  requestId?: string;
  streamId: number;
  ok: boolean;
}

export type BridgeWsMessage =
  | BridgePingMessage
  | BridgePongMessage
  | BridgeOpenFileMessage
  | BridgeOpenFileResult
  | BridgeOpenPipeMessage
  | BridgeOpenPipeResult
  | BridgeAttachPipeMessage
  | BridgeRepeatFrameMessage
  | BridgeCloseMessage
  | BridgeAbortMessage
  | BridgeAsyncErrorMessage
  | BridgeOkResult;

export const BridgeAsyncErrorMessageSchema = z.object({
  op: z.literal('async-error'),
  streamId: z.number().int().min(0),
  message: z.string(),
});

export const BridgeOpenPipeResultSchema = z.object({
  op: z.literal('open-pipe'),
  requestId: z.string().optional(),
  streamId: z.number().int().min(0),
  pipeToken: z.string().regex(/^[0-9a-f]{32}$/, 'Expected 32-hex pipe token'),
  frameBytes: z.number().int().positive(),
  crf: z.number().int(),
  dedup: z.boolean(),
});

// ---------------------------------------------------------------------------
// Page-side controller API: window.__BANDORI_THEATER__
// ---------------------------------------------------------------------------

export type PreferredPixelFormat = 'nv12' | 'yuv420p';

export interface BridgeInitOptions {
  /** Output width (1920 or 1280). */
  width: number;
  height: number;
  /** Encode FPS (24 / 25 / 30 / 60); VirtualClock is always 60 Hz internally. */
  fps: number;
  /** Clamped to `[2, 4]`, default 4. */
  pboRingSize: number;
  /** e.g. `"/sdk/live2d.min.js"`. */
  cubism2SdkUrl: string;
  cubism4SdkUrl?: string;
  /** e.g. `"/fonts/JiangChengYuanTi_500W.ttf"`. */
  fontUrl: string;
  /** Passed via query param / boot payload. */
  bridgeToken: string;
  /** e.g. `"ws://127.0.0.1:<ephemeral>/bridge/rs-stream"`. */
  rsStreamUrl?: string;
  preferredPixelFormat: PreferredPixelFormat;
  /** Loopback URL of precomputed 60 Hz lip-sync track JSON map, fetched once per story load. */
  lipSyncTracksUrl?: string;
}

export interface BridgeInitResult {
  webglRenderer: string;
  cubism2Loaded: boolean;
  cubism4Loaded: boolean;
}

/** One resolved Live2D costume, keyed in `ResolvedAssetMap.characters` by `String(characterId)`. */
export interface ResolvedCharacterAsset {
  characterId: number;
  costumeType: string;
  bundleKey: string;
  runtime: 'cubism2' | 'cubism4';
  /** URL of the synthesized `.model.json` served by the host. */
  modelJsonUrl: string;
  mocUrl?: string;
  textureUrls: string[];
  physicsUrl?: string;
  motionNames: string[];
  expressionNames: string[];
  idleExpressionName: string;
  displayName?: string;
  accentColor?: string;
}

/** One resolved background, keyed in `ResolvedAssetMap.backgrounds` by `bgId`. */
export interface ResolvedBackgroundAsset {
  bgId: string;
  bundleKey: string;
  imageUrl: string;
  width: number;
  height: number;
  anamorphic: boolean;
  displayAspectRatio: number;
}

/** One resolved audio asset, keyed by BGM id (`ResolvedAssetMap.bgm`) or `bundle:se` (`ResolvedAssetMap.se`). */
export interface ResolvedAudioAsset {
  id: string;
  url: string;
  durationSec?: number;
  volume?: number;
}

/** Everything `loadStory()` needs to render a `StoryScript` without touching the network. */
export interface ResolvedAssetMap {
  characters: Record<string, ResolvedCharacterAsset>;
  backgrounds: Record<string, ResolvedBackgroundAsset>;
  bgm: Record<string, ResolvedAudioAsset>;
  se: Record<string, ResolvedAudioAsset>;
  fonts?: { uiFontUrl?: string };
}

/** Optional per-job WebSocket whole-frame push config for `renderToEnd` (`P1-19`). */
export interface BridgeWsJobOptions {
  /** Full loopback ws:// URL including any token query string. */
  url: string;
  streamId?: number;
  /** Default `false`: sendRepeat(n) resends last whole frame n times as kind=2. */
  enableRepeat?: boolean;
  /** Default `true`: close browser WS after flush when renderToEnd finishes. */
  closeWhenDone?: boolean;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  /**
   * Pixel source for `bridgeWs` (`P1-19`): `'tab-display'` (default) captures the
   * composited browser tab including DOM `StoryOverlay` dialogue/telop/icons via
   * `getDisplayMedia`; `'webgl-rt'` captures only the WebGL stage into `captureRT`.
   */
  captureSource?: 'tab-display' | 'webgl-rt';
}

export interface RenderJobPayload {
  jobId: string;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  crf: number;
  totalVideoFrames: number;
  pixelFormat: PreferredPixelFormat;
  pboRingSize: number;
  /** Optional parallel-segment window (inclusive start, exclusive end). */
  segment?: { index: number; startFrame: number; endFrame: number };
  /** Force a keyframe every N video frames (frame 0 is always a keyframe). */
  keyframeIntervalFrames?: number;
  /** When set, renderToEnd creates a WholeFrameWsSender to this URL for the job. */
  bridgeWs?: BridgeWsJobOptions;
}

export interface RenderSummary {
  jobId: string;
  totalVideoFrames: number;
  renderedFrames: number;
  repeatedFrames: number;
  totalBytes: number;
  elapsedMs: number;
  outputFile?: string;
  webglRenderer?: string;
  /** Logical video frames emitted to the frame sender (rendered + repeated). */
  framesSent?: number;
  /** First-observed beatIndex timestamps at video frame boundaries (for host beatStartMs). */
  beatTimings?: Array<{ beatIndex: number; storyMs: number; videoMs: number }>;
  /** Actual pixel source used when `job.bridgeWs` was set (`P1-19`). */
  captureSource?: string;
  /** Negotiated tab-capture track settings when `captureSource === 'tab-display'`. */
  captureTrack?: { width?: number; height?: number; frameRate?: number; displaySurface?: string };
  aborted?: boolean;
}

export interface RendererState {
  phase: string;
  storyFrame: number;
  videoFrame: number;
  totalVideoFrames: number;
  lastError?: string;
}

export interface RendererDiagnostics {
  webglRenderer: string;
  cubism2Loaded: boolean;
  cubism4Loaded: boolean;
  storyFrame: number;
  videoFrame: number;
  totalVideoFrames: number;
  renderedFrames: number;
  repeatedFrames: number;
  bytesSent: number;
  pboRingSize: number;
  pixelFormat: PreferredPixelFormat;
  lastError?: string;
  timings?: Record<string, number>;
}

/**
 * `window.__BANDORI_THEATER__` — installed by the renderer at boot and driven by
 * the host `/bridge/ws` JSON handler under Direct Chromium (no CDP evaluate).
 */
export interface BandoriTheaterBridge {
  readonly version: '1';
  readonly ready: boolean;
  init(opts: BridgeInitOptions): Promise<BridgeInitResult>;
  loadStory(
    story: StoryScript,
    resolvedAssets: ResolvedAssetMap,
  ): Promise<{ estimatedFrames: number }>;
  prepareFrame(videoFrameIndex: number): Promise<void>;
  stepFrames(
    storySteps: number,
    options?: { render?: boolean },
  ): Promise<{ storyFrame: number; storyMs: number }>;
  captureFrame(
    videoFrameIndex: number,
    forceKeyframe?: boolean,
  ): Promise<{ repeated: boolean; bytes: number }>;
  renderToEnd(job: RenderJobPayload): Promise<RenderSummary>;
  getStaticSceneSignature(): string;
  getState(): RendererState;
  getDiagnostics(): RendererDiagnostics;
  abort(reason?: string): Promise<void>;
  dispose(): Promise<void>;
}

declare global {
  var __BANDORI_THEATER__: BandoriTheaterBridge | undefined;
}
