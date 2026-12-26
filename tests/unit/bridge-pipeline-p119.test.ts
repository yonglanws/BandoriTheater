/**
 * Wave 3 `P1-19` unit/integration tests for the grey-release bridge video pipeline:
 * - `WholeFrameWsSender` whole-frame `kind=2` packets (never `kind=4`), repeat expansion,
 *   high/low-water backpressure with real timers, timeout, abort, socket close/error,
 *   flush, idempotent close.
 * - `StoryPlayer.renderToEnd` `bridgeWs` mode (`beatTimings` videoMs/storyMs, static
 *   repeat expansion over wire, overlap PBO drain order, `closeWhenDone`).
 * - `resolvePipeEncoderConfig` mapping (VAAPI -> explicit `cpu` fallback, never QSV).
 * - `RustExporter.pipeApi()` (null in non-NAPI mode; real `.node` session when built).
 * - `runBridgeVideoPipeline` over real loopback TCP/WS: single `finish`, FIFO frame
 *   order, token/path upgrade gate, unexpected kind/text/short-packet protocol fatal
 *   cleanup, outer abort & finish-phase abort cleanup, subsequent run succeeds.
 * - Adapter `execute` DI: `bridge` skips screenshot/parallel paths and muxes pipe MP4,
 *   default remains `'cdp-jpeg'`, env switch works, mid-run abort cleans `jobTempDir`
 *   and never produces final MP4.
 */
import { EventEmitter } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { BandoriConfigSchema, type BandoriConfig } from '../../src/common/configSchema.js';
import {
  BRIDGE_HEADER_BYTES,
  BridgeFrameKind,
  decodeBridgeHeader,
  type RenderJobPayload,
  type RenderSummary,
} from '../../src/common/bridgeProtocol.js';
import { parseStoryScript, type StoryScript } from '../../src/common/storySchema.js';
import type { BandoriNativeAddon } from '../../src/common/rustTypes.js';
import {
  encodePipeFramePacket,
  encodeRepeatFramePacket,
  WholeFrameWsSender,
  type WebSocketLike,
} from '../../src/renderer/capture/bridgeClient.js';
import { StoryPlayer } from '../../src/renderer/player.js';
import { VirtualClock } from '../../src/renderer/engine/virtualClock.js';
import {
  createExportBridgeAdapter,
  resolvePipeEncoderConfig,
  runBridgeVideoPipeline,
  type PageCdpClient,
} from '../../src/host/export/adapter.js';
import { resolveFfmpeg } from '../../src/host/export/ffmpeg.js';
import {
  createRustExporter,
  resolveRustNapiPath,
  type NativePipeApi,
  type NativePipeReport,
} from '../../src/host/export/rustExporter.js';
import type { EncoderFamily } from '../../src/host/export/ffmpeg.js';
import type { DirectChromiumBrowser } from '../../src/host/pool/chromiumLauncher.js';
import type { AssetCache } from '../../src/host/assets/index.js';
import type { TtsClient } from '../../src/host/tts/index.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const tempDirs: string[] = [];
const savedPipelineEnv = process.env['BANDORI_RENDER_PIPELINE'];

afterEach(async () => {
  if (savedPipelineEnv === undefined) delete process.env['BANDORI_RENDER_PIPELINE'];
  else process.env['BANDORI_RENDER_PIPELINE'] = savedPipelineEnv;
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      .catch(() => undefined);
  }
});

async function makeTempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `bandori-p119-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function makeVideoConfig(overrides: Record<string, unknown> = {}): BandoriConfig['video'] {
  return BandoriConfigSchema.parse({
    video: { fps: 30, width: 64, height: 64, encoder: 'cpu', lowPower: false, ...overrides },
    tts: { provider: 'none' },
  }).video;
}

function makeFrameBytes(seq: number, byteLength = (64 * 64 * 3) / 2): Buffer {
  const b = Buffer.alloc(byteLength, 0x5a);
  b.writeUInt32LE(seq, 0);
  return b;
}

// ---------------------------------------------------------------------------
// WholeFrameWsSender with fake socket
// ---------------------------------------------------------------------------

class FakeWsSocket implements WebSocketLike {
  readyState = 1;
  bufferedAmount = 0;
  binaryType = 'nodebuffer';
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  send(data: ArrayBuffer | Uint8Array): void {
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l({ type });
  }
}

describe('P1-19 WholeFrameWsSender', () => {
  it('sends every frame as one whole kind=2 packet (never kind=4 chunks) regardless of chunkBytes/dedup', async () => {
    const socket = new FakeWsSocket();
    const sender = new WholeFrameWsSender(socket, { streamId: 7 });
    const big = new Uint8Array(4096).fill(0x33);
    expect(await sender.sendFrame(big, { dedup: true, chunkBytes: 128 })).toBe(1);
    expect(socket.sent).toHaveLength(1);
    const pkt = socket.sent[0]!;
    expect(pkt.byteLength).toBe(BRIDGE_HEADER_BYTES + big.byteLength);
    const hdr = decodeBridgeHeader(pkt);
    expect(hdr.kind).toBe(BridgeFrameKind.PipeFrame);
    expect(hdr.streamId).toBe(7);
    expect(hdr.flags).toBe(0);
    expect(hdr.offsetOrCountOrSeq).toBe(1n);
    expect(Buffer.compare(Buffer.from(pkt.subarray(16)), Buffer.from(big))).toBe(0);
    sender.close();
  });

  it('default enableRepeat=false expands sendRepeat into full kind=2 frames; rejects repeat before first frame', async () => {
    const socket = new FakeWsSocket();
    const sender = new WholeFrameWsSender(socket);
    await expect(sender.sendRepeat(2)).rejects.toThrow(/before first frame/);
    await expect(sender.sendRepeat(0)).resolves.toBe(0);

    const payload = new Uint8Array([9, 8, 7, 6]);
    await sender.sendFrame(payload);
    expect(await sender.sendRepeat(3)).toBe(3);
    expect(sender.stats).toEqual({ wholeFramesSent: 4, repeatPacketsSent: 0, enableRepeat: false });
    expect(socket.sent).toHaveLength(4);
    for (const pkt of socket.sent) {
      expect(decodeBridgeHeader(pkt).kind).toBe(BridgeFrameKind.PipeFrame);
      expect(Array.from(pkt.subarray(16))).toEqual([9, 8, 7, 6]);
    }

    const repeatSocket = new FakeWsSocket();
    const repeatSender = new WholeFrameWsSender(repeatSocket, { enableRepeat: true });
    await repeatSender.sendFrame(payload);
    expect(await repeatSender.sendRepeat(5)).toBe(1);
    expect(repeatSocket.sent).toHaveLength(2);
    const repeatHdr = decodeBridgeHeader(repeatSocket.sent[1]!);
    expect(repeatHdr.kind).toBe(BridgeFrameKind.RepeatFrame);
    expect(repeatHdr.offsetOrCountOrSeq).toBe(5n);
    sender.close();
    repeatSender.close();
  });

  it('enforces backpressure high/low water marks, sendTimeoutMs, and AbortSignal on real timers', async () => {
    const highWater = 64 * 1024;
    // Timeout path: bufferedAmount stays above highWater.
    const stuck = new FakeWsSocket();
    stuck.bufferedAmount = highWater + 500;
    const stuckSender = new WholeFrameWsSender(stuck, {
      highWaterBytes: highWater,
      lowWaterBytes: 1024,
      sendTimeoutMs: 120,
      pollIntervalMs: 5,
    });
    await expect(stuckSender.sendFrame(new Uint8Array(16))).rejects.toThrow(
      /backpressure timed out/,
    );
    expect(stuck.sent).toHaveLength(0);
    stuckSender.close();

    // Recovery path: bufferedAmount drains below highWater within budget.
    const recovering = new FakeWsSocket();
    recovering.bufferedAmount = highWater + 500;
    const recSender = new WholeFrameWsSender(recovering, {
      highWaterBytes: highWater,
      lowWaterBytes: 1024,
      sendTimeoutMs: 1_000,
      pollIntervalMs: 5,
    });
    setTimeout(() => {
      recovering.bufferedAmount = 512;
    }, 35);
    await expect(recSender.sendFrame(new Uint8Array(8))).resolves.toBe(1);
    expect(recovering.sent).toHaveLength(1);

    // AbortSignal during backpressure rejects promptly with abort reason.
    const ctrl = new AbortController();
    const abortSock = new FakeWsSocket();
    abortSock.bufferedAmount = highWater + 100;
    const abortSender = new WholeFrameWsSender(abortSock, {
      highWaterBytes: highWater,
      sendTimeoutMs: 5_000,
      pollIntervalMs: 5,
      signal: ctrl.signal,
    });
    setTimeout(() => ctrl.abort(new Error('stop pumping')), 25);
    await expect(abortSender.sendFrame(new Uint8Array(8))).rejects.toThrow('stop pumping');
    expect(abortSock.sent).toHaveLength(0);
    recSender.close();
    abortSender.close();
  });

  it('rejects promptly on socket close/error, supports flush drain, and close() is idempotent', async () => {
    const sock = new FakeWsSocket();
    const sender = new WholeFrameWsSender(sock, {
      highWaterBytes: 64 * 1024,
      lowWaterBytes: 4096,
      sendTimeoutMs: 2_000,
    });
    expect(sock.listenerCount('close')).toBe(1);
    expect(sock.listenerCount('error')).toBe(1);

    sock.bufferedAmount = 50_000;
    setTimeout(() => {
      sock.bufferedAmount = 1000;
    }, 30);
    await sender.flush();

    sock.bufferedAmount = 64 * 1024 + 100;
    const pending = sender.sendFrame(new Uint8Array(4));
    setTimeout(() => sock.emit('close'), 20);
    await expect(pending).rejects.toThrow(/socket closed unexpectedly/);

    sender.close(1000, 'bye');
    sender.close(1000, 'bye-again');
    expect(sock.closeCalls).toHaveLength(1);
    expect(sock.listenerCount('close')).toBe(0);
    expect(sock.listenerCount('error')).toBe(0);
    await expect(sender.sendFrame(new Uint8Array(4))).rejects.toThrow(/closed/);

    const errSock = new FakeWsSocket();
    errSock.bufferedAmount = 64 * 1024 + 100;
    const errSender = new WholeFrameWsSender(errSock, {
      highWaterBytes: 64 * 1024,
      sendTimeoutMs: 5_000,
      pollIntervalMs: 5,
    });
    setTimeout(() => errSock.emit('error'), 15);
    await expect(errSender.sendFrame(new Uint8Array(4))).rejects.toThrow(/socket error/);
    errSender.close();

    expect(() => new WholeFrameWsSender(new FakeWsSocket(), { streamId: -1 })).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// StoryPlayer.renderToEnd bridgeWs mode (non-overlap + overlap, no screen draws)
// ---------------------------------------------------------------------------

function makeBridgePlayer(opts: {
  fps: number;
  frameBytes: number;
  staticAfterFrame?: number;
  beats?: number;
  converterMode?: boolean;
}) {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const clock = new VirtualClock();
  const beatsCount = opts.beats ?? 3;
  const beatStoryLengths = Array.from({ length: beatsCount }, (_, i) => 10 + i * 5);
  const sentPackets: Uint8Array[] = [];
  const screenDraws: number[] = [];
  const closeFlag = { closed: false };

  const fakeSocket: WebSocketLike = {
    readyState: 1,
    bufferedAmount: 0,
    binaryType: 'nodebuffer',
    send: (data) => {
      sentPackets.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
    },
    close: () => {
      closeFlag.closed = true;
      (fakeSocket as { readyState: number }).readyState = 3;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };

  const overlapInFlight: Uint8Array[] = [];
  let overlapSeq = 0;
  const fakeConverter =
    opts.converterMode === true
      ? {
          enqueueAsync: async (_tex: unknown): Promise<Uint8Array | null> => {
            const b = new Uint8Array(opts.frameBytes);
            new DataView(b.buffer).setUint32(0, overlapSeq, true);
            overlapSeq += 1;
            overlapInFlight.push(b);
            if (overlapInFlight.length < 4) return null;
            return overlapInFlight.shift() ?? null;
          },
          drainAll: async (): Promise<Uint8Array[]> => overlapInFlight.splice(0),
          discardPending: (): void => {
            overlapInFlight.length = 0;
          },
        }
      : null;

  let convertSeq = 0;
  const stub = player as unknown as Record<string, unknown>;
  Object.assign(stub, {
    clock,
    story: {
      id: 's',
      beats: beatStoryLengths.map((_, i) => ({ id: `b${i}`, kind: 'wait', durationSec: 0.2 })),
    },
    initOptions: { width: 64, height: 64 },
    phase: 'loaded',
    finished: false,
    beatIndex: 0,
    beatFrame: 0,
    sender: null,
    rsStream: null,
    converter: fakeConverter,
    pixelFormat: 'yuv420p',
    lastSignature: '',
    lastFrameBytes: null,
    renderedFrames: 0,
    repeatedFrames: 0,
    bytesSent: 0,
    webglRenderer: 'unit-gl',
    fadeScratch: null,
    prepareFrame: async (vf: number) => {
      (player as unknown as Record<string, unknown>)['videoFrame'] = vf;
    },
    advanceTimelineFrame: () => {
      const p = player as unknown as Record<string, unknown>;
      const fi = clock.frameIndex;
      let acc = 0;
      let bi = 0;
      for (let i = 0; i < beatStoryLengths.length; i += 1) {
        acc += beatStoryLengths[i]!;
        if (fi < acc) {
          bi = i;
          break;
        }
        bi = i + 1;
      }
      p['beatIndex'] = bi;
      if (bi >= beatStoryLengths.length) {
        p['finished'] = true;
        p['phase'] = 'finished';
      }
    },
    updateVisuals: () => undefined,
    renderStage: () => {
      screenDraws.push(1);
    },
    renderStageWithFades: () => {
      // Offscreen captureRT draw (converter path) — track separately from screen draws.
    },
    getCaptureGlTexture: () => ({}) as WebGLTexture,
    convertFrame: async () => {
      const b = new Uint8Array(opts.frameBytes);
      new DataView(b.buffer).setUint32(0, convertSeq, true);
      convertSeq += 1;
      return b;
    },
    getStaticSceneSignature: () => {
      const vf = Number((player as unknown as Record<string, unknown>)['videoFrame'] ?? 0);
      if (opts.staticAfterFrame !== undefined && vf >= opts.staticAfterFrame) return 'static-key';
      return `dyn-${vf}`;
    },
    connectBridgeSocket: async () => fakeSocket,
  });
  return {
    player,
    sentPackets,
    screenDraws,
    clock,
    get fakeSocketClosed() {
      return closeFlag.closed;
    },
  };
}

describe('P1-19 StoryPlayer.renderToEnd bridgeWs stream', () => {
  it('non-overlap emits kind=2 whole frames aligned to storyFrameForVideoFrame, records beatTimings and closes socket', async () => {
    const fps = 25;
    const { player, sentPackets, screenDraws, clock } = makeBridgePlayer({
      fps,
      frameBytes: 96,
      staticAfterFrame: 4,
      beats: 3,
    });
    const summary = await player.renderToEnd({
      jobId: 'job-1',
      outputPath: 'out.mp4',
      width: 64,
      height: 64,
      fps,
      crf: 30,
      pixelFormat: 'yuv420p',
      pboRingSize: 4,
      totalVideoFrames: 500,
      bridgeWs: { url: 'ws://127.0.0.1:1/fake', streamId: 3, enableRepeat: false },
    });

    expect(sentPackets.length).toBeGreaterThan(10);
    expect(sentPackets.length).toBeLessThan(40); // broke after story beats finished, not maxVideoFrames=500
    expect(summary.framesSent).toBe(sentPackets.length);
    expect(summary.renderedFrames + summary.repeatedFrames).toBe(sentPackets.length);
    expect(summary.aborted).toBe(false);
    expect(screenDraws).toHaveLength(0); // stepFrames({render:false}) never drew screen
    for (const pkt of sentPackets) {
      const h = decodeBridgeHeader(pkt);
      expect(h.kind).toBe(BridgeFrameKind.PipeFrame);
      expect(h.streamId).toBe(3);
      expect(pkt.byteLength).toBe(BRIDGE_HEADER_BYTES + 96);
    }
    // Static frames after vf>=4 expanded into full packets identical to last non-static bytes.
    const lastBody = sentPackets[sentPackets.length - 1]!.subarray(16);
    for (let i = 5; i < sentPackets.length; i += 1) {
      expect(Buffer.compare(Buffer.from(sentPackets[i]!.subarray(16)), Buffer.from(lastBody))).toBe(
        0,
      );
    }

    const timings = summary.beatTimings ?? [];
    expect(timings.map((t) => t.beatIndex)).toEqual([0, 1, 2, 3]);
    for (const t of timings) {
      expect(Number.isInteger(t.storyMs)).toBe(true);
      expect(t.storyMs).toBeLessThanOrEqual(clock.nowMs);
    }
    // videoMs strictly at video-frame grid (multiples of 40 ms at 25 fps).
    for (const t of timings) expect(t.videoMs % 40).toBe(0);
    expect(timings[0]!.videoMs).toBe(0);
  });

  it('overlap PBO path drains all in-flight frames in FIFO order with exact framesSent and respects closeWhenDone=false', async () => {
    const { player, sentPackets, screenDraws, fakeSocketClosed } = makeBridgePlayer({
      fps: 30,
      frameBytes: 96,
      converterMode: true,
      beats: 4,
    });
    const summary = await player.renderToEnd({
      jobId: 'job-ov',
      outputPath: 'out.mp4',
      width: 64,
      height: 64,
      fps: 30,
      crf: 30,
      pixelFormat: 'yuv420p',
      pboRingSize: 4,
      totalVideoFrames: 500,
      bridgeWs: { url: 'ws://127.0.0.1:1/fake', closeWhenDone: false },
    });

    expect(fakeSocketClosed).toBe(false); // closeWhenDone=false keeps socket open (sender listener closed)
    expect(sentPackets.length).toBe(summary.framesSent);
    // Story beats 0..3 with lengths 10,15,20,25 -> beatIndex reaches 4 at storyFrame 70 -> vf ~35 at 30fps.
    expect(sentPackets.length).toBeGreaterThan(20);
    const seqs = sentPackets.map((p) => new DataView(p.buffer, p.byteOffset).getUint32(16, true));
    expect(seqs).toEqual(Array.from({ length: sentPackets.length }, (_, i) => i));
    expect(screenDraws).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Encoder mapping & RustExporter.pipeApi
// ---------------------------------------------------------------------------

describe('P1-19 pipe encoder mapping & RustExporter.pipeApi', () => {
  it('maps EncoderFamily to native EncoderBackend values and explicit VAAPI cpu fallback', () => {
    expect(resolvePipeEncoderConfig('software', true)).toEqual({ encoder: 'cpu', lowPower: false });
    expect(resolvePipeEncoderConfig('nvenc', true)).toEqual({ encoder: 'nvidia', lowPower: false });
    expect(resolvePipeEncoderConfig('qsv', true)).toEqual({ encoder: 'intel', lowPower: true });
    expect(resolvePipeEncoderConfig('qsv', false)).toEqual({ encoder: 'intel', lowPower: false });
    expect(resolvePipeEncoderConfig('amf', true)).toEqual({ encoder: 'amd', lowPower: false });
    expect(resolvePipeEncoderConfig('videotoolbox', true)).toEqual({
      encoder: 'videotoolbox',
      lowPower: false,
    });
    const vaapi = resolvePipeEncoderConfig('vaapi', true);
    expect(vaapi).toEqual({ encoder: 'cpu', lowPower: false, fallbackFrom: 'vaapi' });
    expect(vaapi.encoder).not.toBe('intel'); // Rust 'intel' means QSV, not VAAPI
    const allFamilies: EncoderFamily[] = [
      'software',
      'nvenc',
      'qsv',
      'vaapi',
      'amf',
      'videotoolbox',
    ];
    for (const f of allFamilies)
      expect(typeof resolvePipeEncoderConfig(f, false).encoder).toBe('string');
  });

  it('RustExporter.pipeApi() returns null when NAPI disabled/unavailable', () => {
    const exporter = createRustExporter({ useRustExporter: false, useRustNapi: false });
    expect(exporter.pipeApi()).toBeNull();
  });
});

// Real `.node` pipe test via RustExporter.pipeApi (runs whenever built `.node` + ffmpeg exist).
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const napiPath = resolveRustNapiPath({ cwd: REPO_ROOT });
const ffmpegInfo = resolveFfmpeg();
const describeNapi = napiPath === null || ffmpegInfo === null ? describe.skip : describe;

describeNapi('P1-19 RustExporter.pipeApi real NAPI pipe sessions', () => {
  it('streams I420 yuv420p frames to a real MP4 and recovers after abortPipeSession', async () => {
    if (napiPath === null || ffmpegInfo === null) throw new Error('unreachable');
    const require = createRequire(import.meta.url);
    const addon = require(napiPath) as BandoriNativeAddon;
    expect(typeof addon.openPipeSession).toBe('function');

    const dir = await makeTempDir('real-pipe-api');
    const exporter = createRustExporter({ useRustExporter: true, useRustNapi: true, napiPath });
    const api = exporter.pipeApi();
    expect(api).not.toBeNull();
    if (api === null) throw new Error('pipeApi null despite addon');

    const frameLen = (64 * 64 * 3) / 2;
    const out1 = path.join(dir, 'ok.mp4');
    const h1 = api.openPipeSession(
      JSON.stringify({
        outPath: out1,
        width: 64,
        height: 64,
        fps: 30,
        format: 'yuv420p',
        codec: 'h264',
        encoder: 'cpu',
        crf: 28,
        dedup: false,
        lowPower: false,
        ffmpegPath: ffmpegInfo.path,
      }),
    );
    for (let i = 0; i < 6; i += 1) {
      const f = new Uint8Array(frameLen);
      f.fill(16 + i * 20, 0, 64 * 64); // Y plane changing brightness
      f.fill(128, 64 * 64);
      await api.writePipeFrameAsync(h1, f);
    }
    const report1 = JSON.parse(await api.finishPipeSessionAsync(h1)) as NativePipeReport;
    expect(report1.frames).toBe(6);
    expect(report1.outPath).toBe(out1);
    expect(existsSync(out1)).toBe(true);
    expect(existsSync(`${out1}.partial.mp4`)).toBe(false);

    // Abort a second pipe mid-stream, then open & finish a third cleanly (registry healthy).
    const h2 = api.openPipeSession(
      JSON.stringify({
        outPath: path.join(dir, 'aborted.mp4'),
        width: 64,
        height: 64,
        fps: 30,
        format: 'yuv420p',
        codec: 'h264',
        encoder: 'cpu',
        lowPower: false,
        ffmpegPath: ffmpegInfo.path,
      }),
    );
    await api.writePipeFrameAsync(h2, new Uint8Array(frameLen).fill(64));
    expect(api.abortPipeSession(h2)).toBe(true);

    const out3 = path.join(dir, 'after-abort.mp4');
    const h3 = api.openPipeSession(
      JSON.stringify({
        outPath: out3,
        width: 64,
        height: 64,
        fps: 30,
        format: 'yuv420p',
        codec: 'h264',
        encoder: 'cpu',
        lowPower: false,
        ffmpegPath: ffmpegInfo.path,
      }),
    );
    for (let i = 0; i < 3; i += 1) {
      await api.writePipeFrameAsync(h3, new Uint8Array(frameLen).fill(100 + i));
    }
    const report3 = JSON.parse(await api.finishPipeSessionAsync(h3)) as NativePipeReport;
    expect(report3.frames).toBe(3);
    expect(existsSync(out3)).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// runBridgeVideoPipeline over real loopback WS with fake NativePipeApi
// ---------------------------------------------------------------------------

interface FakePipeSession {
  handle: number;
  opts: { outPath: string; width: number; height: number; fps: number };
  seqs: number[];
  bytesWritten: number;
  aborted: boolean;
  finishing: boolean;
}

class FakePipeApi {
  nextHandle = 100;
  readonly sessions = new Map<number, FakePipeSession>();
  readonly openCalls: Array<{ handle: number; json: string }> = [];
  readonly finishCalls: number[] = [];
  readonly abortCalls: number[] = [];
  maxConcurrentWrites = 0;
  concurrentWrites = 0;
  writeDelayMs = 1;
  finishDelayMs = 5;
  onFinishStart?: () => void;

  readonly api: NativePipeApi;

  constructor() {
    this.api = {
      openPipeSession: (optsJson: string): number => {
        const opts = JSON.parse(optsJson) as FakePipeSession['opts'];
        const handle = this.nextHandle++;
        this.openCalls.push({ handle, json: optsJson });
        const s: FakePipeSession = {
          handle,
          opts,
          seqs: [],
          bytesWritten: 0,
          aborted: false,
          finishing: false,
        };
        this.sessions.set(handle, s);
        return handle;
      },
      writePipeFrameAsync: async (handle: number, frame: Uint8Array): Promise<number> => {
        const s = this.sessions.get(handle);
        if (s === undefined || s.aborted || s.finishing) {
          throw new Error(`pipe session ${handle} is closed/aborted/finishing`);
        }
        const b = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
        const copy = Buffer.from(b);
        this.concurrentWrites += 1;
        this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.concurrentWrites);
        try {
          await sleep(this.writeDelayMs);
          await fs.appendFile(`${s.opts.outPath}.partial.mp4`, copy);
          s.seqs.push(copy.readUInt32LE(0));
          s.bytesWritten += copy.byteLength;
        } finally {
          this.concurrentWrites -= 1;
        }
        return s.seqs.length;
      },
      repeatPipeFrameAsync: async (handle: number, count: number): Promise<number> => {
        const s = this.sessions.get(handle);
        return (s?.seqs.length ?? 0) + count;
      },
      finishPipeSessionAsync: (handle: number): Promise<string> => {
        const s = this.sessions.get(handle);
        if (s === undefined || s.finishing) {
          throw new Error(`pipe handle ${handle} invalid or already finishing`);
        }
        s.finishing = true;
        this.finishCalls.push(handle);
        this.onFinishStart?.();
        return (async () => {
          try {
            await sleep(this.finishDelayMs);
            if (s.aborted) throw new Error('pipe finish aborted by signal');
            const partial = `${s.opts.outPath}.partial.mp4`;
            await fs.rename(partial, s.opts.outPath);
            const report: NativePipeReport = {
              outPath: s.opts.outPath,
              width: s.opts.width,
              height: s.opts.height,
              fps: s.opts.fps,
              format: 'yuv420p',
              codec: 'h264',
              encoder: 'cpu',
              crf: 30,
              dedup: false,
              frames: s.seqs.length,
              bytes: s.bytesWritten,
              durationSec: s.seqs.length / s.opts.fps,
              aborted: false,
            };
            return JSON.stringify(report);
          } finally {
            // Mirror native FinishPipeTask Drop/finally: handle leaves registry on settle.
            this.sessions.delete(handle);
          }
        })();
      },
      abortPipeSession: (handle: number): boolean => {
        this.abortCalls.push(handle);
        const s = this.sessions.get(handle);
        if (s === undefined) return false;
        s.aborted = true;
        // Simulate real NAPI: once no write holds lock and !finishing, handle reaped immediately;
        // while finishing, handle stays until finish settles (abort retry catches it or finish cleans).
        if (!s.finishing) {
          this.sessions.delete(handle);
        }
        return true;
      },
    };
  }

  get openSessionCount(): number {
    return this.sessions.size;
  }
}

function makeSummary(
  job: RenderJobPayload,
  framesSent: number,
  extra: Partial<RenderSummary> = {},
): RenderSummary {
  return {
    jobId: job.jobId,
    totalVideoFrames: job.totalVideoFrames,
    renderedFrames: framesSent,
    repeatedFrames: 0,
    totalBytes: framesSent * 64,
    elapsedMs: 50,
    outputFile: job.outputPath,
    framesSent,
    ...extra,
  };
}

function extractJobPayload(expr: string): RenderJobPayload {
  const marker = '.renderToEnd(';
  const idx = expr.indexOf(marker);
  if (idx < 0) throw new Error(`not renderToEnd expr: ${expr.slice(0, 60)}`);
  return JSON.parse(expr.slice(idx + marker.length, expr.length - 1)) as RenderJobPayload;
}

function connectRawWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const onOpen = (): void => {
      ws.off('error', onErr);
      ws.on('error', () => undefined);
      resolve(ws);
    };
    const onErr = (err: Error): void => {
      ws.off('open', onOpen);
      reject(err);
    };
    ws.once('open', onOpen);
    ws.once('error', onErr);
  });
}

function waitWsClose(ws: WebSocket, timeoutMs = 3_000): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1_000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for ws close')), timeoutMs);
    ws.once('close', (code: number) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function makeBridgePipelineOpts(overrides: {
  onRenderToEnd: (job: RenderJobPayload) => Promise<RenderSummary>;
  signal?: AbortSignal;
  pipeApi?: NativePipeApi;
  family?: EncoderFamily;
  probedLowPower?: boolean;
  onServerReady?: (server: HttpServer) => void;
}) {
  const dir = await makeTempDir('pipeline');
  const pipeOutPath = path.join(dir, 'video-pipe.mp4');
  const fakePipe = new FakePipeApi();
  const abortEvalCalls: string[] = [];
  const cdp = {
    pageErrors: [],
    open: async () => undefined,
    close: () => undefined,
    send: async () => ({}),
    eval: async (expr: string) => {
      if (expr.includes('getState().videoFrame')) return 0;
      if (expr.includes('.abort(')) {
        abortEvalCalls.push(expr);
        return undefined;
      }
      if (expr.includes('.renderToEnd(')) {
        const job = extractJobPayload(expr);
        return overrides.onRenderToEnd(job);
      }
      return {};
    },
  } as unknown as PageCdpClient;

  const warn = vi.fn();
  const options: Parameters<typeof runBridgeVideoPipeline>[0] = {
    jobId: 'unit-bridge-job',
    cdp,
    pipeApi: overrides.pipeApi ?? fakePipe.api,
    video: makeVideoConfig(),
    family: overrides.family ?? 'software',
    probedLowPower: overrides.probedLowPower ?? false,
    ffmpegPath: ffmpegInfo?.path ?? 'ffmpeg',
    pipeOutPath,
    maxVideoFrames: 3_000,
    estimatedTotalFrames: 300,
    pboRingSize: 4,
    signal: overrides.signal ?? new AbortController().signal,
    report: () => undefined,
    warn,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    ...(overrides.onServerReady !== undefined ? { onServerReady: overrides.onServerReady } : {}),
  };
  return { dir, pipeOutPath, fakePipe, options, warn, abortEvalCalls };
}

describe('P1-19 runBridgeVideoPipeline (real loopback WS)', () => {
  it('streams whole kind=2 frames in FIFO order with backpressure-safe serialization and calls finish exactly once', async () => {
    const serverRef: { current: HttpServer | null } = { current: null };
    const beatTimings = [
      { beatIndex: 0, storyMs: 0, videoMs: 0 },
      { beatIndex: 1, storyMs: 800, videoMs: 800 },
    ];
    const ctx = await makeBridgePipelineOpts({
      onServerReady: (s) => {
        serverRef.current = s;
      },
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        // Connect a second client while first is open: server refuses it (single client only).
        let secondRejected = false;
        const second = new WebSocket(job.bridgeWs!.url);
        second.on('error', () => undefined);
        await new Promise<void>((resolve) => {
          second.once('close', () => {
            secondRejected = true;
            resolve();
          });
          second.once('open', () => {
            second.close();
            resolve();
          });
        });
        expect(secondRejected).toBe(true);

        const total = 20;
        for (let i = 0; i < total; i += 1) {
          ws.send(encodePipeFramePacket(1, makeFrameBytes(i), false));
          if (i % 5 === 0) await sleep(1);
        }
        // Close immediately without waiting for server ACK of last message — TCP + WS close ordering must deliver all.
        ws.close(1_000, 'done');
        return makeSummary(job, total, { beatTimings });
      },
    });

    const res = await runBridgeVideoPipeline(ctx.options);
    expect(res.writtenFrames).toBe(20);
    expect(res.expectedFrames).toBe(20);
    expect(res.frameCount).toBe(20);
    expect(res.summary.beatTimings).toEqual(beatTimings);
    expect(ctx.fakePipe.finishCalls).toEqual(ctx.fakePipe.finishCalls.slice(0, 1));
    expect(ctx.fakePipe.finishCalls).toHaveLength(1);
    expect(ctx.fakePipe.abortCalls).toHaveLength(0);
    expect(ctx.fakePipe.maxConcurrentWrites).toBe(1);
    expect(ctx.fakePipe.openSessionCount).toBe(0);

    expect(ctx.fakePipe.sessions.size).toBe(0); // session removed from handle table on finish
    const fileBytes = await fs.readFile(res.videoPath);
    expect(fileBytes.byteLength).toBe((20 * (64 * 64 * 3)) / 2);
    expect(existsSync(`${ctx.pipeOutPath}.partial.mp4`)).toBe(false);
    expect(serverRef.current?.listening).toBe(false);
    expect(ctx.warn).not.toHaveBeenCalled();
  }, 15_000);

  it('rejects wrong-token and wrong-path upgrade requests without poisoning or consuming the real client slot', async () => {
    let badResults: string[] = [];
    const ctx = await makeBridgePipelineOpts({
      onRenderToEnd: async (job) => {
        const goodUrl = job.bridgeWs!.url;
        const wrongTokenUrl = goodUrl.replace(/token=[0-9a-f]+/, 'token=deadbeef');
        const wrongPathUrl = goodUrl.replace('/pipe?', '/wrong?');

        const tryConnect = async (u: string): Promise<string> => {
          return await new Promise<string>((resolve) => {
            const w = new WebSocket(u);
            let opened = false;
            w.on('error', () => undefined);
            w.once('open', () => {
              opened = true;
            });
            w.once('close', (code: number) => resolve(`closed:${opened}:${code}`));
            w.once('error', () => {
              // error event also fires on socket.destroy() before close; close follows.
            });
            setTimeout(() => {
              if (w.readyState !== WebSocket.CLOSED) {
                w.terminate();
              }
            }, 500).unref();
          });
        };
        const r1 = await tryConnect(wrongTokenUrl);
        const r2 = await tryConnect(wrongPathUrl);
        badResults = [r1, r2];

        // Real client with exact URL still connects fine afterwards.
        const ws = await connectRawWs(goodUrl);
        for (let i = 0; i < 4; i += 1) ws.send(encodePipeFramePacket(1, makeFrameBytes(i), false));
        ws.close(1_000);
        return makeSummary(job, 4);
      },
    });

    const res = await runBridgeVideoPipeline(ctx.options);
    expect(res.frameCount).toBe(4);
    // For invalid token/path, upgrade socket is destroyed before WS handshake (never clean open).
    for (const r of badResults) {
      expect(r).not.toBe('closed:true:1000');
    }
  }, 15_000);

  it('works end-to-end with WholeFrameWsSender client (default repeat expansion -> only kind=2 on wire)', async () => {
    const ctx = await makeBridgePipelineOpts({
      onRenderToEnd: async (job) => {
        const raw = await connectRawWs(job.bridgeWs!.url);
        const sender = new WholeFrameWsSender(raw as unknown as WebSocketLike, { streamId: 1 });
        const payloads: Uint8Array[] = [];
        for (let i = 0; i < 6; i += 1) {
          const p = new Uint8Array(makeFrameBytes(i, 2048));
          payloads.push(p);
          await sender.sendFrame(p);
          if (i === 2 || i === 4) await sender.sendRepeat(2);
        }
        await sender.flush();
        sender.close();
        await waitWsClose(raw, 3_000).catch(() => 1_000);
        return makeSummary(job, 10, { renderedFrames: 6, repeatedFrames: 4 });
      },
    });
    const res = await runBridgeVideoPipeline(ctx.options);
    // 6 base frames + 2 extra repeats at i=2 + 2 extra repeats at i=4 = 10 whole kind=2 frames.
    expect(res.writtenFrames).toBe(res.expectedFrames);
    expect(res.expectedFrames).toBe(10);
  }, 15_000);

  it.each([
    ['kind=3 repeat packet on wire', () => encodeRepeatFramePacket(1, 4), /unexpected kind=3/],
    [
      'kind=4 chunk packet on wire',
      () => {
        const pkt = new Uint8Array(BRIDGE_HEADER_BYTES + 32);
        pkt[4] = BridgeFrameKind.PipeFrameChunk;
        return pkt;
      },
      /unexpected kind=4/,
    ],
  ])(
    'protocol fatal on %s -> aborts pipe, calls finish 0 times, removes .partial & output, closes server',
    async (_name, badPacket, errRe) => {
      const serverRef: { current: HttpServer | null } = { current: null };
      let clientClosedCode = -1;
      const ctx = await makeBridgePipelineOpts({
        onServerReady: (s) => {
          serverRef.current = s;
        },
        onRenderToEnd: async (job) => {
          const ws = await connectRawWs(job.bridgeWs!.url);
          for (let i = 0; i < 3; i += 1)
            ws.send(encodePipeFramePacket(1, makeFrameBytes(i), false));
          await sleep(20); // let first 3 frames start/enter chain before fatal packet
          ws.send(badPacket());
          clientClosedCode = await waitWsClose(ws, 4_000).catch(() => -1);
          return makeSummary(job, 3);
        },
      });

      await expect(runBridgeVideoPipeline(ctx.options)).rejects.toThrow(errRe);
      // Server terminated client WS (1006 abnormal closure) — do not assert inside eval so
      // the outer rejection error provably comes from runBridgeVideoPipeline's fatalError.
      expect(clientClosedCode).toBe(1006);
      expect(ctx.fakePipe.finishCalls).toHaveLength(0);
      expect(ctx.fakePipe.abortCalls.length).toBeGreaterThanOrEqual(2);
      expect(existsSync(ctx.pipeOutPath)).toBe(false);
      expect(existsSync(`${ctx.pipeOutPath}.partial.mp4`)).toBe(false);
      expect(serverRef.current?.listening).toBe(false);
    },
    15_000,
  );

  it('protocol fatal on text message and on short (<16B) packet', async () => {
    for (const bad of ['send-text', 'short'] as const) {
      const ctx = await makeBridgePipelineOpts({
        onRenderToEnd: async (job) => {
          const ws = await connectRawWs(job.bridgeWs!.url);
          if (bad === 'send-text') ws.send('hello-not-binary');
          else ws.send(Buffer.from([1, 2, 3]));
          await waitWsClose(ws, 4_000).catch(() => -1);
          return makeSummary(job, 1);
        },
      });
      await expect(runBridgeVideoPipeline(ctx.options)).rejects.toThrow(
        bad === 'send-text' ? /unexpected text message/ : /packet too short/,
      );
      expect(ctx.fakePipe.finishCalls).toHaveLength(0);
      expect(existsSync(ctx.pipeOutPath)).toBe(false);
      expect(existsSync(`${ctx.pipeOutPath}.partial.mp4`)).toBe(false);
    }
  }, 20_000);

  it('outer abort mid-stream aborts pipe immediately, cleans partials, and a subsequent run succeeds on same pipeApi', async () => {
    const ctrl = new AbortController();
    let clientClosedBeforeEvalReturn = false;
    const ctx = await makeBridgePipelineOpts({
      signal: ctrl.signal,
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        let seq = 0;
        const timer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodePipeFramePacket(1, makeFrameBytes(seq++), false));
          }
        }, 2);
        setTimeout(() => ctrl.abort(new Error('user cancelled mid render')), 45);
        const code = await waitWsClose(ws, 4_000);
        clearInterval(timer);
        clientClosedBeforeEvalReturn = code !== undefined;
        return makeSummary(job, seq, { aborted: true });
      },
    });

    await expect(runBridgeVideoPipeline(ctx.options)).rejects.toBeDefined();
    expect(clientClosedBeforeEvalReturn).toBe(true);
    expect(ctx.fakePipe.finishCalls).toHaveLength(0);
    expect(ctx.fakePipe.abortCalls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.abortEvalCalls.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(ctx.pipeOutPath)).toBe(false);
    expect(existsSync(`${ctx.pipeOutPath}.partial.mp4`)).toBe(false);
    expect(ctx.fakePipe.openSessionCount).toBe(0);

    // Reuse the exact same fake pipeApi object -> subsequent clean run must succeed.
    const nextDir = await makeTempDir('after-abort-ok');
    const nextPipePath = path.join(nextDir, 'ok.mp4');
    const next = await makeBridgePipelineOpts({
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        for (let i = 0; i < 5; i += 1) ws.send(encodePipeFramePacket(1, makeFrameBytes(i), false));
        ws.close(1_000);
        return makeSummary(job, 5);
      },
    });
    const cleanRes = await runBridgeVideoPipeline({
      ...next.options,
      pipeApi: ctx.fakePipe.api,
      pipeOutPath: nextPipePath,
    });
    expect(cleanRes.frameCount).toBe(5);
    expect(existsSync(nextPipePath)).toBe(true);
  }, 15_000);

  it('abort DURING finishPipeSessionAsync waits bounded for finish settle, retries abort, and removes partial', async () => {
    const ctrl = new AbortController();
    const ctx = await makeBridgePipelineOpts({
      signal: ctrl.signal,
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        for (let i = 0; i < 4; i += 1) ws.send(encodePipeFramePacket(1, makeFrameBytes(i), false));
        ws.close(1_000);
        return makeSummary(job, 4);
      },
    });
    ctx.fakePipe.finishDelayMs = 120;
    // Fire abort deterministically once finishPipeSessionAsync has actually started.
    ctx.fakePipe.onFinishStart = () => {
      setTimeout(() => ctrl.abort(new Error('abort during pipe finish')), 10);
    };

    await expect(runBridgeVideoPipeline(ctx.options)).rejects.toBeDefined();
    expect(ctx.fakePipe.finishCalls).toHaveLength(1); // finish started once, never twice
    expect(ctx.fakePipe.abortCalls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.fakePipe.openSessionCount).toBe(0); // handle removed from registry after settle
    expect(existsSync(ctx.pipeOutPath)).toBe(false);
    expect(existsSync(`${ctx.pipeOutPath}.partial.mp4`)).toBe(false);
  }, 15_000);

  it('pre-aborted signal never opens a pipe session or creates partial files', async () => {
    const ctrl = new AbortController();
    ctrl.abort(new Error('already cancelled'));
    const ctx = await makeBridgePipelineOpts({
      signal: ctrl.signal,
      onRenderToEnd: async (job) => makeSummary(job, 1),
    });
    await expect(runBridgeVideoPipeline(ctx.options)).rejects.toThrow('already cancelled');
    expect(ctx.fakePipe.openCalls).toHaveLength(0);
    expect(existsSync(ctx.pipeOutPath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Adapter execute DI: bridge vs cdp-jpeg default, env switch, mid-run cancel
// ---------------------------------------------------------------------------

class FakeEncodeFfmpeg extends EventEmitter {
  exited = false;
  readonly stderr = new EventEmitter();
  readonly stdin: EventEmitter & {
    destroyed: boolean;
    write: (chunk: Buffer) => boolean;
    end: () => void;
  };
  constructor(private readonly outFile: string) {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (): boolean => true,
      end: (): void => {
        void fs
          .writeFile(this.outFile, Buffer.from('fake-cdp-jpeg-video'))
          .then(() => this.emitExit(0));
      },
    });
  }
  private emitExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code);
    this.emit('close', code);
  }
  kill(): boolean {
    setTimeout(() => this.emitExit(null), 0);
    return true;
  }
}

function makeAdapterStory(): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'p119-adapter',
    title: 'P119',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: [
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: 'Tomori',
        body: '第一句。',
        lipSyncMode: 2,
        motions: [],
      },
      { kind: 'wait', id: 'w1', durationSec: 0.4 },
      {
        kind: 'say',
        id: 's2',
        speakerId: 36,
        displayName: 'Tomori',
        body: '第二句。',
        lipSyncMode: 2,
        motions: [],
      },
    ],
  });
}

async function makeAdapterHarness(opts: {
  depsPipelineMode?: 'cdp-jpeg' | 'bridge';
  onRenderToEnd?: (job: RenderJobPayload, signal: AbortSignal) => Promise<RenderSummary>;
  pipeApi?: NativePipeApi;
}) {
  const root = await makeTempDir('adapter');
  const outputDir = path.join(root, 'out');
  const cacheRoot = path.join(root, 'cache');
  const rendererDir = path.join(root, 'renderer');
  const jobTmpRoot = path.join(root, 'job-tmp');
  await fs.mkdir(rendererDir, { recursive: true });
  await fs.mkdir(jobTmpRoot, { recursive: true });
  await fs.writeFile(path.join(rendererDir, 'index.html'), '<html></html>', 'utf8');

  const config = BandoriConfigSchema.parse({
    video: { fps: 30, width: 64, height: 64, encoder: 'cpu', lowPower: false },
    export: { useRustExporter: false, outputDir },
    tts: { provider: 'none' },
  });

  const fakeBrowser = {
    port: 0,
    isClosed: false,
    devTools: { closeTarget: async () => undefined },
    close: vi.fn(async () => undefined),
  } as unknown as DirectChromiumBrowser;
  const launchBrowser = vi.fn(async (): Promise<DirectChromiumBrowser> => fakeBrowser);

  let screenshotCount = 0;
  let image2pipeSpawnCount = 0;
  let lastSignal: AbortSignal = new AbortController().signal;
  const fakePipe = new FakePipeApi();

  const makeCdp = (): PageCdpClient => {
    let diagCalls = 0;
    return {
      pageErrors: [],
      open: async () => undefined,
      close: () => undefined,
      eval: async (expr: string) => {
        if (expr.includes('Boolean(window.__BANDORI_THEATER__)')) return true;
        if (expr.includes('.init(')) {
          return { webglRenderer: 'fake-gl', cubism2Loaded: false, cubism4Loaded: false };
        }
        if (expr.includes('.loadStory(')) return { estimatedFrames: 120 };
        if (expr.includes('getState().videoFrame')) return 1;
        if (expr.includes('getDiagnostics()')) {
          diagCalls += 1;
          return { timings: { beatIndex: diagCalls > 3 ? 99 : 0 } };
        }
        if (expr.includes('.abort(')) return undefined;
        if (expr.includes('.renderToEnd(')) {
          if (opts.onRenderToEnd === undefined) {
            throw new Error('renderToEnd called unexpectedly in non-bridge mode');
          }
          return opts.onRenderToEnd(extractJobPayload(expr), lastSignal);
        }
        return {};
      },
      send: async (method: string) => {
        if (method === 'Page.captureScreenshot') {
          screenshotCount += 1;
          return { data: Buffer.from('AAAA').toString('base64') };
        }
        return {};
      },
    } as unknown as PageCdpClient;
  };

  const spawnFake = ((_bin: string, args: readonly string[]) => {
    if (args.includes('image2pipe')) image2pipeSpawnCount += 1;
    const proc = new FakeEncodeFfmpeg(String(args[args.length - 1] ?? path.join(root, 'out.mp4')));
    return proc as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  const fakeAssetCache = {
    ensureLive2dBundle: async () => ({
      modelJsonAbsolutePath: path.join(cacheRoot, 'model.json'),
      manifest: { motions: [], expressions: [] },
    }),
    ensureBackground: async (bgId: string) => ({
      bgId,
      localPath: `bg/${bgId}.png`,
      absolutePath: path.join(cacheRoot, `${bgId}.png`),
    }),
  } as unknown as AssetCache;

  const deps: Parameters<typeof createExportBridgeAdapter>[1] = {
    launchBrowser: launchBrowser as never,
    createCdpClient: makeCdp,
    devToolsFetch: (async () =>
      new Response(JSON.stringify({ id: 'main-t', webSocketDebuggerUrl: 'ws://fake/main-t' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
    spawnProcess: spawnFake,
    rustExporter: null,
    mkdtemp: async (prefix: string) =>
      fs.mkdtemp(path.join(jobTmpRoot, `${path.basename(prefix)}-${Date.now()}-`)),
    ...(opts.depsPipelineMode !== undefined ? { pipelineMode: opts.depsPipelineMode } : {}),
    pipeApi: opts.pipeApi ?? fakePipe.api,
  };

  const adapter = await createExportBridgeAdapter(
    {
      config,
      cacheRoot,
      outputDir,
      rendererDir,
      bridgeToken: 'test-token',
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      assetCache: fakeAssetCache,
      tts: { enabled: false } as unknown as TtsClient,
      oneshotRegistry: null,
    },
    deps,
  );

  const runJob = (jobId: string, signal?: AbortSignal): ReturnType<typeof adapter.execute> => {
    const sig = signal ?? new AbortController().signal;
    lastSignal = sig;
    return adapter.execute(
      { story: makeAdapterStory() },
      { jobId, signal: sig, report: () => undefined },
    );
  };

  const findDiagnostics = async (
    diagnosticsUrl: string | undefined,
  ): Promise<Record<string, unknown>> => {
    if (diagnosticsUrl === undefined) throw new Error('missing diagnosticsUrl');
    const name = diagnosticsUrl.split('/').pop()!;
    const candidates = [
      path.join(outputDir, name),
      path.join(outputDir, '..', name),
      path.join(root, name),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return JSON.parse(await fs.readFile(c, 'utf8')) as Record<string, unknown>;
    }
    // Search outputDir shallow tree.
    const entries = await fs.readdir(outputDir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(outputDir, e.name);
      if (e.isFile() && e.name === name)
        return JSON.parse(await fs.readFile(p, 'utf8')) as Record<string, unknown>;
    }
    throw new Error(`diagnostics file ${name} not found under ${outputDir}`);
  };

  return {
    adapter,
    runJob,
    root,
    outputDir,
    jobTmpRoot,
    fakePipe,
    get screenshotCount() {
      return screenshotCount;
    },
    get image2pipeSpawnCount() {
      return image2pipeSpawnCount;
    },
    findDiagnostics,
  };
}

describe('P1-19 adapter execute pipeline selection', () => {
  it('bridge mode runs bridgeWs pipeline, skips screenshots/parallel segments, writes bridge diagnostics and muxes output', async () => {
    delete process.env['BANDORI_RENDER_PIPELINE'];
    const h = await makeAdapterHarness({
      depsPipelineMode: 'bridge',
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        expect(job.bridgeWs?.enableRepeat).toBe(false);
        for (let i = 0; i < 12; i += 1) {
          ws.send(encodePipeFramePacket(1, makeFrameBytes(i, (64 * 64 * 3) / 2), false));
        }
        ws.close(1_000);
        return makeSummary(job, 12, {
          beatTimings: [
            { beatIndex: 0, storyMs: 0, videoMs: 0 },
            { beatIndex: 1, storyMs: 600, videoMs: 600 },
          ],
        });
      },
    });

    try {
      const r = await h.runJob('bridge-ok');
      expect(r.totalFrames).toBe(12);
      expect(existsSync(path.join(h.outputDir, String(r.outputFile)))).toBe(true);
      expect(h.fakePipe.finishCalls).toHaveLength(1);
      expect(h.screenshotCount).toBe(0);
      expect(h.image2pipeSpawnCount).toBe(0);

      const diag = await h.findDiagnostics(r.diagnosticsUrl);
      expect(diag['pipeline']).toBe('bridge');
      expect(diag['frameCount']).toBe(12);
      const bp = diag['bridgePipe'] as Record<string, unknown>;
      expect(bp['pipeFrames']).toBe(12);
      expect(bp['writtenFrames']).toBe(12);
      expect((await fs.readdir(h.jobTmpRoot)).length).toBe(0);
    } finally {
      await h.adapter.dispose?.();
    }
  }, 20_000);

  it('code default (env unset, deps.pipelineMode omitted) stays cdp-jpeg and never touches pipeApi', async () => {
    delete process.env['BANDORI_RENDER_PIPELINE'];
    const h = await makeAdapterHarness({});
    try {
      const r = await h.runJob('default-cdp');
      expect(existsSync(path.join(h.outputDir, String(r.outputFile)))).toBe(true);
      expect(h.screenshotCount).toBeGreaterThan(0);
      expect(h.fakePipe.openCalls).toHaveLength(0);
      const diag = await h.findDiagnostics(r.diagnosticsUrl);
      expect(diag['pipeline']).toBe('cdp-jpeg');
      expect(diag['bridgePipe']).toBeUndefined();
    } finally {
      await h.adapter.dispose?.();
    }
  }, 20_000);

  it('BANDORI_RENDER_PIPELINE=bridge selects bridge when deps.pipelineMode omitted, and explicit deps override env', async () => {
    process.env['BANDORI_RENDER_PIPELINE'] = 'bridge';
    const hEnv = await makeAdapterHarness({
      onRenderToEnd: async (job) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        for (let i = 0; i < 4; i += 1)
          ws.send(encodePipeFramePacket(1, makeFrameBytes(i, (64 * 64 * 3) / 2), false));
        ws.close(1_000);
        return makeSummary(job, 4);
      },
    });
    try {
      const r = await hEnv.runJob('env-bridge');
      const diag = await hEnv.findDiagnostics(r.diagnosticsUrl);
      expect(diag['pipeline']).toBe('bridge');
      expect(hEnv.screenshotCount).toBe(0);
    } finally {
      await hEnv.adapter.dispose?.();
    }

    process.env['BANDORI_RENDER_PIPELINE'] = 'bridge';
    const hOverride = await makeAdapterHarness({ depsPipelineMode: 'cdp-jpeg' });
    try {
      const r = await hOverride.runJob('explicit-cdp');
      const diag = await hOverride.findDiagnostics(r.diagnosticsUrl);
      expect(diag['pipeline']).toBe('cdp-jpeg');
      expect(hOverride.screenshotCount).toBeGreaterThan(0);
    } finally {
      await hOverride.adapter.dispose?.();
    }
  }, 30_000);

  it('mid-run cancel in bridge mode rejects, removes jobTempDir & never writes final MP4, and next bridge job on same adapter succeeds', async () => {
    delete process.env['BANDORI_RENDER_PIPELINE'];
    let shouldCancel = true;
    const h = await makeAdapterHarness({
      depsPipelineMode: 'bridge',
      onRenderToEnd: async (job, signal) => {
        const ws = await connectRawWs(job.bridgeWs!.url);
        if (!shouldCancel) {
          for (let i = 0; i < 6; i += 1) {
            ws.send(encodePipeFramePacket(1, makeFrameBytes(i, (64 * 64 * 3) / 2), false));
          }
          ws.close(1_000);
          return makeSummary(job, 6);
        }
        const ctrl = new AbortController();
        void signal;
        let seq = 0;
        const timer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodePipeFramePacket(1, makeFrameBytes(seq++, (64 * 64 * 3) / 2), false));
          }
        }, 3);
        setTimeout(() => ctrl.abort(new Error('cancel adapter bridge job')), 40);
        await waitWsClose(ws, 5_000);
        clearInterval(timer);
        return makeSummary(job, seq, { aborted: true });
      },
    });

    try {
      // Use adapter's own internal signal path via job signal tied to external controller:
      // pass an explicit signal we abort mid-run.
      const jobCtrl = new AbortController();
      setTimeout(() => jobCtrl.abort(new Error('outer job abort')), 40);
      await expect(h.runJob('cancelled-bridge', jobCtrl.signal)).rejects.toBeDefined();
      expect(h.fakePipe.finishCalls).toHaveLength(0);
      expect(existsSync(path.join(h.outputDir, 'cancelled-bridge.mp4'))).toBe(false);
      const outFiles = existsSync(h.outputDir) ? await fs.readdir(h.outputDir) : [];
      expect(outFiles.filter((f) => f.endsWith('.mp4'))).toEqual([]);
      expect(await fs.readdir(h.jobTmpRoot)).toEqual([]);

      // Same singleton adapter + same pipeApi handle table must accept the very next bridge job cleanly.
      shouldCancel = false;
      const r2 = await h.runJob('after-cancel-ok');
      expect(r2.totalFrames).toBe(6);
      expect(existsSync(path.join(h.outputDir, String(r2.outputFile)))).toBe(true);
      expect(await fs.readdir(h.jobTmpRoot)).toEqual([]);
    } finally {
      await h.adapter.dispose?.();
    }
  }, 30_000);
});
