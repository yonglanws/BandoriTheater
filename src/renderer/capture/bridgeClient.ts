/**
 * Host ↔ renderer bridge client.
 *
 * - `BinaryFrameSender`: `/bridge/rs-stream` 16-byte little-endian frame
 *   packets (kinds 1–4) built with the shared `bridgeProtocol` helpers.
 * - `RsStreamClient`: WebSocket transport with 32/16 MiB backpressure and a
 *   module-load-captured `setTimeout` (immune to the VirtualClock).
 * - `createTheaterBridge()` / `installTheaterBridge()`: installs the
 *   `window.__BANDORI_THEATER__` controller contract.
 * - Optional runtime loaders for `live2d.min.js` (Cubism 2.1) and the SIL OFL
 *   UI font — both resolve `false` instead of throwing when unavailable.
 *
 * DOM-free at import time so unit tests can exercise the binary framing.
 */
import {
  BRIDGE_APPEND_OFFSET,
  BRIDGE_CHUNK_FLAG_FIRST,
  BRIDGE_CHUNK_FLAG_LAST,
  BRIDGE_DEFAULT_CHUNK_BYTES,
  BRIDGE_HEADER_BYTES,
  BRIDGE_HIGH_WATER_BYTES,
  BRIDGE_LOW_WATER_BYTES,
  BRIDGE_PIPE_FLAG_DEDUP,
  BRIDGE_RS_STREAM_PATH,
  BRIDGE_TOKEN_QUERY_PARAM,
  BridgeFrameKind,
  chunkFlags,
  encodeBridgePacket,
  makeChunkHeader,
  makePipeFrameHeader,
  makeRepeatFrameHeader,
  makeWriteFileHeader,
  type BandoriTheaterBridge,
  type BridgeFrameHeader,
  type BridgeInitOptions,
  type BridgeInitResult,
  type RenderJobPayload,
  type RenderSummary,
  type RendererDiagnostics,
  type RendererState,
  type ResolvedAssetMap,
} from '../../common/bridgeProtocol.js';
import type { StoryScript } from '../../common/storySchema.js';
import { NATIVE_SET_TIMEOUT, nativeSleep } from './nativeTimers.js';

export const BINARY_WS_HIGH_WATER_BYTES = BRIDGE_HIGH_WATER_BYTES;
export const BINARY_WS_LOW_WATER_BYTES = BRIDGE_LOW_WATER_BYTES;
export const DEFAULT_CHUNK_BYTES = BRIDGE_DEFAULT_CHUNK_BYTES;

// ---------------------------------------------------------------------------
// Pure packet encoders (kinds 1–4)
// ---------------------------------------------------------------------------

/** `kind = 2` — one full I420/NV12 frame packet (`header || payload`). */
export function encodePipeFramePacket(
  streamId: number,
  payload: Uint8Array,
  dedup = false,
): Uint8Array {
  const flags = dedup ? BRIDGE_PIPE_FLAG_DEDUP : 0;
  return encodeBridgePacket(makePipeFrameHeader(streamId, flags), payload);
}

/** `kind = 3` — repeat the previous frame `repeatCount` times (16 B only). */
export function encodeRepeatFramePacket(streamId: number, repeatCount: number): Uint8Array {
  return encodeBridgePacket(makeRepeatFrameHeader(streamId, repeatCount));
}

/** `kind = 1` — write bytes at `offset` (`BRIDGE_APPEND_OFFSET` = append). */
export function encodeWriteFilePacket(
  streamId: number,
  offset: bigint,
  payload: Uint8Array,
): Uint8Array {
  return encodeBridgePacket(makeWriteFileHeader(streamId, offset), payload);
}

/**
 * `kind = 4` — split a frame into `chunkBytes` chunks with FIRST/LAST flags
 * and monotonically increasing `seq` in the 64-bit `offsetOrCountOrSeq` field.
 */
export function encodeChunkedFramePackets(
  streamId: number,
  payload: Uint8Array,
  chunkBytes: number = BRIDGE_DEFAULT_CHUNK_BYTES,
): Uint8Array[] {
  const size = Math.max(1, Math.floor(chunkBytes));
  if (payload.byteLength === 0) {
    return [
      encodeBridgePacket(makeChunkHeader(streamId, 0, chunkFlags(true, true)), new Uint8Array(0)),
    ];
  }
  const packets: Uint8Array[] = [];
  const total = Math.ceil(payload.byteLength / size);
  for (let seq = 0; seq < total; seq += 1) {
    const start = seq * size;
    const end = Math.min(payload.byteLength, start + size);
    const slice = payload.subarray(start, end);
    const flags = chunkFlags(seq === 0, seq === total - 1);
    packets.push(encodeBridgePacket(makeChunkHeader(streamId, seq, flags), slice));
  }
  return packets;
}

/** Chunk flag helper re-exported for callers that inspect headers. */
export const CHUNK_FIRST_FLAG = BRIDGE_CHUNK_FLAG_FIRST;
export const CHUNK_LAST_FLAG = BRIDGE_CHUNK_FLAG_LAST;
export const APPEND_OFFSET = BRIDGE_APPEND_OFFSET;

// ---------------------------------------------------------------------------
// BinaryFrameSender
// ---------------------------------------------------------------------------

export interface FrameTransport {
  send(data: Uint8Array): void;
  readonly bufferedAmount?: number;
  readonly readyState?: number;
}

export type FrameSendTarget = FrameTransport | ((packet: Uint8Array) => void);

export interface BinaryFrameSenderOptions {
  readonly streamId: number;
  readonly chunkBytes?: number;
  /** Default `false` (zero-copy `Arc`); `true` sets `BRIDGE_PIPE_FLAG_DEDUP`. */
  readonly dedup?: boolean;
}

export interface BinaryFrameSenderStats {
  packets: number;
  bytes: number;
  frames: number;
  chunks: number;
  repeatPackets: number;
  repeatedFrames: number;
  writeFilePackets: number;
}

/** Sends `/bridge/rs-stream` binary frames (kinds 1–4) over an injected sink. */
export class BinaryFrameSender {
  readonly streamId: number;
  private readonly target: FrameSendTarget;
  private chunkBytes: number;
  private dedup: boolean;
  private readonly counters: BinaryFrameSenderStats = {
    packets: 0,
    bytes: 0,
    frames: 0,
    chunks: 0,
    repeatPackets: 0,
    repeatedFrames: 0,
    writeFilePackets: 0,
  };

  constructor(target: FrameSendTarget, options: BinaryFrameSenderOptions) {
    if (!Number.isInteger(options.streamId) || options.streamId < 0) {
      throw new RangeError(`streamId must be a non-negative integer (got ${options.streamId})`);
    }
    this.target = target;
    this.streamId = options.streamId;
    this.chunkBytes = Math.max(1, Math.floor(options.chunkBytes ?? BRIDGE_DEFAULT_CHUNK_BYTES));
    this.dedup = options.dedup === true;
  }

  get stats(): BinaryFrameSenderStats {
    return { ...this.counters };
  }

  private emit(packet: Uint8Array): void {
    if (typeof this.target === 'function') {
      this.target(packet);
    } else {
      this.target.send(packet);
    }
    this.counters.packets += 1;
    this.counters.bytes += packet.byteLength;
  }

  /** Send one raw frame (`kind = 2`, or `kind = 4` chunks above `chunkBytes`). */
  sendFrame(payload: Uint8Array, options: { dedup?: boolean; chunkBytes?: number } = {}): number {
    const chunkBytes = Math.max(1, Math.floor(options.chunkBytes ?? this.chunkBytes));
    const dedup = options.dedup ?? this.dedup;
    if (payload.byteLength > chunkBytes) {
      const packets = encodeChunkedFramePackets(this.streamId, payload, chunkBytes);
      for (const packet of packets) this.emit(packet);
      this.counters.frames += 1;
      this.counters.chunks += packets.length;
      return packets.length;
    }
    this.emit(encodePipeFramePacket(this.streamId, payload, dedup));
    this.counters.frames += 1;
    return 1;
  }

  /** Send a `kind = 3` repeat packet for the previous frame. */
  sendRepeat(count: number): number {
    const packet = encodeRepeatFramePacket(this.streamId, count);
    this.emit(packet);
    this.counters.repeatPackets += 1;
    this.counters.repeatedFrames += count;
    return 1;
  }

  /** Send `kind = 1` write-file bytes at `offset` (default append). */
  sendWriteFile(offset: bigint, payload: Uint8Array): number {
    const packet = encodeWriteFilePacket(this.streamId, offset, payload);
    this.emit(packet);
    this.counters.writeFilePackets += 1;
    return 1;
  }

  /** Update the default chunk threshold (clamped to >= 1). */
  setChunkBytes(chunkBytes: number): void {
    this.chunkBytes = Math.max(1, Math.floor(chunkBytes));
  }

  /** Update the default `kind = 2` dedup flag. */
  setDedup(dedup: boolean): void {
    this.dedup = dedup;
  }
}

// ---------------------------------------------------------------------------
// RsStreamClient — WebSocket transport with backpressure
// ---------------------------------------------------------------------------

export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface RsStreamClientOptions {
  readonly url: string;
  readonly token?: string;
  readonly webSocketFactory?: (url: string) => WebSocketLike;
  readonly highWaterBytes?: number;
  readonly lowWaterBytes?: number;
  readonly pollIntervalMs?: number;
}

const WS_OPEN = 1;

/** Append the loopback bridge token as `?token=<hex>` when provided. */
export function withBridgeToken(url: string, token?: string): string {
  if (!token) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${BRIDGE_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`;
}

/** Build the `/bridge/rs-stream` URL from a base origin + token. */
export function buildRsStreamUrl(baseUrl: string, token?: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const path = trimmed.endsWith(BRIDGE_RS_STREAM_PATH)
    ? trimmed
    : `${trimmed}${BRIDGE_RS_STREAM_PATH}`;
  return withBridgeToken(path, token);
}

export class RsStreamClient {
  private readonly options: RsStreamClientOptions;
  private socket: WebSocketLike | null = null;
  private readonly highWater: number;
  private readonly lowWater: number;
  private readonly pollMs: number;
  private frameSender: BinaryFrameSender | null = null;

  constructor(options: RsStreamClientOptions) {
    this.options = options;
    this.highWater = options.highWaterBytes ?? BRIDGE_HIGH_WATER_BYTES;
    this.lowWater = options.lowWaterBytes ?? BRIDGE_LOW_WATER_BYTES;
    this.pollMs = options.pollIntervalMs ?? 8;
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  get sender(): BinaryFrameSender | null {
    return this.frameSender;
  }

  /** Connect and resolve once the socket is open. */
  connect(): Promise<void> {
    const url = withBridgeToken(this.options.url, this.options.token);
    const scope = globalThis as unknown as {
      WebSocket?: new (target: string) => WebSocketLike;
    };
    const WebSocketCtor = scope.WebSocket;
    const factory =
      this.options.webSocketFactory ??
      (WebSocketCtor !== undefined
        ? (target: string): WebSocketLike => new WebSocketCtor(target)
        : undefined);
    if (factory === undefined) {
      return Promise.reject(new Error('RsStreamClient: WebSocket is not available'));
    }
    return new Promise<void>((resolve, reject) => {
      const socket = factory(url);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      const onOpen = () => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        resolve();
      };
      const onError = (event: unknown) => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        reject(new Error(`RsStreamClient: socket error (${String(event)})`));
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    });
  }

  /** Attach a `BinaryFrameSender` for a stream id. */
  createSender(
    streamId: number,
    options: { chunkBytes?: number; dedup?: boolean } = {},
  ): BinaryFrameSender {
    const socket = this.socket;
    if (socket === null) throw new Error('RsStreamClient: connect() first');
    this.frameSender = new BinaryFrameSender(socket, {
      streamId,
      chunkBytes: options.chunkBytes,
      dedup: options.dedup,
    });
    return this.frameSender;
  }

  /** Wait until `bufferedAmount` drops below the low-water mark. */
  async waitForDrain(): Promise<void> {
    const socket = this.socket;
    if (socket === null) return;
    while (socket.bufferedAmount > this.lowWater) {
      await new Promise<void>((resolve) => {
        if (NATIVE_SET_TIMEOUT !== undefined) NATIVE_SET_TIMEOUT(resolve, this.pollMs);
        else resolve();
      });
    }
  }

  /** Send a raw packet, respecting the high-water mark. */
  async send(packet: Uint8Array): Promise<void> {
    const socket = this.socket;
    if (socket === null || socket.readyState !== WS_OPEN) {
      throw new Error('RsStreamClient: socket is not open');
    }
    if (socket.bufferedAmount > this.highWater) {
      await this.waitForDrain();
    }
    socket.send(packet);
  }

  close(code?: number, reason?: string): void {
    this.socket?.close(code, reason);
    this.socket = null;
    this.frameSender = null;
  }
}

// ---------------------------------------------------------------------------
// window.__BANDORI_THEATER__ controller
// ---------------------------------------------------------------------------

/** Renderer driver implemented by `main.ts` / `player.ts`. */
export interface RenderDriver {
  init(options: BridgeInitOptions): Promise<BridgeInitResult>;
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

/** Wrap a `RenderDriver` in the locked `BandoriTheaterBridge` controller. */
export function createTheaterBridge(driver: RenderDriver): BandoriTheaterBridge {
  let ready = false;
  return {
    version: '1',
    get ready() {
      return ready;
    },
    async init(options: BridgeInitOptions): Promise<BridgeInitResult> {
      const result = await driver.init(options);
      ready = true;
      return result;
    },
    loadStory: (story, resolvedAssets) => driver.loadStory(story, resolvedAssets),
    prepareFrame: (videoFrameIndex) => driver.prepareFrame(videoFrameIndex),
    stepFrames: (storySteps, options) => driver.stepFrames(storySteps, options),
    captureFrame: (videoFrameIndex, forceKeyframe) =>
      driver.captureFrame(videoFrameIndex, forceKeyframe),
    renderToEnd: (job) => driver.renderToEnd(job),
    getStaticSceneSignature: () => driver.getStaticSceneSignature(),
    getState: () => driver.getState(),
    getDiagnostics: () => driver.getDiagnostics(),
    abort: (reason) => driver.abort(reason),
    async dispose(): Promise<void> {
      ready = false;
      await driver.dispose();
    },
  };
}

interface TheaterGlobal {
  __BANDORI_THEATER__?: BandoriTheaterBridge;
}

/** Install the controller on `globalThis.__BANDORI_THEATER__`. */
export function installTheaterBridge(bridge: BandoriTheaterBridge): BandoriTheaterBridge {
  (globalThis as TheaterGlobal).__BANDORI_THEATER__ = bridge;
  return bridge;
}

export function getTheaterBridge(): BandoriTheaterBridge | undefined {
  return (globalThis as TheaterGlobal).__BANDORI_THEATER__;
}

/** Helper to build a 16-byte header for a `kind` without payload encoding. */
export function makeHeaderForKind(
  streamId: number,
  kind: BridgeFrameKind,
  options: { flags?: number; offsetOrCountOrSeq?: bigint } = {},
): BridgeFrameHeader {
  switch (kind) {
    case BridgeFrameKind.WriteFileAt:
      return makeWriteFileHeader(streamId, options.offsetOrCountOrSeq ?? BRIDGE_APPEND_OFFSET);
    case BridgeFrameKind.PipeFrame:
      return makePipeFrameHeader(streamId, options.flags ?? 0);
    case BridgeFrameKind.RepeatFrame:
      return makeRepeatFrameHeader(streamId, Number(options.offsetOrCountOrSeq ?? 1n));
    case BridgeFrameKind.PipeFrameChunk:
    default:
      return makeChunkHeader(
        streamId,
        Number(options.offsetOrCountOrSeq ?? 0n),
        options.flags ?? 0,
      );
  }
}

export { BRIDGE_HEADER_BYTES, BRIDGE_RS_STREAM_PATH };

// ---------------------------------------------------------------------------
// WholeFrameWsSender (`P1-19`): 1 binary WS message = 1 full kind=2 frame
// ---------------------------------------------------------------------------

/** Async-capable frame sender accepted by `StoryPlayer`. */
export interface AsyncFrameSender {
  sendFrame(
    payload: Uint8Array,
    options?: { dedup?: boolean; chunkBytes?: number },
  ): number | Promise<number>;
  sendRepeat(count: number): number | Promise<number>;
  flush?(): Promise<void>;
  close?(): void;
}

export interface WholeFrameWsSenderOptions {
  readonly streamId?: number;
  /** Default `false`: sendRepeat(n) resends the last full frame n times (no kind=3 on wire). */
  readonly enableRepeat?: boolean;
  readonly highWaterBytes?: number;
  readonly lowWaterBytes?: number;
  readonly signal?: AbortSignal;
  readonly sendTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

/** Module-load-captured real monotonic clock (immune to page fake timers). */
const NATIVE_NOW_MS: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now.bind(performance)
    : Date.now.bind(Date);

/**
 * Sends every frame as a single binary WS message (`kind = 2` header + full
 * payload, NEVER `kind = 4` chunks) with `bufferedAmount` high/low-water
 * backpressure on real timers, `sendTimeoutMs` deadline, `AbortSignal` support,
 * and immediate failure on socket close/error.
 *
 * Default `enableRepeat: false` expands `sendRepeat(n)` into `n` full-frame
 * `kind = 2` sends so native frame count is exact with zero repeat-fold ambiguity.
 * Call `await sendFrame` / `await sendRepeat` strictly sequentially (`player`
 * awaits them), so packets are sent in exact FIFO order.
 */
export class WholeFrameWsSender implements AsyncFrameSender {
  readonly streamId: number;
  readonly enableRepeat: boolean;

  private readonly socket: WebSocketLike;
  private readonly highWater: number;
  private readonly lowWater: number;
  private readonly signal: AbortSignal | undefined;
  private readonly sendTimeoutMs: number;
  private readonly pollMs: number;
  private lastFrameBytes: Uint8Array | null = null;
  private socketError: Error | null = null;
  private closed = false;
  private sentWholeFrames = 0;
  private repeatPackets = 0;

  constructor(socket: WebSocketLike, options: WholeFrameWsSenderOptions = {}) {
    const streamId = options.streamId ?? 1;
    if (!Number.isInteger(streamId) || streamId < 0) {
      throw new RangeError(`WholeFrameWsSender streamId must be >= 0 (got ${streamId})`);
    }
    this.streamId = streamId;
    this.enableRepeat = options.enableRepeat === true;
    this.socket = socket;
    this.highWater = Math.max(64 * 1024, options.highWaterBytes ?? BRIDGE_HIGH_WATER_BYTES);
    const low = options.lowWaterBytes ?? BRIDGE_LOW_WATER_BYTES;
    this.lowWater = Math.max(0, Math.min(low, this.highWater - 1));
    this.signal = options.signal;
    this.sendTimeoutMs = Math.max(100, options.sendTimeoutMs ?? 30_000);
    this.pollMs = Math.max(1, options.pollIntervalMs ?? 20);
    socket.addEventListener('close', this.onSocketClose);
    socket.addEventListener('error', this.onSocketError);
  }

  private readonly onSocketClose = (): void => {
    if (!this.closed && this.socketError === null) {
      this.socketError = new Error('WholeFrameWsSender: socket closed unexpectedly');
    }
  };

  private readonly onSocketError = (): void => {
    if (!this.closed) this.socketError = new Error('WholeFrameWsSender: socket error');
  };

  get stats(): { wholeFramesSent: number; repeatPacketsSent: number; enableRepeat: boolean } {
    return {
      wholeFramesSent: this.sentWholeFrames,
      repeatPacketsSent: this.repeatPackets,
      enableRepeat: this.enableRepeat,
    };
  }

  private assertSendable(): void {
    if (this.closed) {
      throw this.socketError ?? new Error('WholeFrameWsSender: sender is closed');
    }
    if (this.signal?.aborted) {
      throw this.signal.reason instanceof Error
        ? this.signal.reason
        : new Error('WholeFrameWsSender: aborted');
    }
    if (this.socketError !== null) throw this.socketError;
    if (this.socket.readyState !== WS_OPEN) {
      throw new Error(`WholeFrameWsSender: socket not open (readyState=${this.socket.readyState})`);
    }
  }

  private async waitBelowWater(targetBytes: number, label: string): Promise<void> {
    const deadline = NATIVE_NOW_MS() + this.sendTimeoutMs;
    while (this.socket.bufferedAmount > targetBytes) {
      this.assertSendable();
      if (NATIVE_NOW_MS() >= deadline) {
        throw new Error(
          `WholeFrameWsSender: ${label} timed out after ${this.sendTimeoutMs} ms (bufferedAmount=${this.socket.bufferedAmount})`,
        );
      }
      await nativeSleep(this.pollMs);
    }
    this.assertSendable();
  }

  private async emitWholeFrame(payload: Uint8Array): Promise<void> {
    await this.waitBelowWater(this.highWater, 'backpressure');
    const packet = encodePipeFramePacket(this.streamId, payload, false);
    this.socket.send(packet);
    this.sentWholeFrames += 1;
    // Yield a real macrotask periodically so browser WS/TCP pump, CDP diagnostics
    // and abort() calls are never starved by pure microtask loops on small frames.
    if (this.sentWholeFrames % 8 === 0) await nativeSleep(0);
  }

  async sendFrame(
    payload: Uint8Array,
    _options: { dedup?: boolean; chunkBytes?: number } = {},
  ): Promise<number> {
    // `dedup` is decided by StoryPlayer's static signature before calling here;
    // `chunkBytes` is intentionally ignored — always 1 full kind=2 packet.
    this.assertSendable();
    this.lastFrameBytes = new Uint8Array(payload);
    await this.emitWholeFrame(this.lastFrameBytes);
    return 1;
  }

  async sendRepeat(count: number): Promise<number> {
    const n = Math.max(0, Math.floor(count));
    if (n === 0) return 0;
    this.assertSendable();
    const last = this.lastFrameBytes;
    if (last === null) {
      throw new Error('WholeFrameWsSender: cannot send repeat before first frame');
    }
    if (!this.enableRepeat) {
      for (let i = 0; i < n; i += 1) {
        this.assertSendable();
        await this.emitWholeFrame(last);
      }
      return n;
    }
    await this.waitBelowWater(this.highWater, 'backpressure');
    const packet = encodeBridgePacket(makeRepeatFrameHeader(this.streamId, n));
    this.socket.send(packet);
    this.repeatPackets += 1;
    return 1;
  }

  /** Drain browser pending send queue down to <= 64 KiB (bounded by sendTimeoutMs). */
  async flush(): Promise<void> {
    this.assertSendable();
    const target = Math.min(this.lowWater, 64 * 1024);
    await this.waitBelowWater(target, 'flush');
    await nativeSleep(0);
  }

  /** Remove socket listeners and close the WebSocket gracefully. Idempotent. */
  close(code = 1_000, reason = 'renderToEnd complete'): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.removeEventListener('close', this.onSocketClose);
    this.socket.removeEventListener('error', this.onSocketError);
    try {
      if (this.socket.readyState === WS_OPEN || this.socket.readyState === 0) {
        this.socket.close(code, reason);
      }
    } catch {
      // Ignore close errors on an already-torn-down socket.
    }
    this.lastFrameBytes = null;
  }
}
