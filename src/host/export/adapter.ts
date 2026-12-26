/**
 * `src/host/export/adapter.ts` — end-to-end export bridge adapter wired into
 * `src/host/main.ts` (`POST /api/v1/export`).
 *
 * Pipeline:
 *   1. Ephemeral loopback HTTP server serves `dist/renderer` (`/`) and
 *      `cache/` (`/cache/`) with realpath containment (never relies on public
 *      host auth or exposes cache files externally).
 *   2. Materializes all referenced Bestdori assets via `AssetCache` (Live2D
 *      bundles, backgrounds, BGM honoring `00_Muon` silence, SE).
 *   3. Synthesizes voiced `say` beats via `TtsClient` (plus optional
 *      `OneshotBangRegistry`), computes RMS lip-sync envelopes, and pads
 *      `waitAfterSec` so visual beats match spoken audio durations verbatim.
 *   4. Launches Direct Chromium, drives `window.__BANDORI_THEATER__` on the
 *      60 Hz `VirtualClock`, records exact virtual `beatStartMs`, and streams
 *      in-memory JPEG frames (full WebGL Live2D + CSS/SVG dialogue overlay +
 *      OFL fonts) straight into FFmpeg `image2pipe` with BT.709 limited-range
 *      encoding (hardware or software per config).
 *   5. Muxes multi-segment BGM + SE + TTS WAV tracks via `-c:v copy` + VUI BSF
 *      into `output/<jobId>.mp4` and emits `<jobId>.diagnostics.json`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { WebSocket, WebSocketServer, type RawData } from 'ws';

import type { ExportRequest } from '../../common/apiSchema.js';
import type { BandoriConfig, VideoConfig } from '../../common/configSchema.js';
import type {
  RenderJobPayload,
  RenderSummary,
  ResolvedAssetMap,
  ResolvedAudioAsset,
  ResolvedBackgroundAsset,
  ResolvedCharacterAsset,
} from '../../common/bridgeProtocol.js';
import { BRIDGE_HEADER_BYTES, BridgeFrameKind } from '../../common/bridgeProtocol.js';
import type { EncoderBackend, PipeSessionOptions, VideoCodec } from '../../common/rustTypes.js';
import { isSilenceBgm, type SayBeat, type StoryScript } from '../../common/storySchema.js';
import { getCharacterProfile } from '../../common/bandori/characters.js';
import { baseSayDurationSec } from '../../common/sayTiming.js';
import { storyFrameForVideoFrame, storyStepsForVideoFrame } from '../../common/timing.js';
import { isPathInside, toPosixPath } from '../../common/pathUtils.js';
import type { ExportAdapterContext, ExportBridgeAdapter } from '../main.js';
import { AssetCache, BestdoriClient, loadCatalog } from '../assets/index.js';
import { DirectChromiumBrowser } from '../pool/chromiumLauncher.js';
import {
  evaluateMemoryGuardrail,
  isMemoryGuardrailSatisfied,
  type MemoryGuardrailSnapshot,
} from '../pool/renderPool.js';
import { TtsClient, type OneshotBangRegistry, type TtsVoiceProfile } from '../tts/index.js';
import { extractSpeakableV5Text, isIrodoriV5 } from '../tts/irodoriV5.js';
import {
  backendPixelFormat,
  listDriRenderNodes,
  listFfmpegHwaccels,
  resolveFfmpeg,
  resolveFfmpegPath,
  sanitizedSubprocessEnv,
  selectWorkingEncoderArgs,
  type EncoderFamily,
} from './ffmpeg.js';
import { killProcessTree } from '../pool/processTree.js';
import {
  buildLipSyncTrackFromMono,
  type LipSyncTrackData,
} from '../../renderer/live2d/lipSyncEnvelope.js';
import { decodeWavToMonoSamples } from '../../common/wavDecode.js';
import {
  createRustExporter,
  type NativePipeApi,
  type NativePipeReport,
  type RustExporter,
  type RustExporterMode,
} from './rustExporter.js';
import { ALIMITER_SUFFIX } from './audioMixPlan.js';
import { mixExportAudio } from './audioMux.js';

export { ALIMITER_SUFFIX };
export { sanitizedSubprocessEnv };
import { PARALLEL_SEGMENT_MIN_FRAMES, shouldUseParallelSegments } from './segmentCoordinator.js';

export const MAX_VIDEO_SECONDS = 900; // 15 min safety cap per single export job.

const STATIC_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.moc': 'application/octet-stream',
  '.moc3': 'application/octet-stream',
  '.mtn': 'text/plain; charset=utf-8',
  '.asset': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// WAV envelope helper (16-bit PCM RIFF/WAVE)
// ---------------------------------------------------------------------------

export interface WavEnvelope {
  readonly fps: number;
  readonly durationSec: number;
  readonly rms: number[];
}

/**
 * Parse a RIFF/WAVE buffer (16/24/32-bit int PCM, 32-bit float, `0xFFFE`
 * SubFormat) into channel-meaned windowed RMS keyframes. Never throws on
 * malformed / unsupported / non-WAV input (e.g. `ID3` MP3) — returns an empty
 * envelope with `durationSec: 0`. Honors `buf.byteOffset` and 2-byte chunk
 * alignment. Linear RMS (no per-clip peak normalization) preserves relative
 * amplitude between channels and formats.
 */
export function parseWavEnvelopeFromBuffer(buf: Uint8Array, fps = 30): WavEnvelope {
  const outFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const empty: WavEnvelope = { fps: outFps, durationSec: 0, rms: [] };
  try {
    const decoded = decodeWavToMonoSamples(buf);
    if (decoded === null) return empty;
    const { samples, sampleRate } = decoded;
    if (sampleRate <= 0 || samples.length === 0) return empty;
    const win = Math.max(1, Math.round(sampleRate / outFps));
    const rms: number[] = [];
    for (let start = 0; start < samples.length; start += win) {
      const end = Math.min(samples.length, start + win);
      let sumSq = 0;
      for (let i = start; i < end; i += 1) {
        const s = samples[i] ?? 0;
        sumSq += s * s;
      }
      const v = Math.sqrt(sumSq / Math.max(1, end - start)) * 2;
      rms.push(v >= 1 ? 1 : v);
    }
    return { fps: outFps, durationSec: samples.length / sampleRate, rms };
  } catch {
    return empty;
  }
}

// ---------------------------------------------------------------------------
// Minimal ephemeral loopback asset server
// ---------------------------------------------------------------------------

interface StaticServer {
  readonly baseUrl: string;
  /** Register in-memory JSON served at `/export-tracks/<key>`; returns the path. */
  serveJson(key: string, body: unknown): string;
  removeJson(key: string): void;
  close(): Promise<void>;
}

async function resolveSafeStatic(rootDir: string, rel: string): Promise<string | null> {
  const cleaned = toPosixPath(rel).replace(/^\/+/, '');
  if (cleaned === '' || cleaned.includes('\0') || cleaned.split('/').includes('..')) return null;
  const absRoot = path.resolve(rootDir);
  const candidate = path.resolve(absRoot, ...cleaned.split('/'));
  if (!isPathInside(toPosixPath(absRoot), toPosixPath(candidate))) return null;
  try {
    const [realRoot, realCand] = await Promise.all([fs.realpath(absRoot), fs.realpath(candidate)]);
    if (!isPathInside(toPosixPath(realRoot), toPosixPath(realCand))) return null;
    const stats = await fs.stat(realCand);
    return stats.isFile() ? realCand : null;
  } catch {
    return null;
  }
}

function startLoopbackAssetServer(rendererDir: string, cacheRoot: string): Promise<StaticServer> {
  return new Promise((resolve, reject) => {
    const memoryJson = new Map<string, string>();
    const server: Server = createServer((req, res) => {
      let urlPath = '/';
      try {
        urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
      } catch {
        res.writeHead(400);
        res.end('bad path');
        return;
      }
      if (urlPath.startsWith('/export-tracks/')) {
        const body = memoryJson.get(urlPath);
        if (body === undefined) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      const isCache = urlPath.startsWith('/cache/');
      const root = isCache ? cacheRoot : rendererDir;
      const rel = isCache
        ? urlPath.slice('/cache/'.length)
        : urlPath === '/'
          ? 'index.html'
          : urlPath;

      void resolveSafeStatic(root, rel).then((filePath) => {
        if (filePath === null) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'content-type': STATIC_MIME[ext] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        });
        createReadStream(filePath).pipe(res);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        serveJson: (key, body) => {
          const storeKey = `/export-tracks/${key}`;
          memoryJson.set(storeKey, JSON.stringify(body));
          return `/export-tracks/${encodeURIComponent(key)}`;
        },
        removeJson: (key) => {
          memoryJson.delete(`/export-tracks/${key}`);
        },
        close: () =>
          new Promise<void>((res) => {
            memoryJson.clear();
            server.close(() => res());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal CDP WebSocket client (for `Page.captureScreenshot` + `Runtime.evaluate`)
// ---------------------------------------------------------------------------

interface PendingCdp {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export type CdpWebSocketFactory = (wsUrl: string) => WebSocket;

export interface CdpRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export const DEFAULT_CDP_TIMEOUT_MS = 30_000;
export const INIT_CDP_TIMEOUT_MS = 120_000;
const CDP_OPEN_TIMEOUT_MS = 30_000;
const CDP_CLOSE_TIMEOUT_MS = 1_000;

/**
 * Minimal CDP WebSocket client for `Page.captureScreenshot` / `Runtime.evaluate`.
 *
 * A permanent `'error'` listener is attached in the constructor and NEVER
 * removed by `open()` (Node `ws` throws `uncaughtException` on unhandled
 * `'error'`). Every `send` has a bounded timeout plus optional `AbortSignal`
 * support, and `close()` force-terminates after a short grace period.
 */
export class PageCdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, PendingCdp>();
  readonly pageErrors: string[] = [];
  private nextId = 0;
  private wsError: Error | null = null;
  private closed = false;
  private closeTimer: NodeJS.Timeout | null = null;
  private readonly onWsError: (err: Error) => void;
  private readonly onWsClose: () => void;

  constructor(wsUrl: string, socketFactory?: CdpWebSocketFactory) {
    this.ws = socketFactory ? socketFactory(wsUrl) : new WebSocket(wsUrl);
    this.ws.on('message', (data) => {
      let msg: {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      };
      try {
        msg = JSON.parse(data.toString()) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry !== undefined) {
          if (msg.error !== undefined) {
            entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const ex = msg.params?.exceptionDetails;
        this.pageErrors.push(ex?.exception?.description ?? ex?.text ?? 'Unknown page exception');
      }
    });
    this.onWsError = (err: Error) => {
      this.wsError = err instanceof Error ? err : new Error(String(err));
      this.closed = true;
      this.rejectPending(this.wsError);
    };
    this.ws.on('error', this.onWsError);
    this.onWsClose = () => {
      this.closed = true;
      if (this.closeTimer !== null) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      this.rejectPending(this.wsError ?? new Error('CDP WebSocket closed'));
    };
    this.ws.on('close', this.onWsClose);
  }

  private rejectPending(err: Error): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) entry.reject(err);
  }

  private closedError(): Error {
    return this.wsError ?? new Error('CDP WebSocket closed');
  }

  async open(options: CdpRequestOptions = {}): Promise<void> {
    if (this.closed || this.wsError !== null) throw this.closedError();
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (this.ws.readyState === WebSocket.OPEN) return;
    const timeoutMs = options.timeoutMs ?? CDP_OPEN_TIMEOUT_MS;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.ws.off('open', onOpen);
        this.ws.off('error', onOpenError);
        this.ws.off('close', onBeforeOpenClose);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onOpen = (): void => {
        if (this.closed || this.wsError !== null) {
          finish(() => reject(this.closedError()));
          return;
        }
        finish(() => resolve());
      };
      const onOpenError = (err: Error): void => {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))));
      };
      const onBeforeOpenClose = (): void => {
        finish(() => reject(this.closedError()));
      };
      const onAbort = (): void => {
        finish(() => reject(abortReason(options.signal)));
      };
      const timer = setTimeout(() => {
        finish(() => {
          this.close();
          reject(new Error(`CDP WebSocket open timed out after ${timeoutMs} ms`));
        });
      }, timeoutMs);
      this.ws.once('open', onOpen);
      this.ws.once('error', onOpenError);
      this.ws.once('close', onBeforeOpenClose);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    options: CdpRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed || this.wsError !== null) return Promise.reject(this.closedError());
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
    const id = ++this.nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        const entry = this.pending.get(id);
        this.pending.delete(id);
        entry?.reject(abortReason(options.signal));
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return;
              const entry = this.pending.get(id);
              this.pending.delete(id);
              entry?.reject(
                new Error(`CDP ${method} timed out after ${Math.max(1, timeoutMs)} ms`),
              );
              // A page that never answered CDP is wedged: close the socket so
              // every other in-flight command fails fast too.
              this.close();
            }, timeoutMs)
          : undefined;
      const entry: PendingCdp = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          this.pending.delete(id);
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          this.pending.delete(id);
          reject(err);
        },
      };
      this.pending.set(id, entry);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      try {
        this.ws.send(JSON.stringify({ id, method, params }), (err) => {
          if (err) {
            const current = this.pending.get(id);
            current?.reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      } catch (error) {
        const current = this.pending.get(id);
        current?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async eval<T>(expression: string, options: CdpRequestOptions = {}): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      options,
    );
    const ex = res['exceptionDetails'] as
      { text?: string; exception?: { description?: string } } | undefined;
    if (ex !== undefined) {
      throw new Error(ex.exception?.description ?? ex.text ?? 'Runtime.evaluate exception');
    }
    const val = res['result'] as { value?: T } | undefined;
    return val?.value as T;
  }

  close(): void {
    this.closed = true;
    this.rejectPending(this.closedError());
    try {
      if (this.ws.readyState !== WebSocket.CLOSED) {
        this.ws.close();
      }
    } catch {
      // ignore close errors
    }
    if (this.ws.readyState !== WebSocket.CLOSED && this.closeTimer === null) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        try {
          this.ws.terminate();
        } catch {
          // ignore terminate errors
        }
      }, CDP_CLOSE_TIMEOUT_MS);
      this.closeTimer.unref?.();
    }
  }
}

// ---------------------------------------------------------------------------
// FFmpeg helpers (JPEG image2pipe -> BT.709 limited-range MP4, then audio mux)
// ---------------------------------------------------------------------------

export interface ResolveEncoderFamilyOptions {
  readonly platform?: NodeJS.Platform;
  readonly listDriNodes?: () => readonly string[];
  readonly listHwaccels?: () => string;
}

/**
 * Map `video.encoder` to an `EncoderFamily` with platform-aware Intel selection:
 * - Explicit `'vaapi'` is honored as `'vaapi'` (never rewritten to `'qsv'`).
 * - Explicit `'qsv'` is honored as `'qsv'`.
 * - `'intel'` picks `'vaapi'` on Linux when `/dev/dri/renderD*` exists AND ffmpeg
 *   `-hwaccels` lists `vaapi`; otherwise `'qsv'` (Windows always uses `'qsv'`).
 */
export function resolveEncoderFamily(
  video: Pick<VideoConfig, 'encoder'>,
  options: ResolveEncoderFamilyOptions = {},
): EncoderFamily {
  if (video.encoder === 'nvidia') return 'nvenc';
  if (video.encoder === 'vaapi') return 'vaapi';
  if (video.encoder === 'qsv') return 'qsv';
  if (video.encoder === 'intel') {
    const platform = options.platform ?? process.platform;
    if (platform === 'win32') return 'qsv';
    if (platform === 'linux') {
      const driNodes = (options.listDriNodes ?? listDriRenderNodes)();
      if (driNodes.length > 0) {
        const hwaccels =
          options.listHwaccels?.() ?? listFfmpegHwaccels(resolveFfmpegPath() ?? 'ffmpeg');
        if (hwaccels.toLowerCase().includes('vaapi')) return 'vaapi';
      }
      return 'qsv';
    }
    return 'qsv';
  }
  if (video.encoder === 'amd') return 'amf';
  if (video.encoder === 'videotoolbox') return 'videotoolbox';
  return 'software';
}

function buildJpegToBt709Filter(video: VideoConfig, family: EncoderFamily): string {
  const pixFmt = backendPixelFormat(family);
  // Chromium JPEG (`mjpeg` / yuvj420p) is BT.601 full-range (pc). Declare
  // `bt470bg` before `scale=` so FFmpeg converts accurately to BT.709 limited-
  // range (tv) without shifting vivid pinks/reds toward coral (+20 green).
  return [
    'setparams=range=pc:colorspace=bt470bg:color_primaries=bt709:color_trc=bt709',
    `fps=${video.fps}`,
    `scale=${video.width}:${video.height}:flags=bicubic:in_color_matrix=bt470bg:out_color_matrix=bt709:in_range=pc:out_range=tv`,
    'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    `format=${pixFmt}`,
    'setsar=1',
  ].join(',');
}

export function shouldUseSwiftShader(
  video: Pick<VideoConfig, 'encoder'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return video.encoder === 'cpu' || video.encoder === 'auto' || env['BANDORI_SWIFTSHADER'] === '1';
}

function abortReason(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Export cancelled');
}

export interface RenderableSegment {
  readonly index: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frames: number;
}

/** Clip planned slices to the frames actually present in the story and drop zero-frame tails. */
export function computeRenderableSegments(
  segments: ReadonlyArray<{ index: number; startFrame: number; endFrame: number }>,
  totalFrames: number,
): RenderableSegment[] {
  const limit = Number.isFinite(totalFrames) ? Math.max(0, Math.floor(totalFrames)) : 0;
  const out: RenderableSegment[] = [];
  if (limit <= 0) return out;
  for (const seg of segments) {
    const start = Math.max(0, Math.floor(seg.startFrame));
    const end = Math.min(limit, Math.floor(seg.endFrame));
    const frames = end - start;
    if (frames > 0) {
      out.push({ index: seg.index, startFrame: start, endFrame: end, frames });
    }
  }
  return out;
}

/** Hard per-job segment concurrency ceiling for single-task tab/ffmpeg fan-out. */
export const MAX_SINGLE_JOB_SEGMENT_JOBS = 4;

/** Clamp configured `exportJobs` into `[1, hardCap]` (`min(exportJobs, 4)` by default). */
export function resolveSegmentJobBudget(
  exportJobs: number,
  hardCap: number = MAX_SINGLE_JOB_SEGMENT_JOBS,
): number {
  const cap = Number.isFinite(hardCap)
    ? Math.max(1, Math.floor(hardCap))
    : MAX_SINGLE_JOB_SEGMENT_JOBS;
  if (!Number.isFinite(exportJobs)) return 1;
  return Math.max(1, Math.min(Math.floor(exportJobs), cap));
}

/**
 * Order-preserving bounded `Promise.allSettled`: at most `concurrency` workers
 * in flight at once, every item still settles, output order matches input order.
 */
export async function runBoundedAllSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const list = [...items];
  const results: Array<PromiseSettledResult<R>> = new Array<PromiseSettledResult<R>>(list.length);
  if (list.length === 0) return results;
  const limit = Math.max(1, Math.min(list.length, Math.floor(concurrency) || 1));
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      const item = list[index]!;
      try {
        results[index] = { status: 'fulfilled', value: await worker(item, index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/** Kill a child (process tree on Windows) and wait (bounded) until it releases file handles on its exit. */
async function stopChild(
  proc: ChildProcess | null,
  exitPromise: Promise<unknown> | null,
  timeoutMs = 2000,
): Promise<void> {
  if (proc === null) return;
  void killProcessTree(proc).catch(() => undefined);
  if (exitPromise === null) return;
  await Promise.race([
    exitPromise.catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
}

export function runProcess(
  bin: string,
  args: readonly string[],
  signal?: AbortSignal,
  options?: { readonly timeoutMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawn(bin, [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: sanitizedSubprocessEnv(),
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let timedOut = false;
    let stderrTail = '';
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => {
      void killProcessTree(proc).catch(() => undefined);
      finish(() => reject(abortReason(signal)));
    };
    proc.stderr?.on('error', () => undefined);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2_000);
    });
    proc.once('error', (err) => {
      finish(() => reject(err));
    });
    proc.once('exit', (code) => {
      finish(() => {
        if (timedOut) {
          const err: Error & { code?: string } = new Error(
            `ffmpeg timed out after ${Math.round(timeoutMs ?? 0)} ms: ${stderrTail.trim()}`,
          );
          err.code = 'ETIMEDOUT';
          reject(err);
        } else if (signal?.aborted) reject(abortReason(signal));
        else if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.trim()}`));
      });
    });
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void killProcessTree(proc).catch(() => undefined);
        const err: Error & { code?: string } = new Error(
          `ffmpeg timed out after ${Math.round(timeoutMs)} ms: ${stderrTail.trim()}`,
        );
        err.code = 'ETIMEDOUT';
        finish(() => reject(err));
      }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/**
 * Write one chunk to a child stdin, handling backpressure.
 *
 * Races `drain` against stream `'error'`/`'close'`, child `'exit'`/`'close'` and
 * optional `signal` abort, cleaning up every listener on settle so cancelling
 * when FFmpeg stops reading stdin rejects promptly (never hangs on drain).
 */
export function writeStdin(proc: ChildProcess, chunk: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const stdin = proc.stdin;
  if (stdin === null || stdin.destroyed) {
    return Promise.reject(new Error('ffmpeg stdin closed unexpectedly'));
  }
  let written: boolean;
  try {
    written = stdin.write(chunk);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (written) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      stdin.off('drain', onDrain);
      stdin.off('error', onErr);
      stdin.off('close', onStreamClose);
      proc.off('exit', onProcExit);
      proc.off('close', onProcExit);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onDrain = (): void => finish(() => resolve());
    const onErr = (err: Error): void => finish(() => reject(err));
    const onStreamClose = (): void =>
      finish(() => reject(new Error('ffmpeg stdin closed while draining')));
    const onProcExit = (code: number | null): void =>
      finish(() => reject(new Error(`ffmpeg exited (${code ?? 'signal'}) while writing stdin`)));
    const onAbort = (): void => finish(() => reject(abortReason(signal)));
    stdin.once('drain', onDrain);
    stdin.once('error', onErr);
    stdin.once('close', onStreamClose);
    proc.once('exit', onProcExit);
    proc.once('close', onProcExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Rename `src` to `dest`, falling back to copy+unlink across drives (`EXDEV`). */
async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fs.copyFile(src, dest);
    await fs.rm(src, { force: true });
  }
}

function mergeVideoConfig(base: VideoConfig, patch: ExportRequest['video']): VideoConfig {
  if (patch === undefined) return base;
  return { ...base, ...patch };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Export cancelled');
  }
}

function safeFileStem(jobId: string): string {
  return jobId.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function toPosixRelative(root: string, target: string): string {
  return toPosixPath(path.relative(root, target));
}

function cacheUrlFor(cacheRoot: string, absolutePath: string): string {
  return `/cache/${toPosixRelative(cacheRoot, absolutePath)}`;
}

// ---------------------------------------------------------------------------
// Extended adapter context (main.ts injects shared instances when available)
// ---------------------------------------------------------------------------

export interface ExtendedExportAdapterContext extends ExportAdapterContext {
  readonly assetCache?: AssetCache;
  readonly tts?: TtsClient;
  readonly oneshotRegistry?: OneshotBangRegistry | null;
}

/** Optional dependency overrides for deterministic adapter tests (all default to real impls). */
export interface ExportBridgeAdapterDeps {
  readonly launchBrowser?: (options: {
    chromePath?: string;
    devShmMinMb: number;
    windowSize: { width: number; height: number };
    extraArgs: string[];
  }) => Promise<DirectChromiumBrowser>;
  readonly spawnProcess?: typeof spawn;
  readonly createCdpClient?: (wsUrl: string) => PageCdpClient;
  readonly devToolsFetch?: typeof fetch;
  readonly rustExporter?: RustExporter | null;
  readonly mkdtemp?: (prefix: string) => Promise<string>;
  /** Timeout budget per external audio/mux ffmpeg command (default 10 min). */
  readonly ffmpegCommandTimeoutMs?: number;
  /** Injectable memory snapshot probe for the parallel segment memory guardrail (tests). */
  readonly memoryProbe?: () => MemoryGuardrailSnapshot;
  /** Pipeline override for tests/A-B harness; default stays env or `'cdp-jpeg'`. */
  readonly pipelineMode?: 'cdp-jpeg' | 'bridge';
  /** Injectable NAPI pipe API (defaults to rustExporter.pipeApi() or direct NAPI load). */
  readonly pipeApi?: NativePipeApi | null;
}

function resolveDefaultSdkUrl(config: BandoriConfig, cwd: string, cacheRoot: string): string {
  const abs = path.resolve(cwd, config.render.cubism2SdkPath);
  if (isPathInside(toPosixPath(cacheRoot), toPosixPath(abs))) return cacheUrlFor(cacheRoot, abs);
  return '/cache/sdk/live2d.min.js';
}

function resolveDefaultFontUrl(config: BandoriConfig, cwd: string, cacheRoot: string): string {
  const abs = path.resolve(cwd, config.render.fontPath);
  if (isPathInside(toPosixPath(cacheRoot), toPosixPath(abs))) return cacheUrlFor(cacheRoot, abs);
  return '/cache/fonts/JiangChengYuanTi_500W.ttf';
}

// ---------------------------------------------------------------------------
// `P1-19` bridge video pipeline (loopback WS -> NAPI pipe session -> mixExportAudio)
// ---------------------------------------------------------------------------

/** Max WS frame message payload (32 MiB fits 4K I420 ~24.9 MiB comfortably). */
export const BRIDGE_PIPE_WS_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const BRIDGE_PIPE_WS_PATH = '/pipe';

/**
 * Map adapter's probed `EncoderFamily` + `lowPower` probe result to native
 * `PipeSessionOptions.encoder` (Rust `EncoderBackend` lowercase serde values).
 * Rust pipe `family()` maps Intel->QSV and has no VAAPI variant, so VAAPI falls
 * back to an explicit software pipe (`cpu`) rather than mislabeling as QSV.
 */
export function resolvePipeEncoderConfig(
  family: EncoderFamily,
  probedLowPower: boolean,
): { encoder: EncoderBackend; lowPower: boolean; fallbackFrom?: string } {
  switch (family) {
    case 'software':
      return { encoder: 'cpu', lowPower: false };
    case 'nvenc':
      return { encoder: 'nvidia', lowPower: false };
    case 'qsv':
      return { encoder: 'intel', lowPower: probedLowPower };
    case 'amf':
      return { encoder: 'amd', lowPower: false };
    case 'videotoolbox':
      return { encoder: 'videotoolbox', lowPower: false };
    case 'vaapi':
      return { encoder: 'cpu', lowPower: false, fallbackFrom: 'vaapi' };
  }
}

async function boundedSettle(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface BridgeVideoPipelineOptions {
  readonly jobId: string;
  readonly cdp: PageCdpClient;
  readonly pipeApi: NativePipeApi;
  readonly video: VideoConfig;
  readonly family: EncoderFamily;
  readonly probedLowPower: boolean;
  readonly ffmpegPath: string;
  readonly pipeOutPath: string;
  readonly maxVideoFrames: number;
  readonly estimatedTotalFrames: number;
  readonly pboRingSize: number;
  readonly signal: AbortSignal;
  readonly report: Parameters<ExportBridgeAdapter['execute']>[1]['report'];
  readonly warn: (message: string, code?: string) => void;
  readonly logger: ExportAdapterContext['logger'];
  /** Test observability hook after loopback HTTP server starts listening. */
  readonly onServerReady?: (server: ReturnType<typeof createServer>) => void;
}

export interface BridgeVideoPipelineResult {
  readonly videoPath: string;
  readonly frameCount: number;
  readonly writtenFrames: number;
  readonly expectedFrames: number;
  readonly summary: RenderSummary;
  readonly pipeReport: NativePipeReport;
  readonly pipeOpts: PipeSessionOptions;
}

/**
 * Run a single sequential `renderToEnd` stream in the page pushing whole `kind=2`
 * frames over a dedicated, token-authenticated loopback WebSocket into one NAPI
 * pipe session (`writePipeFrameAsync` serialized through a Promise chain).
 *
 * - Never uses parallel segments / multi-tab CDP / `.ffconcat` in bridge mode.
 * - Waits for page `renderToEnd` result AND browser WS close (TCP-ordered after
 *   all binary frames) AND write-chain drain before calling `finishPipeSessionAsync`
 *   exactly once.
 * - On abort/error/protocol failure never finishes/renames partial output into a
 *   result: aborts pipe immediately and again after draining in-flight writes,
 *   closes servers, removes `.partial.mp4` intermediates, and rethrows.
 */
export async function runBridgeVideoPipeline(
  options: BridgeVideoPipelineOptions,
): Promise<BridgeVideoPipelineResult> {
  throwIfAborted(options.signal);

  const enc = resolvePipeEncoderConfig(options.family, options.probedLowPower);
  const pipeOpts: PipeSessionOptions = {
    outPath: options.pipeOutPath,
    width: options.video.width,
    height: options.video.height,
    fps: Math.floor(options.video.fps),
    format: 'yuv420p', // matches player preferredPixelFormat='yuv420p' (I420) bytes
    codec: options.video.codec,
    encoder: enc.encoder,
    crf: options.video.crf,
    dedup: false, // sender-side full frames; never collapse frames behind our back
    ffmpegPath: options.ffmpegPath,
    vaapiDevice: options.video.vaapiDevice,
    lowPower: enc.lowPower,
  };

  const token = randomBytes(16).toString('hex');
  const httpServer = createServer();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: BRIDGE_PIPE_WS_MAX_PAYLOAD_BYTES,
  });
  wss.on('error', () => undefined); // never let wss error go unhandled

  let handle = -1;
  let writtenFrames = 0;
  let fatalError: Error | null = null;
  let finishedOk = false;
  let cleanupDone = false;
  let clientSocket: WebSocket | null = null;
  let clientCount = 0;
  let acceptedClientSeen = false;
  let processingChain: Promise<void> = Promise.resolve();
  let finishStarted: Promise<string> | null = null;
  let closeClientResolve!: (code: number) => void;
  const clientClosedPromise = new Promise<number>((resolve) => {
    closeClientResolve = resolve;
  });
  const getClientSocket = (): WebSocket | null => clientSocket;

  const startFinishOnce = (): Promise<string> => {
    if (finishStarted === null) {
      finishStarted = options.pipeApi.finishPipeSessionAsync(handle);
    }
    return finishStarted;
  };

  const recordFatal = (err: unknown): void => {
    if (finishedOk) return;
    if (fatalError === null) {
      fatalError = err instanceof Error ? err : new Error(String(err));
    }
    if (handle >= 0) {
      try {
        options.pipeApi.abortPipeSession(handle);
      } catch {
        // best-effort abort
      }
    }
    const cs = getClientSocket();
    if (cs !== null) {
      try {
        cs.terminate();
      } catch {
        // ignore socket terminate error
      }
    }
  };

  httpServer.on('error', (err) => {
    recordFatal(err);
  });
  httpServer.on('upgrade', (req, socket, head) => {
    let ok = false;
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      ok =
        u.pathname === BRIDGE_PIPE_WS_PATH &&
        u.searchParams.get('token') === token &&
        !acceptedClientSeen;
    } catch {
      ok = false;
    }
    if (!ok) {
      socket.destroy();
      return;
    }
    acceptedClientSeen = true;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (socket: WebSocket) => {
    clientCount += 1;
    if (clientSocket !== null || clientCount > 1) {
      try {
        socket.close(1_008, 'single client only');
      } catch {
        socket.terminate();
      }
      return;
    }
    clientSocket = socket;

    socket.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      processingChain = processingChain
        .then(async () => {
          if (finishedOk || fatalError !== null) return;
          if (options.signal.aborted) throw abortReason(options.signal);
          if (!isBinary) throw new Error('bridge pipe WS received unexpected text message');
          if (buf.byteLength < BRIDGE_HEADER_BYTES) {
            throw new Error(`bridge pipe packet too short (${buf.byteLength} bytes)`);
          }
          const kind = buf.readUInt8(4);
          if (kind !== BridgeFrameKind.PipeFrame) {
            // enableRepeat=false on wire: kind=3 (or chunk kind=4 / file kind=1) must never appear.
            throw new Error(`bridge pipe received unexpected kind=${kind} (expected kind=2)`);
          }
          // Never convert u64 offset to JS Number for kind=2; payload is copied synchronously by NAPI.
          const payload = buf.subarray(BRIDGE_HEADER_BYTES);
          await options.pipeApi.writePipeFrameAsync(handle, payload);
          writtenFrames += 1;
        })
        .catch((err: unknown) => {
          recordFatal(err);
        });
    });
    socket.on('error', (err: Error) => {
      recordFatal(err);
    });
    socket.on('close', (code: number) => {
      closeClientResolve(code);
    });
  });

  // 1) Bind ephemeral loopback WS endpoint before spawning pipe ffmpeg.
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error): void => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      httpServer.off('error', onErr);
      resolve();
    };
    httpServer.once('error', onErr);
    httpServer.once('listening', onListening);
    httpServer.listen(0, '127.0.0.1');
  });
  options.onServerReady?.(httpServer);

  const closeServers = async (): Promise<void> => {
    try {
      wss.close();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 2_000);
      timer.unref?.();
      httpServer.once('close', finish);
      try {
        httpServer.close(() => finish());
      } catch {
        finish();
      }
      const closeAll = (httpServer as unknown as { closeAllConnections?: () => void })
        .closeAllConnections;
      if (typeof closeAll === 'function') {
        try {
          closeAll.call(httpServer);
        } catch {
          // ignore
        }
      }
      if (!httpServer.listening) finish();
    });
  };

  // Abort signal may have fired during listen.
  if (options.signal.aborted) {
    await closeServers();
    throwIfAborted(options.signal);
  }

  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  const wsUrl = `ws://127.0.0.1:${port}${BRIDGE_PIPE_WS_PATH}?token=${token}`;

  let progressTimer: NodeJS.Timeout | undefined;
  const onOuterAbort = (): void => {
    recordFatal(abortReason(options.signal));
    void options.cdp
      .eval('window.__BANDORI_THEATER__.abort("bridge-job-abort")', { timeoutMs: 2_000 })
      .catch(() => undefined);
  };

  try {
    handle = options.pipeApi.openPipeSession(JSON.stringify(pipeOpts));
    options.signal.addEventListener('abort', onOuterAbort, { once: true });
    if (options.signal.aborted) onOuterAbort();
    throwIfAborted(options.signal);

    const started = Date.now();
    progressTimer = setInterval(() => {
      if (finishedOk || fatalError !== null || options.signal.aborted) return;
      void options.cdp
        .eval<number>('window.__BANDORI_THEATER__.getState().videoFrame', { timeoutMs: 2_000 })
        .then((vf) => {
          if (finishedOk || typeof vf !== 'number') return;
          options.report({
            type: 'progress',
            frame: vf,
            totalFrames: options.estimatedTotalFrames,
            progress: Math.min(0.95, vf / Math.max(1, options.estimatedTotalFrames)),
            fps: Number(((vf / Math.max(1, Date.now() - started)) * 1000).toFixed(2)),
          });
        })
        .catch(() => undefined);
    }, 500);
    progressTimer.unref?.();

    const jobPayload: RenderJobPayload = {
      jobId: options.jobId,
      outputPath: pipeOpts.outPath,
      width: pipeOpts.width,
      height: pipeOpts.height,
      fps: pipeOpts.fps,
      crf: pipeOpts.crf ?? options.video.crf,
      totalVideoFrames: options.maxVideoFrames,
      pixelFormat: 'yuv420p',
      pboRingSize: options.pboRingSize,
      bridgeWs: {
        url: wsUrl,
        streamId: 1,
        enableRepeat: false,
        closeWhenDone: true,
        // Compositor tab capture includes DOM StoryOverlay dialogue/telop/icon
        // so bridge output matches Page.captureScreenshot content.
        captureSource: 'tab-display',
      },
    };

    const renderCdpTimeoutMs = Math.max(
      600_000,
      Math.min(4 * 60 * 60 * 1_000, options.maxVideoFrames * 200),
    );
    const summary = await options.cdp.eval<RenderSummary>(
      `window.__BANDORI_THEATER__.renderToEnd(${JSON.stringify(jobPayload)})`,
      { timeoutMs: renderCdpTimeoutMs, signal: options.signal },
    );

    if (summary.aborted === true) {
      throw new Error('bridge renderToEnd reported aborted=true');
    }
    throwIfAborted(options.signal);

    // Browser closes WS after flush; TCP ordering guarantees all binary frames
    // were delivered to `message` handlers before the WS close handshake.
    await waitWithTimeout(
      clientClosedPromise,
      15_000,
      'bridge WS client did not close after renderToEnd completed',
    );
    await boundedSettle(processingChain, 30_000);
    if (fatalError !== null) throw fatalError;
    throwIfAborted(options.signal);

    const expectedFrames = summary.framesSent ?? summary.renderedFrames + summary.repeatedFrames;
    if (writtenFrames !== expectedFrames) {
      options.warn(
        `bridge pipe writtenFrames (${writtenFrames}) != render summary frames (${expectedFrames})`,
        'bridge_frame_count_mismatch',
      );
    }

    const reportJson = await startFinishOnce();
    const pipeReport = JSON.parse(reportJson) as NativePipeReport;
    if (
      pipeReport === null ||
      typeof pipeReport !== 'object' ||
      typeof pipeReport.frames !== 'number' ||
      !Number.isFinite(pipeReport.frames)
    ) {
      throw new Error(
        `Invalid PipeReport JSON from finishPipeSessionAsync: ${String(reportJson).slice(0, 120)}`,
      );
    }
    finishedOk = true;
    return {
      videoPath: pipeReport.outPath || options.pipeOutPath,
      frameCount: pipeReport.frames,
      writtenFrames,
      expectedFrames,
      summary,
      pipeReport,
      pipeOpts,
    };
  } finally {
    if (progressTimer !== undefined) clearInterval(progressTimer);
    options.signal.removeEventListener('abort', onOuterAbort);

    if (!finishedOk && !cleanupDone) {
      cleanupDone = true;
      if (handle >= 0) {
        try {
          options.pipeApi.abortPipeSession(handle);
        } catch {
          // ignore
        }
      }
      const cs = getClientSocket();
      if (cs !== null) {
        try {
          cs.terminate();
        } catch {
          // ignore
        }
      }
      await boundedSettle(processingChain, 5_000);
      if (finishStarted !== null) {
        await boundedSettle(finishStarted, 10_000);
      }
      if (handle >= 0) {
        try {
          options.pipeApi.abortPipeSession(handle);
        } catch {
          // ignore
        }
      }
      await fs
        .rm(`${options.pipeOutPath}.partial.mp4`, { force: true, maxRetries: 10, retryDelay: 200 })
        .catch(() => undefined);
      await fs
        .rm(options.pipeOutPath, { force: true, maxRetries: 10, retryDelay: 200 })
        .catch(() => undefined);
      options.logger.warn(`[export] bridge pipe aborted/cleaned for job ${options.jobId}`);
    }

    const cs = getClientSocket();
    if (cs !== null && cs.readyState === WebSocket.OPEN) {
      try {
        cs.close(1_000, 'bridge session closed');
      } catch {
        // ignore
      }
    }
    await closeServers();
  }
}

// ---------------------------------------------------------------------------
// Factory exported for `src/host/main.ts`
// ---------------------------------------------------------------------------

export async function createExportBridgeAdapter(
  context: ExtendedExportAdapterContext,
  deps: ExportBridgeAdapterDeps = {},
): Promise<ExportBridgeAdapter> {
  const { config, cacheRoot, outputDir, rendererDir, logger } = context;
  const cwd = process.cwd();
  const assetsDir = path.join(cacheRoot, 'assets');
  const catalogDir = path.join(cacheRoot, 'catalog');

  const assetCache =
    context.assetCache ??
    new AssetCache({
      cacheDir: toPosixRelative(cwd, assetsDir) || 'cache/assets',
      catalogDir: toPosixRelative(cwd, catalogDir) || 'cache/catalog',
      client: new BestdoriClient({
        minIntervalMs: config.assets.minIntervalMs,
        maxConcurrent: config.assets.maxConcurrent,
        maxRetries: config.assets.maxRetries,
        circuitBreakerFailures: config.assets.circuitBreakerFailures,
        circuitBreakerCooldownMs: config.assets.circuitBreakerCooldownMs,
      }),
    });

  const tts = context.tts ?? new TtsClient({ config: config.tts, cacheDir: cacheRoot });
  const oneshotRegistry = context.oneshotRegistry ?? null;

  const rustExporter =
    deps.rustExporter !== undefined
      ? deps.rustExporter
      : config.export.useRustExporter
        ? createRustExporter({
            useRustNapi: config.export.useRustNapi,
            ...(config.export.rustNapiPath.trim() === ''
              ? {}
              : { napiPath: config.export.rustNapiPath }),
            ...(config.export.rustCliPath.trim() === ''
              ? {}
              : { cliPath: config.export.rustCliPath }),
          })
        : null;

  const spawnChild: typeof spawn = deps.spawnProcess ?? spawn;
  const devToolsFetch: typeof fetch = deps.devToolsFetch ?? fetch;
  const makeJobTempDir = deps.mkdtemp ?? ((prefix: string) => fs.mkdtemp(prefix));
  const makeCdpClient = (wsUrl: string): PageCdpClient =>
    deps.createCdpClient !== undefined ? deps.createCdpClient(wsUrl) : new PageCdpClient(wsUrl);

  let mode: RustExporterMode = 'none';
  let rustAvailable = false;
  let rustVersion: string | undefined;
  if (rustExporter !== null) {
    mode = rustExporter.mode;
    rustAvailable = rustExporter.available;
    if (rustAvailable) {
      try {
        const ver = await rustExporter.version();
        if (ver !== null) rustVersion = ver;
      } catch (error) {
        logger.warn(
          `[export] rust exporter version probe failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  let staticServer: StaticServer | null = null;
  let staticServerPromise: Promise<StaticServer> | null = null;
  let browser: DirectChromiumBrowser | null = null;
  const bridgeFlagBrowsers = new WeakSet<DirectChromiumBrowser>();
  let browserPromise: Promise<DirectChromiumBrowser> | null = null;
  let disposed = false;

  // Serialize browser launch / stale close / recycle so concurrent ensureBrowser
  // calls share one in-flight launch and never race a recycle close.
  let browserChain: Promise<unknown> = Promise.resolve();
  const withBrowserLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = browserChain.then(
      () => fn(),
      () => fn(),
    );
    browserChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const ensureStaticServer = (): Promise<StaticServer> => {
    if (disposed) return Promise.reject(new Error('Export bridge adapter is disposed'));
    if (staticServer !== null) return Promise.resolve(staticServer);
    if (staticServerPromise === null) {
      staticServerPromise = startLoopbackAssetServer(rendererDir, cacheRoot)
        .then((srv) => {
          if (disposed) {
            void srv.close().catch(() => undefined);
            throw new Error('Export bridge adapter is disposed');
          }
          staticServer = srv;
          return srv;
        })
        .catch((error: unknown) => {
          staticServerPromise = null;
          throw error;
        });
    }
    return staticServerPromise;
  };

  const launchBrowserLocked = async (
    video: VideoConfig,
    forBridge = false,
  ): Promise<DirectChromiumBrowser> => {
    if (disposed) throw new Error('Export bridge adapter is disposed');
    if (browser !== null && !browser.isClosed && (!forBridge || bridgeFlagBrowsers.has(browser))) {
      return browser;
    }
    if (browser !== null) {
      const stale = browser;
      browser = null;
      await stale.close().catch(() => undefined);
    }
    const extraArgs: string[] = ['--enable-webgl'];
    if (shouldUseSwiftShader(video, process.env)) {
      extraArgs.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
    }
    if (forBridge) {
      // Page-side getDisplayMedia tab capture must auto-grant without user prompt.
      extraArgs.push(
        '--use-fake-ui-for-media-stream',
        '--auto-select-tab-capture-source-by-default',
      );
    }
    const launchOptions = {
      chromePath: config.render.chromePath.trim() === '' ? undefined : config.render.chromePath,
      devShmMinMb: config.render.devShmMinMb,
      windowSize: { width: video.width, height: video.height },
      extraArgs,
    };
    const launchPromise =
      deps.launchBrowser !== undefined
        ? deps.launchBrowser(launchOptions)
        : DirectChromiumBrowser.launch(launchOptions);
    browserPromise = launchPromise;
    try {
      const launched = await launchPromise;
      if (forBridge) bridgeFlagBrowsers.add(launched);
      if (disposed) {
        await launched.close().catch(() => undefined);
        throw new Error('Export bridge adapter is disposed');
      }
      browser = launched;
      return launched;
    } finally {
      if (browserPromise === launchPromise) browserPromise = null;
    }
  };

  const ensureBrowser = (video: VideoConfig, forBridge = false): Promise<DirectChromiumBrowser> => {
    if (disposed) return Promise.reject(new Error('Export bridge adapter is disposed'));
    if (browser !== null && !browser.isClosed && (!forBridge || bridgeFlagBrowsers.has(browser))) {
      return Promise.resolve(browser);
    }
    return withBrowserLock(() => launchBrowserLocked(video, forBridge));
  };

  const resolveBridgePipeApi = (): NativePipeApi | null => {
    if (deps.pipeApi !== undefined) return deps.pipeApi;
    const fromRust = rustExporter?.pipeApi() ?? null;
    if (fromRust !== null) return fromRust;
    if (!config.export.useRustNapi) return null;
    const dedicated = createRustExporter({
      useRustExporter: true,
      useRustNapi: true,
      ...(config.export.rustNapiPath.trim() === '' ? {} : { napiPath: config.export.rustNapiPath }),
      ...(config.export.rustCliPath.trim() === '' ? {} : { cliPath: config.export.rustCliPath }),
    });
    return dedicated.pipeApi();
  };

  const sdkUrl = resolveDefaultSdkUrl(config, cwd, cacheRoot);
  const fontUrl = resolveDefaultFontUrl(config, cwd, cacheRoot);

  let activeTasks = 0;
  let completedSinceBrowserRestart = 0;
  let restartPending = false;

  const maybeRecycleBrowser = async (): Promise<void> => {
    const rawEvery = Number(config.render.browserRecycleExports);
    const recycleEvery = Number.isFinite(rawEvery) && rawEvery > 0 ? Math.floor(rawEvery) : 0;
    if (recycleEvery > 0 && completedSinceBrowserRestart >= recycleEvery) restartPending = true;
    if (!restartPending || activeTasks !== 0) return;
    await withBrowserLock(async () => {
      // Re-check inside lock: a new execute() may have started while we queued.
      if (activeTasks !== 0 || !restartPending) return;
      const target = browser;
      browser = null;
      completedSinceBrowserRestart = 0;
      restartPending = false;
      if (target !== null) await target.close().catch(() => undefined);
    });
  };

  const runExportJob: ExportBridgeAdapter['execute'] = async (request, execCtx) => {
    const { jobId, signal, report } = execCtx;
    const startedMs = Date.now();
    const warnings: string[] = [];
    const phaseTimings: Record<string, number> = {};
    const video = mergeVideoConfig(config.video, request.video);
    // P1-19 grey-release switch: code default is strictly 'cdp-jpeg'.
    const pipelineMode: 'cdp-jpeg' | 'bridge' =
      deps.pipelineMode ??
      (process.env.BANDORI_RENDER_PIPELINE === 'bridge' ? 'bridge' : 'cdp-jpeg');
    const ffmpegInfo = resolveFfmpeg({
      env:
        video.ffmpegPath.trim() === ''
          ? process.env
          : { ...process.env, BANDORI_FFMPEG_PATH: video.ffmpegPath.trim() },
    });
    if (ffmpegInfo === null) {
      throw new Error('FFmpeg binary not found: set BANDORI_FFMPEG_PATH or install ffmpeg on PATH');
    }

    const warn = (message: string, code?: string): void => {
      warnings.push(message);
      report({ type: 'warning', message, ...(code === undefined ? {} : { code }) });
    };

    const stem = safeFileStem(jobId);
    await fs.mkdir(outputDir, { recursive: true });
    // All intermediate video/mux/segment/concat/TTS files live in a private
    // per-job temp dir outside `outputDir` and are removed as one unit in
    // `finally` after every child process has been stopped.
    const jobTempDir = await makeJobTempDir(path.join(os.tmpdir(), `bandori-export-${stem}-`));
    const finalMp4Name = `${stem}.mp4`;
    const finalMp4Path = path.join(outputDir, finalMp4Name);
    const diagName = `${stem}.diagnostics.json`;
    const diagPath = path.join(outputDir, diagName);
    let tempVideoPath = path.join(jobTempDir, `${stem}-video.mp4`);
    const tempMuxPath = path.join(jobTempDir, `${stem}-mux.mp4`);
    const segDir = path.join(jobTempDir, 'segments');
    const tempFiles: string[] = [tempVideoPath, tempMuxPath];

    const story: StoryScript = structuredClone(request.story);
    let cdp: PageCdpClient | null = null;
    let targetId: string | null = null;
    let ffProc: ChildProcess | null = null;
    let ffExitPromise: Promise<void> | null = null;
    let tracksCleanup: { srv: StaticServer; key: string } | null = null;

    try {
      // ---- Phase 1: materialize referenced Bestdori assets --------------
      const tAssets = Date.now();
      report({
        type: 'phase',
        phase: 'assets',
        message: 'Fetching Live2D, backgrounds, and audio',
      });
      throwIfAborted(signal);

      const catalog = await loadCatalog(catalogDir).catch(() => ({
        bands: [],
        characters: [],
        outfits: [],
        backgrounds: [],
        bgm: [],
        se: [],
        summary: {
          counts: {
            bands: 0,
            characters: 0,
            outfits: 0,
            backgrounds: 0,
            bgm: 0,
            se: 0,
            models: 0,
          },
          regions: [],
          lastSyncedAt: null,
        },
      }));

      const characters: Record<string, ResolvedCharacterAsset> = {};
      for (const actor of story.appearCharacters) {
        throwIfAborted(signal);
        try {
          const bundle = await assetCache.ensureLive2dBundle(actor.costumeType, {
            characterId: actor.characterId,
            signal,
          });
          characters[String(actor.characterId)] = {
            characterId: actor.characterId,
            costumeType: actor.costumeType,
            bundleKey: actor.costumeType,
            runtime: 'cubism2',
            modelJsonUrl: cacheUrlFor(cacheRoot, bundle.modelJsonAbsolutePath),
            textureUrls: [],
            motionNames: [...bundle.manifest.motions],
            expressionNames: [...bundle.manifest.expressions],
            idleExpressionName: 'default',
            ...(actor.displayName === undefined ? {} : { displayName: actor.displayName }),
            ...(actor.accentColor === undefined ? {} : { accentColor: actor.accentColor }),
          };
        } catch (error) {
          throwIfAborted(signal);
          warn(
            `Live2D bundle unavailable for ${actor.costumeType}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'asset_missing',
          );
        }
      }

      const bgIds = new Set<string>([story.initial.bgId]);
      for (const beat of story.beats) {
        if (beat.kind === 'effect' && beat.effectType === 7) {
          const nextBg = (beat.stringValSub || beat.stringVal).trim();
          if (nextBg.length > 0) bgIds.add(nextBg);
        }
      }
      const backgrounds: Record<string, ResolvedBackgroundAsset> = {};
      for (const bgId of bgIds) {
        throwIfAborted(signal);
        try {
          const asset = await assetCache.ensureBackground(bgId, { signal });
          const meta = catalog.backgrounds.find((entry) => entry.bgId === bgId);
          backgrounds[bgId] = {
            bgId,
            bundleKey: meta?.bundleKey ?? asset.localPath.split('/').slice(0, 2).join('/'),
            imageUrl: cacheUrlFor(cacheRoot, asset.absolutePath),
            width: 1024,
            height: 1024,
            anamorphic: true,
            displayAspectRatio: video.backgroundDisplayAspect,
          };
        } catch (error) {
          throwIfAborted(signal);
          warn(
            `Background unavailable for ${bgId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'asset_missing',
          );
        }
      }

      const bgmIds = new Set<string>();
      if (!isSilenceBgm(story.initial.bgm) && story.initial.bgm) {
        bgmIds.add(story.initial.bgm);
      }
      for (const beat of story.beats) {
        if (
          beat.kind === 'sound' &&
          beat.channel === 'bgm' &&
          !isSilenceBgm(beat.bgm) &&
          beat.bgm
        ) {
          bgmIds.add(beat.bgm);
        }
      }
      const bgmPaths = new Map<string, string>();
      const bgmAssets: Record<string, ResolvedAudioAsset> = {};
      for (const bgmId of bgmIds) {
        throwIfAborted(signal);
        try {
          const meta = catalog.bgm.find((entry) => entry.id.toLowerCase() === bgmId.toLowerCase());
          const bundlePath = meta?.bundlePath ?? `sound/scenario/bgm/${bgmId.toLowerCase()}`;
          let fileName = meta?.fileName ?? `${bgmId}.mp3`;
          let asset;
          try {
            asset = await assetCache.ensureBgm({ key: bgmId, bundlePath, fileName }, { signal });
          } catch {
            const resolved = await assetCache.resolveBgmFileName(bgmId, bundlePath, { signal });
            fileName = resolved.fileName;
            asset = await assetCache.ensureBgm({ key: bgmId, bundlePath, fileName }, { signal });
          }
          bgmPaths.set(bgmId.toLowerCase(), asset.absolutePath);
          bgmAssets[bgmId] = { id: bgmId, url: cacheUrlFor(cacheRoot, asset.absolutePath) };
        } catch (error) {
          throwIfAborted(signal);
          warn(
            `BGM unavailable for ${bgmId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'asset_missing',
          );
        }
      }

      const seKeys = new Set<string>();
      for (const beat of story.beats) {
        if (beat.kind === 'sound' && beat.channel === 'se' && beat.seBundleName && beat.se) {
          seKeys.add(`${beat.seBundleName}:${beat.se}`);
        } else if (beat.kind === 'say' && beat.inlineSound !== undefined) {
          seKeys.add(`${beat.inlineSound.seBundleName}:${beat.inlineSound.se}`);
        }
      }
      const sePaths = new Map<string, string>();
      const seAssets: Record<string, ResolvedAudioAsset> = {};
      for (const seKey of seKeys) {
        throwIfAborted(signal);
        const sep = seKey.indexOf(':');
        const seBundleName = seKey.slice(0, sep);
        const seName = seKey.slice(sep + 1);
        try {
          const asset = await assetCache.ensureSe({ seBundleName, seName }, { signal });
          sePaths.set(seKey, asset.absolutePath);
          seAssets[seKey] = { id: seKey, url: cacheUrlFor(cacheRoot, asset.absolutePath) };
        } catch (error) {
          throwIfAborted(signal);
          warn(
            `SE unavailable for ${seKey}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'asset_missing',
          );
        }
      }
      phaseTimings['assetsMs'] = Date.now() - tAssets;

      // ---- Phase 2: optional TTS synthesis + RMS envelopes --------------
      const tTts = Date.now();
      const lipSyncTracks: Record<string, LipSyncTrackData> = Object.create(null) as Record<
        string,
        LipSyncTrackData
      >;
      const voiceWavs = new Map<string, { path: string; durationSec: number; volume: number }>();
      let ttsUnconfiguredVoiceLines = 0;
      let ttsUnconfiguredVoiceCharacterIds: number[] = [];
      const ttsUntranslatedBeatIds: string[] = [];
      let ttsSkippedNonVerbalLines = 0;
      if (tts.enabled) {
        report({ type: 'phase', phase: 'tts', message: 'Synthesizing voice lines' });
        // Deterministic TTS preflight: classify untranslated (empty `textOverride`
        // on speakable text), non-verbal (punctuation-only body), and unconfigured
        // voice lines BEFORE synthesis so silent drops are never invisible.
        const plannedTts: Array<{
          beat: SayBeat;
          profile: TtsVoiceProfile;
          spokenText: string;
        }> = [];
        const unconfiguredCounts = new Map<number, number>();
        for (const beat of story.beats) {
          if (beat.kind !== 'say') continue;
          // Keep existing mode-2 and speakerId >= 900_000 skip semantics unchanged.
          if (beat.lipSyncMode === 0 || beat.speakerId <= 0 || beat.speakerId >= 900_000) {
            continue;
          }
          const spokenText = (beat.voice?.textOverride ?? '').trim();
          if (spokenText.length === 0) {
            if (/[\p{L}\p{N}]/u.test(beat.body)) {
              ttsUntranslatedBeatIds.push(beat.id);
              warn(
                `TTS untranslated textOverride missing for beat ${beat.id} (speaker ${beat.speakerId}); skipped synthesis rather than dropping silently`,
                'tts_untranslated',
              );
            } else {
              ttsSkippedNonVerbalLines += 1;
            }
            continue;
          }
          const variant = config.tts.variant;
          // v5 stage-direction/tag-only text (`[轻笑]`, `[pause]`): skip cleanly as
          // non-verbal rather than synthesizing a bare tag or empty input over HTTP.
          if (isIrodoriV5(variant) && extractSpeakableV5Text(spokenText) === '') {
            ttsSkippedNonVerbalLines += 1;
            continue;
          }
          const profile: TtsVoiceProfile | undefined =
            oneshotRegistry?.resolveVoice(beat.speakerId, beat.voice?.emotion, variant) ??
            tts.voiceFor(beat.speakerId);
          if (profile === undefined) {
            unconfiguredCounts.set(
              beat.speakerId,
              (unconfiguredCounts.get(beat.speakerId) ?? 0) + 1,
            );
            ttsUnconfiguredVoiceLines += 1;
            continue;
          }
          plannedTts.push({ beat, profile, spokenText });
        }
        ttsUnconfiguredVoiceCharacterIds = [...unconfiguredCounts.keys()].sort((a, b) => a - b);
        if (ttsUnconfiguredVoiceCharacterIds.length > 0) {
          const detailParts = ttsUnconfiguredVoiceCharacterIds
            .slice(0, 5)
            .map((id) => {
              const name = getCharacterProfile(id)?.name.en ?? `character ${id}`;
              return `${name}(#${id}): ${unconfiguredCounts.get(id) ?? 0} line(s)`;
            })
            .join('; ');
          const summaryMsg =
            `TTS unconfigured voice for ${ttsUnconfiguredVoiceCharacterIds.length} character(s), ` +
            `${ttsUnconfiguredVoiceLines} line(s) skipped (configure one-shot persona_storage or tts.voices): ${detailParts}`;
          warn(summaryMsg, 'tts_unconfigured_voice');
          logger.warn(`[export] ${summaryMsg}`);
        }

        let cursor = 0;
        const workerCount = Math.max(1, tts.effectiveConcurrency);
        const runWorker = async (): Promise<void> => {
          while (cursor < plannedTts.length) {
            throwIfAborted(signal);
            const idx = cursor++;
            const planned = plannedTts[idx];
            if (planned === undefined) continue;
            const { beat, profile, spokenText } = planned;
            const res = await tts.synthesize({
              lineId: beat.id,
              characterId: beat.speakerId,
              text: spokenText,
              caption: beat.voice?.ttsCaption,
              emotion: beat.voice?.emotion,
              speed: beat.voice?.ttsSpeed,
              specialScene: beat.voice?.ttsSpecialScene,
              voice: profile,
              lipSyncMode: beat.lipSyncMode,
              signal,
            });
            throwIfAborted(signal);
            if (res.silent) {
              if (res.fallbackReason !== undefined && res.fallbackReason !== null) {
                warn(`TTS silent for ${beat.id}: ${res.fallbackReason}`, 'tts_fallback');
              }
              continue;
            }
            const idHash = createHash('sha256').update(beat.id).digest('hex').slice(0, 10);
            const safePart = safeFileStem(beat.id).slice(0, 40) || 'line';
            const wavPath = path.join(jobTempDir, `tts-${safePart}-${idHash}.wav`);
            tempFiles.push(wavPath);
            await fs.writeFile(wavPath, res.audio);
            const env = parseWavEnvelopeFromBuffer(res.audio, video.fps);
            if (env.durationSec > 0.05) {
              let track: LipSyncTrackData | null = null;
              if (rustExporter !== null && typeof rustExporter.lipSyncTrackFromWav === 'function') {
                try {
                  track = await rustExporter.lipSyncTrackFromWav(wavPath, { signal });
                } catch {
                  track = null;
                }
              }
              if (track === null) {
                const decoded = decodeWavToMonoSamples(res.audio);
                if (decoded !== null && decoded.samples.length > 0) {
                  track = buildLipSyncTrackFromMono(decoded.samples, decoded.sampleRate, 1);
                }
              }
              if (track !== null) lipSyncTracks[beat.id] = track;
              voiceWavs.set(beat.id, {
                path: wavPath,
                durationSec: env.durationSec,
                volume: beat.voice?.volume ?? 1,
              });
              const neededPad = Math.max(
                0.15,
                Number((env.durationSec + 0.38 - baseSayDurationSec(beat.body)).toFixed(3)),
              );
              beat.waitAfterSec = Math.max(beat.waitAfterSec ?? 0, neededPad);
            }
          }
        };
        const ttsSettled = await Promise.allSettled(
          Array.from({ length: workerCount }, () => runWorker()),
        );
        throwIfAborted(signal);
        const ttsFailed = ttsSettled.find((r) => r.status === 'rejected');
        if (ttsFailed !== undefined && ttsFailed.status === 'rejected') {
          throw ttsFailed.reason;
        }
      }
      phaseTimings['ttsMs'] = Date.now() - tTts;

      // ---- Phase 3: render frames in Direct Chromium -> FFmpeg pipe -----
      const tRender = Date.now();
      report({ type: 'phase', phase: 'rendering', message: 'Rendering frames in Chromium' });
      throwIfAborted(signal);

      const srv = await ensureStaticServer();
      let lipSyncTracksUrl: string | undefined;
      if (Object.keys(lipSyncTracks).length > 0) {
        const trackKey = createHash('sha256')
          .update(`${jobTempDir}:${startedMs}:${Math.random()}`)
          .digest('hex')
          .slice(0, 24);
        const trackPath = srv.serveJson(trackKey, lipSyncTracks);
        lipSyncTracksUrl = `${srv.baseUrl}${trackPath}`;
        tracksCleanup = { srv, key: trackKey };
      }
      const bridgeInitPayload = {
        width: video.width,
        height: video.height,
        fps: video.fps,
        pboRingSize: config.render.pboRingSize,
        cubism2SdkUrl: sdkUrl,
        fontUrl,
        bridgeToken: context.bridgeToken,
        preferredPixelFormat: 'yuv420p',
        ...(lipSyncTracksUrl === undefined ? {} : { lipSyncTracksUrl }),
      };
      const chrome = await ensureBrowser(video, pipelineMode === 'bridge');
      const pageUrl = `${srv.baseUrl}/?cubism2SdkUrl=${encodeURIComponent(sdkUrl)}`;
      const newTargetUrl = `http://127.0.0.1:${chrome.port}/json/new?about%3Ablank`;
      const targetResp = await devToolsFetch(newTargetUrl, { method: 'PUT', signal });
      if (!targetResp.ok) {
        throw new Error(`DevTools PUT /json/new failed with HTTP ${targetResp.status}`);
      }
      const target = (await targetResp.json()) as { id?: string; webSocketDebuggerUrl?: string };
      if (!target.id || !target.webSocketDebuggerUrl) {
        throw new Error('DevTools /json/new did not return webSocketDebuggerUrl');
      }
      targetId = target.id;

      cdp = makeCdpClient(target.webSocketDebuggerUrl);
      await cdp.open({ signal });
      await cdp.send('Runtime.enable', {}, { signal });
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: video.width,
          height: video.height,
          deviceScaleFactor: 1,
          mobile: false,
        },
        { signal },
      );
      await cdp.send('Page.navigate', { url: pageUrl }, { signal });

      let bridgeReady = false;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        throwIfAborted(signal);
        if (
          await cdp.eval<boolean>('Boolean(window.__BANDORI_THEATER__)', {
            signal,
          })
        ) {
          bridgeReady = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (!bridgeReady) throw new Error('Renderer bridge did not become ready in time');

      const initInfo = await cdp.eval<{
        webglRenderer: string;
        cubism2Loaded: boolean;
        cubism4Loaded: boolean;
      }>(`window.__BANDORI_THEATER__.init(${JSON.stringify(bridgeInitPayload)})`, {
        timeoutMs: INIT_CDP_TIMEOUT_MS,
        signal,
      });

      const resolvedAssets: ResolvedAssetMap = {
        characters,
        backgrounds,
        bgm: bgmAssets,
        se: seAssets,
        fonts: { uiFontUrl: fontUrl },
      };
      const loadRes = await cdp.eval<{ estimatedFrames: number }>(
        `window.__BANDORI_THEATER__.loadStory(${JSON.stringify(story)}, ${JSON.stringify(resolvedAssets)})`,
        { timeoutMs: INIT_CDP_TIMEOUT_MS, signal },
      );
      const estimatedTotalFrames = Math.max(
        1,
        Math.ceil((loadRes.estimatedFrames * video.fps) / 60),
      );

      const configuredFamily = resolveEncoderFamily(video);
      const codec: VideoCodec = video.codec;
      // Trial-probe 3 frames BEFORE opening the real encode pipe:
      // QSV/VAAPI low_power -> same backend non-low_power -> CPU libx264/libx265.
      const encoderSelection = await selectWorkingEncoderArgs({
        ffmpegPath: ffmpegInfo.path,
        family: configuredFamily,
        codec,
        crf: video.crf,
        lowPower: video.lowPower ?? true,
        vaapiDevice: video.vaapiDevice,
        signal,
      });
      throwIfAborted(signal);
      const family = encoderSelection.family;
      const encArgs = encoderSelection.args;
      const ffArgs = [
        '-y',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-framerate',
        String(video.fps),
        '-i',
        'pipe:0',
        '-vf',
        buildJpegToBt709Filter(video, family),
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-color_range',
        'tv',
        ...encArgs,
        '-an',
        '-movflags',
        '+faststart',
        tempVideoPath,
      ];

      const beatStartMs = new Map<string, number>();
      if (story.beats[0] !== undefined) beatStartMs.set(story.beats[0].id, 0);
      let lastRecordedBi = 0;
      const recordBeatProgress = (bi: number, ms: number): void => {
        const clamped = Math.min(bi, story.beats.length - 1);
        for (let k = lastRecordedBi + 1; k <= clamped; k += 1) {
          const skipped = story.beats[k];
          if (skipped !== undefined && !beatStartMs.has(skipped.id)) {
            beatStartMs.set(skipped.id, ms);
          }
        }
        if (clamped > lastRecordedBi) lastRecordedBi = clamped;
      };
      const maxVideoFrames = Math.min(
        video.fps * MAX_VIDEO_SECONDS,
        estimatedTotalFrames + video.fps * 4,
      );
      let frameCount = 0;
      const segPageErrors: string[] = [];

      // ---- Optional multi-browser parallel segment rendering ------------
      const activeRust = rustExporter;
      const segmentJobs = resolveSegmentJobBudget(config.export.exportJobs);
      const memorySnapshot = (deps.memoryProbe ?? (() => evaluateMemoryGuardrail()))();
      const memoryGuardrailOk = isMemoryGuardrailSatisfied(
        memorySnapshot,
        config.render.minFreeMemoryMb,
      );
      const useParallelSegs =
        pipelineMode !== 'bridge' &&
        activeRust !== null &&
        activeRust.available &&
        shouldUseParallelSegments({
          totalFrames: estimatedTotalFrames,
          exportJobs: segmentJobs,
          useRustExporter: config.export.useRustExporter,
          memoryGuardrailOk,
          idleWorkers: segmentJobs,
          queuedPeers: Math.max(0, activeTasks - 1),
          snippetCount: story.beats.length,
        });

      if (
        activeRust !== null &&
        useParallelSegs &&
        estimatedTotalFrames >= PARALLEL_SEGMENT_MIN_FRAMES
      ) {
        try {
          const plan = await activeRust.planSegments(
            { startFrame: 0, endFrame: estimatedTotalFrames, fps: video.fps },
            segmentJobs,
            { signal },
          );
          if (plan.segments.length > 1) {
            // Pre-scan on its own temporary target so the main prepared tab stays at frame 0
            // and sequential rendering remains available as a clean fallback.
            let lastStoryVideoFrame = estimatedTotalFrames;
            let prescanCdp: PageCdpClient | null = null;
            let prescanTargetId: string | null = null;
            try {
              const psResp = await devToolsFetch(newTargetUrl, { method: 'PUT', signal });
              if (!psResp.ok) {
                throw new Error(`Pre-scan /json/new HTTP ${psResp.status}`);
              }
              const psTarget = (await psResp.json()) as {
                id?: string;
                webSocketDebuggerUrl?: string;
              };
              prescanTargetId = typeof psTarget.id === 'string' ? psTarget.id : null;
              if (!psTarget.id || !psTarget.webSocketDebuggerUrl) {
                throw new Error('Pre-scan target missing debugger URL');
              }
              prescanCdp = makeCdpClient(psTarget.webSocketDebuggerUrl);
              await prescanCdp.open({ signal });
              await prescanCdp.send('Runtime.enable', {}, { signal });
              await prescanCdp.send(
                'Emulation.setDeviceMetricsOverride',
                {
                  width: video.width,
                  height: video.height,
                  deviceScaleFactor: 1,
                  mobile: false,
                },
                { signal },
              );
              await prescanCdp.send('Page.navigate', { url: pageUrl }, { signal });
              let psReady = false;
              for (let a = 0; a < 80; a += 1) {
                throwIfAborted(signal);
                if (
                  await prescanCdp.eval<boolean>('Boolean(window.__BANDORI_THEATER__)', {
                    signal,
                  })
                ) {
                  psReady = true;
                  break;
                }
                await new Promise((r) => setTimeout(r, 150));
              }
              if (!psReady) throw new Error('Pre-scan renderer bridge did not become ready');
              await prescanCdp.eval(
                `window.__BANDORI_THEATER__.init(${JSON.stringify(bridgeInitPayload)})`,
                { timeoutMs: INIT_CDP_TIMEOUT_MS, signal },
              );
              await prescanCdp.eval(
                `window.__BANDORI_THEATER__.loadStory(${JSON.stringify(story)}, ${JSON.stringify(resolvedAssets)})`,
                { timeoutMs: INIT_CDP_TIMEOUT_MS, signal },
              );
              for (let vf = 0; vf < maxVideoFrames; vf += 1) {
                throwIfAborted(signal);
                if (vf > 0) {
                  const steps = storyStepsForVideoFrame(vf - 1, video.fps);
                  if (steps > 0) {
                    await prescanCdp.eval(`window.__BANDORI_THEATER__.stepFrames(${steps})`, {
                      signal,
                    });
                  }
                }
                const diag = await prescanCdp.eval<{ timings?: { beatIndex?: number } }>(
                  'window.__BANDORI_THEATER__.getDiagnostics()',
                  { signal },
                );
                const bi = diag.timings?.beatIndex ?? 0;
                recordBeatProgress(bi, Math.round((vf / video.fps) * 1000));
                lastStoryVideoFrame = vf + 1;
                if (bi >= story.beats.length) break;
              }
            } finally {
              prescanCdp?.close();
              if (prescanTargetId !== null) {
                await chrome.devTools.closeTarget(prescanTargetId).catch(() => undefined);
              }
            }

            const effectiveSegments = computeRenderableSegments(plan.segments, lastStoryVideoFrame);
            const renderedTotalFrames = effectiveSegments.reduce((sum, s) => sum + s.frames, 0);
            if (renderedTotalFrames <= 0) {
              throw new Error('Parallel segment plan produced zero renderable frames');
            }

            await fs.mkdir(segDir, { recursive: true });
            const renderOneSegment = async (
              seg: RenderableSegment,
              workerSignal: AbortSignal,
            ): Promise<{ path: string; frames: number }> => {
              const segPath = path.join(segDir, `seg-${seg.index}.mp4`);
              tempFiles.push(segPath);
              let segTargetId: string | null = null;
              let segCdp: PageCdpClient | null = null;
              let segFf: ChildProcess | null = null;
              let segExit: Promise<void> | null = null;
              const killSegFf = (): void => {
                try {
                  segFf?.kill('SIGKILL');
                } catch {
                  // ignore
                }
              };
              workerSignal.addEventListener('abort', killSegFf, { once: true });
              try {
                throwIfAborted(workerSignal);
                const segTargetResp = await devToolsFetch(newTargetUrl, {
                  method: 'PUT',
                  signal: workerSignal,
                });
                if (!segTargetResp.ok) {
                  throw new Error(`Segment ${seg.index} /json/new HTTP ${segTargetResp.status}`);
                }
                const segTarget = (await segTargetResp.json()) as {
                  id?: string;
                  webSocketDebuggerUrl?: string;
                };
                segTargetId = typeof segTarget.id === 'string' ? segTarget.id : null;
                if (!segTarget.id || !segTarget.webSocketDebuggerUrl) {
                  throw new Error(`Segment ${seg.index} missing debugger URL`);
                }
                segCdp = makeCdpClient(segTarget.webSocketDebuggerUrl);
                await segCdp.open({ signal: workerSignal });
                await segCdp.send('Runtime.enable', {}, { signal: workerSignal });
                await segCdp.send(
                  'Emulation.setDeviceMetricsOverride',
                  {
                    width: video.width,
                    height: video.height,
                    deviceScaleFactor: 1,
                    mobile: false,
                  },
                  { signal: workerSignal },
                );
                await segCdp.send('Page.navigate', { url: pageUrl }, { signal: workerSignal });
                let segBridgeReady = false;
                for (let a = 0; a < 80; a += 1) {
                  throwIfAborted(workerSignal);
                  if (
                    await segCdp.eval<boolean>('Boolean(window.__BANDORI_THEATER__)', {
                      signal: workerSignal,
                    })
                  ) {
                    segBridgeReady = true;
                    break;
                  }
                  await new Promise((r) => setTimeout(r, 150));
                }
                if (!segBridgeReady) {
                  throw new Error(`Segment ${seg.index} renderer bridge timeout`);
                }
                await segCdp.eval(
                  `window.__BANDORI_THEATER__.init(${JSON.stringify(bridgeInitPayload)})`,
                  { timeoutMs: INIT_CDP_TIMEOUT_MS, signal: workerSignal },
                );
                await segCdp.eval(
                  `window.__BANDORI_THEATER__.loadStory(${JSON.stringify(story)}, ${JSON.stringify(resolvedAssets)})`,
                  { timeoutMs: INIT_CDP_TIMEOUT_MS, signal: workerSignal },
                );
                const targetStoryFrame = storyFrameForVideoFrame(seg.startFrame, video.fps);
                if (targetStoryFrame > 0) {
                  await segCdp.eval(`window.__BANDORI_THEATER__.stepFrames(${targetStoryFrame})`, {
                    timeoutMs: INIT_CDP_TIMEOUT_MS,
                    signal: workerSignal,
                  });
                }
                throwIfAborted(workerSignal);
                let segErr = '';
                segFf = spawnChild(
                  ffmpegInfo.path,
                  [
                    '-y',
                    '-f',
                    'image2pipe',
                    '-vcodec',
                    'mjpeg',
                    '-framerate',
                    String(video.fps),
                    '-i',
                    'pipe:0',
                    '-vf',
                    buildJpegToBt709Filter(video, family),
                    '-colorspace',
                    'bt709',
                    '-color_primaries',
                    'bt709',
                    '-color_trc',
                    'bt709',
                    '-color_range',
                    'tv',
                    ...encArgs,
                    '-an',
                    '-movflags',
                    '+faststart',
                    segPath,
                  ],
                  {
                    stdio: ['pipe', 'ignore', 'pipe'],
                    windowsHide: true,
                    env: sanitizedSubprocessEnv(),
                  },
                );
                const ffChild = segFf;
                ffChild.stdin?.on('error', () => undefined);
                if (workerSignal.aborted) killSegFf();
                segFf.stderr?.on('data', (c: Buffer) => {
                  segErr = (segErr + c.toString('utf8')).slice(-2_000);
                });
                segExit = new Promise<void>((resolve, reject) => {
                  ffChild.once('error', reject);
                  ffChild.once('exit', (code) => {
                    if (code === 0) resolve();
                    else {
                      reject(new Error(`seg ${seg.index} ffmpeg exited ${code}: ${segErr}`));
                    }
                  });
                });
                void segExit.catch(() => undefined);

                for (let f = 0; f < seg.frames; f += 1) {
                  throwIfAborted(workerSignal);
                  if (f > 0) {
                    const steps = storyStepsForVideoFrame(seg.startFrame + f - 1, video.fps);
                    if (steps > 0) {
                      await segCdp.eval(`window.__BANDORI_THEATER__.stepFrames(${steps})`, {
                        signal: workerSignal,
                      });
                    }
                  }
                  const shot = await segCdp.send(
                    'Page.captureScreenshot',
                    {
                      format: 'jpeg',
                      quality: 92,
                    },
                    { signal: workerSignal },
                  );
                  await writeStdin(
                    ffChild,
                    Buffer.from(typeof shot['data'] === 'string' ? shot['data'] : '', 'base64'),
                    workerSignal,
                  );
                  if (f % 15 === 0) {
                    report({
                      type: 'progress',
                      frame: Math.min(renderedTotalFrames, seg.startFrame + f + 1),
                      totalFrames: renderedTotalFrames,
                      progress: Math.min(
                        0.95,
                        (seg.startFrame + f + 1) / Math.max(1, renderedTotalFrames),
                      ),
                      fps: Number(
                        (
                          ((seg.startFrame + f + 1) / Math.max(1, Date.now() - tRender)) *
                          1000
                        ).toFixed(2),
                      ),
                    });
                  }
                }
                ffChild.stdin?.end();
                await segExit;
                throwIfAborted(workerSignal);
                for (const pe of segCdp.pageErrors) segPageErrors.push(String(pe));
                return { path: segPath, frames: seg.frames };
              } finally {
                workerSignal.removeEventListener('abort', killSegFf);
                await stopChild(segFf, segExit);
                segCdp?.close();
                if (segTargetId !== null) {
                  await chrome.devTools.closeTarget(segTargetId).catch(() => undefined);
                }
              }
            };

            // `childAbort` combines outer job cancellation with sibling failure:
            // outer `signal` abort forwards into `childAbort` and any failed
            // segment aborts `childAbort` to cancel its siblings immediately.
            const childAbort = new AbortController();
            const onOuterAbort = (): void => {
              childAbort.abort(abortReason(signal));
            };
            throwIfAborted(signal);
            signal.addEventListener('abort', onOuterAbort, { once: true });
            let failed = false;
            let firstFailure: unknown;
            let settled: PromiseSettledResult<{ path: string; frames: number }>[];
            try {
              settled = await runBoundedAllSettled(
                effectiveSegments,
                resolveSegmentJobBudget(segmentJobs),
                (seg) =>
                  renderOneSegment(seg, childAbort.signal).catch((error: unknown) => {
                    if (!failed) {
                      failed = true;
                      firstFailure = error;
                    }
                    childAbort.abort(error);
                    throw error;
                  }),
              );
            } finally {
              signal.removeEventListener('abort', onOuterAbort);
            }
            throwIfAborted(signal);
            if (failed) throw firstFailure;
            const segOutputs: Array<{ path: string; frames: number }> = [];
            for (const outcome of settled) {
              if (outcome.status === 'fulfilled') segOutputs.push(outcome.value);
            }

            const concatListPath = path.join(segDir, 'concat.ffconcat');
            await activeRust.concatMix(
              {
                outPath: tempVideoPath,
                fps: video.fps,
                segments: segOutputs,
                codec,
                listPath: concatListPath,
                totalFrames: renderedTotalFrames,
              },
              { ffmpegPath: ffmpegInfo.path, signal },
            );
            throwIfAborted(signal);
            frameCount = renderedTotalFrames;
            phaseTimings['parallelSegments'] = segOutputs.length;
          }
        } catch (error) {
          throwIfAborted(signal);
          frameCount = 0;
          warn(
            `Parallel segment render failed, falling back to sequential: ${error instanceof Error ? error.message : String(error)}`,
            'parallel_segment_fallback',
          );
        } finally {
          // All segment tasks have already settled in the bounded pool (or
          // never started). Remove segment intermediates and `.ffconcat` before
          // any sequential fallback or rejection runs.
          await fs
            .rm(segDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
            .catch((rmError: unknown) => {
              logger.warn(
                `[export] failed to remove parallel segment temp dir ${segDir}: ${
                  rmError instanceof Error ? rmError.message : String(rmError)
                }`,
              );
            });
        }
      }

      let bridgePipeDiag: Record<string, unknown> | null = null;
      if (pipelineMode === 'bridge') {
        const mainCdp = cdp;
        if (mainCdp === null) {
          throw new Error('Main render CDP session is unavailable for bridge pipeline');
        }
        const pipeNapi = resolveBridgePipeApi();
        if (pipeNapi === null) {
          throw new Error(
            'BANDORI_RENDER_PIPELINE=bridge requires NAPI pipe API (bandori-export-napi.node); refusing silent fallback',
          );
        }
        throwIfAborted(signal);
        const pipeOutPath = path.join(jobTempDir, `${stem}-pipe-video.mp4`);
        tempFiles.push(pipeOutPath);
        const bridgeRes = await runBridgeVideoPipeline({
          jobId,
          cdp: mainCdp,
          pipeApi: pipeNapi,
          video,
          family,
          probedLowPower: encoderSelection.lowPower,
          ffmpegPath: ffmpegInfo.path,
          pipeOutPath,
          maxVideoFrames,
          estimatedTotalFrames,
          pboRingSize: config.render.pboRingSize,
          signal,
          report,
          warn,
          logger,
        });
        frameCount = bridgeRes.frameCount;
        tempVideoPath = bridgeRes.videoPath;
        for (const t of bridgeRes.summary.beatTimings ?? []) {
          recordBeatProgress(t.beatIndex, t.videoMs);
        }
        bridgePipeDiag = {
          pipeFrames: bridgeRes.pipeReport.frames,
          writtenFrames: bridgeRes.writtenFrames,
          expectedFrames: bridgeRes.expectedFrames,
          pipeEncoder: bridgeRes.pipeOpts.encoder,
          pipeFormat: bridgeRes.pipeOpts.format,
          pipeLowPower: bridgeRes.pipeOpts.lowPower ?? false,
          captureSource: bridgeRes.summary.captureSource ?? 'tab-display',
          captureTrack: bridgeRes.summary.captureTrack ?? null,
          renderSummaryMs: bridgeRes.summary.elapsedMs,
        };
      } else if ((phaseTimings['parallelSegments'] ?? 0) === 0) {
        const mainCdp = cdp;
        if (mainCdp === null) {
          throw new Error('Main render CDP session is unavailable');
        }
        frameCount = 0;
        let ffStderr = '';
        ffProc = spawnChild(ffmpegInfo.path, ffArgs, {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
          env: sanitizedSubprocessEnv(),
        });
        const ffChild = ffProc;
        ffChild.stdin?.on('error', () => undefined);
        ffProc.stderr?.on('data', (chunk: Buffer) => {
          ffStderr = (ffStderr + chunk.toString('utf8')).slice(-2_000);
        });
        const ffExit = new Promise<void>((resolve, reject) => {
          ffChild.once('error', reject);
          ffChild.once('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg video encode exited ${code}: ${ffStderr.trim()}`));
          });
        });
        ffExitPromise = ffExit;
        void ffExit.catch(() => undefined);
        const onSeqAbort = (): void => {
          try {
            ffChild.kill('SIGKILL');
          } catch {
            // ignore
          }
        };
        signal.addEventListener('abort', onSeqAbort, { once: true });
        try {
          for (let vf = 0; vf < maxVideoFrames; vf += 1) {
            throwIfAborted(signal);
            if (vf > 0) {
              const steps = storyStepsForVideoFrame(vf - 1, video.fps);
              if (steps > 0) {
                await mainCdp.eval(`window.__BANDORI_THEATER__.stepFrames(${steps})`, {
                  signal,
                });
              }
            }
            const diag = await mainCdp.eval<{ timings?: { beatIndex?: number } }>(
              'window.__BANDORI_THEATER__.getDiagnostics()',
              { signal },
            );
            const bi = diag.timings?.beatIndex ?? 0;
            recordBeatProgress(bi, Math.round((vf / video.fps) * 1000));

            const shot = await mainCdp.send(
              'Page.captureScreenshot',
              {
                format: 'jpeg',
                quality: 92,
              },
              { signal },
            );
            const dataB64 = typeof shot['data'] === 'string' ? shot['data'] : '';
            await writeStdin(ffChild, Buffer.from(dataB64, 'base64'), signal);
            frameCount = vf + 1;

            if (vf % 15 === 0 || bi >= story.beats.length) {
              report({
                type: 'progress',
                frame: frameCount,
                totalFrames: estimatedTotalFrames,
                progress: Math.min(0.95, frameCount / estimatedTotalFrames),
                fps: Number(((frameCount / Math.max(1, Date.now() - tRender)) * 1000).toFixed(2)),
              });
            }
            if (bi >= story.beats.length) break;
          }

          ffChild.stdin?.end();
          await ffExit;
          throwIfAborted(signal);
          ffProc = null;
        } finally {
          signal.removeEventListener('abort', onSeqAbort);
        }
      }
      if (segPageErrors.length > 0) {
        warn(
          `Segment renderer logged ${segPageErrors.length} exception(s): ${segPageErrors[0]}`,
          'page_error',
        );
      }
      if (cdp !== null && cdp.pageErrors.length > 0) {
        warn(
          `Renderer logged ${cdp.pageErrors.length} exception(s): ${cdp.pageErrors[0]}`,
          'page_error',
        );
      }
      phaseTimings['renderMs'] = Date.now() - tRender;

      // ---- Phase 4: mux multi-segment BGM + SE + TTS WAV tracks ---------
      const tMux = Date.now();
      report({ type: 'phase', phase: 'encoding', message: 'Muxing audio and finalizing MP4' });
      const totalSec = frameCount / video.fps;
      const totalMs = Math.round(totalSec * 1000);

      const bgmEvents: Array<{ ms: number; id: string | null; volume: number }> = [
        { ms: 0, id: story.initial.bgm, volume: story.initial.bgmVolume },
      ];
      for (const beat of story.beats) {
        if (beat.kind === 'sound' && beat.channel === 'bgm') {
          const ms = beatStartMs.get(beat.id);
          if (ms !== undefined) {
            bgmEvents.push({ ms, id: beat.bgm, volume: beat.volume });
          }
        }
      }

      const audioMix = await mixExportAudio({
        bgmEvents,
        beats: story.beats,
        beatStartMs,
        bgmPaths,
        sePaths,
        voiceWavs,
        totalMs,
        totalSec,
        fps: video.fps,
        frameCount,
        codec,
        ffmpegPath: ffmpegInfo.path,
        jobTempDir,
        tempFiles,
        ...(signal !== undefined ? { signal } : {}),
        rustExporter: activeRust,
        tempVideoPath,
        tempMuxPath,
        finalMp4Path,
        warn: (message, code) => warn(message, code),
        deps: {
          runFfmpeg: (args, sig) =>
            runProcess(ffmpegInfo.path, args, sig ?? signal, {
              timeoutMs: deps.ffmpegCommandTimeoutMs ?? 10 * 60_000,
            }),
          moveFile: (src, dest) => moveFile(src, dest),
        },
      });
      if (audioMix.mixedByRust) phaseTimings['audioMixer'] = 1;
      phaseTimings['muxMs'] = Date.now() - tMux;

      const diagnostics = {
        jobId,
        storyId: story.id,
        outputFile: finalMp4Name,
        frameCount,
        fps: video.fps,
        width: video.width,
        height: video.height,
        codec,
        crf: video.crf,
        encoderBackend: family,
        encoderConfiguredBackend: configuredFamily,
        encoderLabel: encoderSelection.label,
        encoderLowPower: encoderSelection.lowPower,
        encoderFellBack: encoderSelection.fellBack,
        ffmpegSource: ffmpegInfo.source,
        pipeline: pipelineMode,
        ...(bridgePipeDiag !== null ? { bridgePipe: bridgePipeDiag } : {}),
        rustMode: mode,
        webglRenderer: initInfo.webglRenderer,
        cubism2Loaded: initInfo.cubism2Loaded,
        bgmTracks: audioMix.bgmTracks,
        seTracks: audioMix.seTracks,
        voiceTracks: audioMix.voiceTracks,
        audioMixerEngine: audioMix.audioMixerEngine,
        bgmSpanCount: audioMix.bgmSpans.length,
        rustMixRetried: audioMix.rustMixRetried,
        rustMixFallbackReason: audioMix.rustMixFallbackReason,
        rustMixFailedCues: audioMix.rustMixFailedCues,
        ttsOkLines: voiceWavs.size,
        ttsUnconfiguredVoiceLines,
        ttsUnconfiguredVoiceCharacterIds,
        ttsUntranslated: ttsUntranslatedBeatIds.length,
        ttsUntranslatedLines: ttsUntranslatedBeatIds.length,
        ttsUntranslatedBeatIds,
        ttsSkippedNonVerbalLines,
        durationSec: Number(totalSec.toFixed(3)),
        wallMs: Date.now() - startedMs,
        phaseTimings,
        warnings,
      };
      throwIfAborted(signal);
      await fs.writeFile(diagPath, JSON.stringify(diagnostics, null, 2), 'utf8');

      return {
        outputFile: finalMp4Name,
        totalFrames: frameCount,
        diagnosticsUrl: `/api/v1/download/${diagName}`,
      };
    } finally {
      if (tracksCleanup !== null) {
        tracksCleanup.srv.removeJson(tracksCleanup.key);
        tracksCleanup = null;
      }
      await stopChild(ffProc, ffExitPromise);
      cdp?.close();
      if (targetId !== null && browser !== null && !browser.isClosed) {
        await browser.devTools.closeTarget(targetId).catch(() => undefined);
      }
      await fs
        .rm(jobTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        .catch((rmError: unknown) => {
          logger.warn(
            `[export] failed to remove job temp dir ${jobTempDir}: ${
              rmError instanceof Error ? rmError.message : String(rmError)
            }`,
          );
        });
      for (const tmp of tempFiles) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await fs.unlink(tmp);
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
            if (attempt === 2) break;
            await new Promise((resolve) => setTimeout(resolve, 60));
          }
        }
      }
    }
  };

  return {
    mode,
    available: rustAvailable,
    ...(rustVersion === undefined ? {} : { version: rustVersion }),
    getRenderStats() {
      const alive = browser !== null && !browser.isClosed;
      return {
        activeTasks,
        completedSinceBrowserRestart,
        browserAlive: alive,
        ...(alive && browser !== null && browser.pid !== undefined
          ? { browserPid: browser.pid }
          : {}),
      };
    },
    async execute(request, execCtx) {
      activeTasks += 1;
      try {
        return await runExportJob(request, execCtx);
      } finally {
        activeTasks -= 1;
        completedSinceBrowserRestart += 1;
        await maybeRecycleBrowser().catch((error: unknown) => {
          logger.warn(
            `[export] singleton browser recycle failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      restartPending = false;
      const browsers = new Set<DirectChromiumBrowser>();
      const servers = new Set<StaticServer>();
      if (browser !== null) browsers.add(browser);
      if (staticServer !== null) servers.add(staticServer);
      const pendingBrowser = browserPromise;
      const pendingServer = staticServerPromise;
      browser = null;
      staticServer = null;
      browserPromise = null;
      staticServerPromise = null;
      if (pendingBrowser !== null) {
        const b = await pendingBrowser.catch(() => null);
        if (b !== null) browsers.add(b);
      }
      if (pendingServer !== null) {
        const s = await pendingServer.catch(() => null);
        if (s !== null) servers.add(s);
      }
      await withBrowserLock(async () => {
        for (const b of browsers) {
          await b.close().catch(() => undefined);
        }
      });
      for (const s of servers) {
        await s.close().catch(() => undefined);
      }
    },
  };
}
