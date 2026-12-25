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
import { createReadStream, promises as fs } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';

import { WebSocket } from 'ws';

import type { ExportRequest } from '../../common/apiSchema.js';
import type { BandoriConfig, VideoConfig } from '../../common/configSchema.js';
import type {
  ResolvedAssetMap,
  ResolvedAudioAsset,
  ResolvedBackgroundAsset,
  ResolvedCharacterAsset,
} from '../../common/bridgeProtocol.js';
import type { VideoCodec } from '../../common/rustTypes.js';
import { isSilenceBgm, type StoryScript } from '../../common/storySchema.js';
import { isPathInside, toPosixPath } from '../../common/pathUtils.js';
import type { ExportAdapterContext, ExportBridgeAdapter } from '../main.js';
import { AssetCache, BestdoriClient, loadCatalog } from '../assets/index.js';
import { DirectChromiumBrowser } from '../pool/chromiumLauncher.js';
import { TtsClient, type OneshotBangRegistry, type TtsVoiceProfile } from '../tts/index.js';
import {
  backendPixelFormat,
  encoderArgs,
  resolveFfmpeg,
  vuiBsfForCodec,
  type EncoderFamily,
} from './ffmpeg.js';
import { createRustExporter, type RustExporterMode } from './rustExporter.js';

// Must match `SAY_BASE_SEC` / `SAY_PER_CHAR_SEC` in `src/renderer/player.ts`.
const SAY_BASE_SEC = 0.9;
const SAY_PER_CHAR_SEC = 0.108;
const MAX_VIDEO_SECONDS = 900; // 15 min safety cap per single export job.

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

export function parseWavEnvelopeFromBuffer(buf: Uint8Array, fps = 30): WavEnvelope {
  const nodeBuf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (nodeBuf.byteLength < 44) return { fps, durationSec: 0, rms: [] };
  let off = 12;
  let sampleRate = 48_000;
  let channels = 1;
  let bits = 16;
  let dataStart = 44;
  let dataSize = Math.max(0, nodeBuf.byteLength - 44);
  while (off + 8 <= nodeBuf.byteLength) {
    const id = nodeBuf.toString('ascii', off, off + 4);
    const sz = nodeBuf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 24 <= nodeBuf.byteLength) {
      channels = Math.max(1, nodeBuf.readUInt16LE(off + 10));
      sampleRate = Math.max(1, nodeBuf.readUInt32LE(off + 12));
      bits = Math.max(8, nodeBuf.readUInt16LE(off + 22));
    } else if (id === 'data') {
      dataStart = off + 8;
      dataSize = Math.min(sz, nodeBuf.byteLength - dataStart);
      break;
    }
    off += 8 + sz + (sz % 2);
  }
  const bytesPerSample = Math.max(1, Math.floor(bits / 8));
  const frameStride = bytesPerSample * channels;
  const totalSamples = Math.floor(dataSize / frameStride);
  const durationSec = totalSamples / sampleRate;
  const win = Math.max(1, Math.round(sampleRate / Math.max(1, fps)));
  const rawRms: number[] = [];
  let peak = 0.001;
  for (let s = 0; s < totalSamples; s += win) {
    const end = Math.min(totalSamples, s + win);
    let sumSq = 0;
    for (let i = s; i < end; i += 1) {
      const sampleOffset = dataStart + i * frameStride;
      let sample = 0;
      if (bytesPerSample === 2 && sampleOffset + 2 <= nodeBuf.byteLength) {
        sample = nodeBuf.readInt16LE(sampleOffset) / 32768;
      } else if (bytesPerSample === 4 && sampleOffset + 4 <= nodeBuf.byteLength) {
        sample = nodeBuf.readFloatLE(sampleOffset);
      }
      sumSq += sample * sample;
    }
    const v = Math.sqrt(sumSq / Math.max(1, end - s));
    rawRms.push(v);
    if (v > peak) peak = v;
  }
  const rms = rawRms.map((v) => {
    const n = v / Math.max(peak * 0.85, 0.04);
    return n < 0.09 ? 0 : Math.min(0.92, n ** 0.85);
  });
  return { fps, durationSec, rms };
}

// ---------------------------------------------------------------------------
// Minimal ephemeral loopback asset server
// ---------------------------------------------------------------------------

interface StaticServer {
  readonly baseUrl: string;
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
    const server: Server = createServer((req, res) => {
      let urlPath = '/';
      try {
        urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
      } catch {
        res.writeHead(400);
        res.end('bad path');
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
        close: () =>
          new Promise<void>((res) => {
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

class PageCdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, PendingCdp>();
  readonly pageErrors: string[] = [];
  private nextId = 0;

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl);
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry !== undefined) {
          this.pending.delete(msg.id);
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
    this.ws.on('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        this.ws.off('error', onError);
        resolve();
      };
      const onError = (err: Error): void => {
        this.ws.off('open', onOpen);
        reject(err);
      };
      this.ws.once('open', onOpen);
      this.ws.once('error', onError);
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const ex = res['exceptionDetails'] as
      { text?: string; exception?: { description?: string } } | undefined;
    if (ex !== undefined) {
      throw new Error(ex.exception?.description ?? ex.text ?? 'Runtime.evaluate exception');
    }
    const val = res['result'] as { value?: T } | undefined;
    return val?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

// ---------------------------------------------------------------------------
// FFmpeg helpers (JPEG image2pipe -> BT.709 limited-range MP4, then audio mux)
// ---------------------------------------------------------------------------

function resolveEncoderFamily(video: VideoConfig): EncoderFamily {
  if (video.encoder === 'nvidia') return 'nvenc';
  if (video.encoder === 'intel') return 'qsv';
  if (video.encoder === 'amd') return 'amf';
  if (video.encoder === 'videotoolbox') return 'videotoolbox';
  return 'software';
}

function buildJpegToBt709Filter(video: VideoConfig, family: EncoderFamily): string {
  const pixFmt = backendPixelFormat(family);
  // Convert JPEG full-range (pc / yuvj420p) explicitly to BT.709 limited-range (tv),
  // tagging `setparams` cleanly before and after `scale=` (FFmpeg 7.0.2 guard).
  return [
    'setparams=range=pc:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    `fps=${video.fps}`,
    `scale=${video.width}:${video.height}:flags=bicubic:in_color_matrix=bt709:out_color_matrix=bt709:in_range=pc:out_range=tv`,
    'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    `format=${pixFmt}`,
    'setsar=1',
  ].join(',');
}

function runProcess(bin: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2_000);
    });
    const onAbort = (): void => {
      child.kill('SIGKILL');
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('exit', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.trim()}`));
    });
  });
}

function writeStdin(proc: ChildProcess, chunk: Buffer): Promise<void> {
  const stdin = proc.stdin;
  if (stdin === null || stdin.destroyed) {
    return Promise.reject(new Error('ffmpeg stdin closed unexpectedly'));
  }
  if (stdin.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      stdin.off('error', onErr);
      resolve();
    };
    const onErr = (err: Error): void => {
      stdin.off('drain', onDrain);
      reject(err);
    };
    stdin.once('drain', onDrain);
    stdin.once('error', onErr);
  });
}

function baseSayDurationSec(body: string): number {
  return SAY_BASE_SEC + body.length * SAY_PER_CHAR_SEC;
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
// Factory exported for `src/host/main.ts`
// ---------------------------------------------------------------------------

export async function createExportBridgeAdapter(
  context: ExtendedExportAdapterContext,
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

  const rustExporter = config.export.useRustExporter
    ? createRustExporter({
        useRustNapi: config.export.useRustNapi,
        ...(config.export.rustNapiPath.trim() === ''
          ? {}
          : { napiPath: config.export.rustNapiPath }),
        ...(config.export.rustCliPath.trim() === '' ? {} : { cliPath: config.export.rustCliPath }),
      })
    : null;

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
  let browser: DirectChromiumBrowser | null = null;
  let disposed = false;

  const ensureStaticServer = async (): Promise<StaticServer> => {
    if (staticServer === null) {
      staticServer = await startLoopbackAssetServer(rendererDir, cacheRoot);
    }
    return staticServer;
  };

  const ensureBrowser = async (video: VideoConfig): Promise<DirectChromiumBrowser> => {
    if (browser !== null && !browser.isClosed) return browser;
    const extraArgs: string[] = ['--enable-webgl'];
    if (video.encoder === 'cpu' || process.env['BANDORI_SWIFTSHADER'] === '1') {
      extraArgs.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
    }
    browser = await DirectChromiumBrowser.launch({
      chromePath: config.render.chromePath.trim() === '' ? undefined : config.render.chromePath,
      devShmMinMb: config.render.devShmMinMb,
      windowSize: { width: video.width, height: video.height },
      extraArgs,
    });
    return browser;
  };

  const sdkUrl = resolveDefaultSdkUrl(config, cwd, cacheRoot);
  const fontUrl = resolveDefaultFontUrl(config, cwd, cacheRoot);

  return {
    mode,
    available: rustAvailable,
    ...(rustVersion === undefined ? {} : { version: rustVersion }),
    async execute(request, execCtx) {
      const { jobId, signal, report } = execCtx;
      const startedMs = Date.now();
      const warnings: string[] = [];
      const phaseTimings: Record<string, number> = {};
      const video = mergeVideoConfig(config.video, request.video);
      const ffmpegInfo = resolveFfmpeg({
        env:
          video.ffmpegPath.trim() === ''
            ? process.env
            : { ...process.env, BANDORI_FFMPEG_PATH: video.ffmpegPath.trim() },
      });
      if (ffmpegInfo === null) {
        throw new Error(
          'FFmpeg binary not found: set BANDORI_FFMPEG_PATH or install ffmpeg on PATH',
        );
      }

      const warn = (message: string, code?: string): void => {
        warnings.push(message);
        report({ type: 'warning', message, ...(code === undefined ? {} : { code }) });
      };

      const stem = safeFileStem(jobId);
      await fs.mkdir(outputDir, { recursive: true });
      const finalMp4Name = `${stem}.mp4`;
      const finalMp4Path = path.join(outputDir, finalMp4Name);
      const diagName = `${stem}.diagnostics.json`;
      const diagPath = path.join(outputDir, diagName);
      const tempVideoPath = path.join(outputDir, `.tmp-${stem}-video.mp4`);
      const tempMuxPath = path.join(outputDir, `.tmp-${stem}-mux.mp4`);
      const tempFiles: string[] = [tempVideoPath, tempMuxPath];

      const story: StoryScript = structuredClone(request.story);
      let cdp: PageCdpClient | null = null;
      let targetId: string | null = null;
      let ffProc: ChildProcess | null = null;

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
            const meta = catalog.bgm.find(
              (entry) => entry.id.toLowerCase() === bgmId.toLowerCase(),
            );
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
        const envelopes: Record<string, { fps: number; rms: number[] }> = {};
        const voiceWavs = new Map<string, { path: string; durationSec: number; volume: number }>();
        if (tts.enabled) {
          report({ type: 'phase', phase: 'tts', message: 'Synthesizing voice lines' });
          const sayBeats = story.beats.filter((beat) => beat.kind === 'say');
          let cursor = 0;
          const workerCount = Math.max(1, tts.effectiveConcurrency);
          const runWorker = async (): Promise<void> => {
            while (cursor < sayBeats.length) {
              throwIfAborted(signal);
              const idx = cursor++;
              const beat = sayBeats[idx];
              if (beat === undefined || beat.kind !== 'say') continue;
              if (beat.lipSyncMode !== 1 || beat.speakerId <= 0 || beat.speakerId >= 900_000) {
                continue;
              }
              const spokenText = (beat.voice?.textOverride ?? '').trim();
              if (spokenText.length === 0) continue;
              const profile: TtsVoiceProfile | undefined =
                oneshotRegistry?.resolveVoice(beat.speakerId) ?? tts.voiceFor(beat.speakerId);
              if (profile === undefined) continue;
              const res = await tts.synthesize({
                lineId: beat.id,
                characterId: beat.speakerId,
                text: spokenText,
                caption: beat.voice?.ttsCaption,
                speed: beat.voice?.ttsSpeed,
                specialScene: beat.voice?.ttsSpecialScene,
                voice: profile,
                lipSyncMode: beat.lipSyncMode,
                signal,
              });
              if (res.silent) {
                if (res.fallbackReason !== undefined && res.fallbackReason !== null) {
                  warn(`TTS silent for ${beat.id}: ${res.fallbackReason}`, 'tts_fallback');
                }
                continue;
              }
              const wavPath = path.join(outputDir, `.tmp-${stem}-tts-${beat.id}.wav`);
              await fs.writeFile(wavPath, res.audio);
              tempFiles.push(wavPath);
              const env = parseWavEnvelopeFromBuffer(res.audio, video.fps);
              if (env.durationSec > 0.05) {
                envelopes[beat.id] = { fps: env.fps, rms: env.rms };
                voiceWavs.set(beat.id, {
                  path: wavPath,
                  durationSec: env.durationSec,
                  volume: beat.voice?.volume ?? 1,
                });
                const neededPad = Math.max(
                  0.2,
                  Number((env.durationSec + 0.45 - baseSayDurationSec(beat.body)).toFixed(3)),
                );
                beat.waitAfterSec = Math.max(beat.waitAfterSec ?? 0, neededPad);
              }
            }
          };
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        }
        phaseTimings['ttsMs'] = Date.now() - tTts;

        // ---- Phase 3: render frames in Direct Chromium -> FFmpeg pipe -----
        const tRender = Date.now();
        report({ type: 'phase', phase: 'rendering', message: 'Rendering frames in Chromium' });
        throwIfAborted(signal);

        const srv = await ensureStaticServer();
        const chrome = await ensureBrowser(video);
        const pageUrl = `${srv.baseUrl}/?cubism2SdkUrl=${encodeURIComponent(sdkUrl)}`;
        const newTargetUrl = `http://127.0.0.1:${chrome.port}/json/new?about%3Ablank`;
        const targetResp = await fetch(newTargetUrl, { method: 'PUT', signal });
        if (!targetResp.ok) {
          throw new Error(`DevTools PUT /json/new failed with HTTP ${targetResp.status}`);
        }
        const target = (await targetResp.json()) as { id?: string; webSocketDebuggerUrl?: string };
        if (!target.id || !target.webSocketDebuggerUrl) {
          throw new Error('DevTools /json/new did not return webSocketDebuggerUrl');
        }
        targetId = target.id;

        cdp = new PageCdpClient(target.webSocketDebuggerUrl);
        await cdp.open();
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: video.width,
          height: video.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send('Page.navigate', { url: pageUrl });

        let bridgeReady = false;
        for (let attempt = 0; attempt < 80; attempt += 1) {
          throwIfAborted(signal);
          if (await cdp.eval<boolean>('Boolean(window.__BANDORI_THEATER__)')) {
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
        }>(
          `window.__BANDORI_THEATER__.init(${JSON.stringify({
            width: video.width,
            height: video.height,
            fps: video.fps,
            pboRingSize: config.render.pboRingSize,
            cubism2SdkUrl: sdkUrl,
            fontUrl,
            bridgeToken: context.bridgeToken,
            preferredPixelFormat: 'yuv420p',
          })})`,
        );

        if (Object.keys(envelopes).length > 0) {
          await cdp.eval(
            `window.__BANDORI_THEATER_AUDIO__?.setVoiceEnvelopes(${JSON.stringify(envelopes)})`,
          );
        }

        const resolvedAssets: ResolvedAssetMap = {
          characters,
          backgrounds,
          bgm: bgmAssets,
          se: seAssets,
          fonts: { uiFontUrl: fontUrl },
        };
        const loadRes = await cdp.eval<{ estimatedFrames: number }>(
          `window.__BANDORI_THEATER__.loadStory(${JSON.stringify(story)}, ${JSON.stringify(resolvedAssets)})`,
        );
        const storyStepsPerVideoFrame = Math.max(1, Math.round(60 / video.fps));
        const estimatedTotalFrames = Math.max(
          1,
          Math.ceil(loadRes.estimatedFrames / storyStepsPerVideoFrame),
        );

        const family = resolveEncoderFamily(video);
        const codec: VideoCodec = video.codec;
        const encArgs = encoderArgs({
          family,
          codec,
          crf: video.crf,
          vaapiDevice: video.vaapiDevice,
        });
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

        let ffStderr = '';
        ffProc = spawn(ffmpegInfo.path, ffArgs, {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
        ffProc.stderr?.on('data', (chunk: Buffer) => {
          ffStderr = (ffStderr + chunk.toString('utf8')).slice(-2_000);
        });
        const ffExit = new Promise<void>((resolve, reject) => {
          ffProc?.once('error', reject);
          ffProc?.once('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg video encode exited ${code}: ${ffStderr.trim()}`));
          });
        });

        const beatStartMs = new Map<string, number>();
        if (story.beats[0] !== undefined) beatStartMs.set(story.beats[0].id, 0);
        const maxVideoFrames = Math.min(
          video.fps * MAX_VIDEO_SECONDS,
          estimatedTotalFrames + video.fps * 4,
        );
        let frameCount = 0;

        for (let vf = 0; vf < maxVideoFrames; vf += 1) {
          throwIfAborted(signal);
          if (vf > 0) {
            await cdp.eval(`window.__BANDORI_THEATER__.stepFrames(${storyStepsPerVideoFrame})`);
          }
          const diag = await cdp.eval<{ timings?: { beatIndex?: number } }>(
            'window.__BANDORI_THEATER__.getDiagnostics()',
          );
          const bi = diag.timings?.beatIndex ?? 0;
          const curBeat = story.beats[bi];
          if (curBeat !== undefined && !beatStartMs.has(curBeat.id)) {
            beatStartMs.set(curBeat.id, Math.round((vf / video.fps) * 1000));
          }

          const shot = await cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 92,
          });
          const dataB64 = typeof shot['data'] === 'string' ? shot['data'] : '';
          await writeStdin(ffProc, Buffer.from(dataB64, 'base64'));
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

        ffProc.stdin?.end();
        await ffExit;
        ffProc = null;
        if (cdp.pageErrors.length > 0) {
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

        const ffInputs: string[] = ['-i', tempVideoPath];
        const filterParts: string[] = [];
        const mixLabels: string[] = [];
        let inputIdx = 1;
        let bgmTracks = 0;
        let seTracks = 0;
        let voiceTracks = 0;

        for (let i = 0; i < bgmEvents.length; i += 1) {
          const ev = bgmEvents[i];
          if (ev === undefined || ev.id === null || isSilenceBgm(ev.id)) continue;
          const filePath = bgmPaths.get(ev.id.toLowerCase());
          if (filePath === undefined) continue;
          const nextMs = bgmEvents[i + 1]?.ms ?? totalMs;
          const durSec = Math.max(0.2, (nextMs - ev.ms) / 1000);
          ffInputs.push('-stream_loop', '-1', '-i', filePath);
          const lbl = `bgm_${i}`;
          const vol = Math.max(0.05, Math.min(1, ev.volume)) * 0.25;
          filterParts.push(
            `[${inputIdx}:a]atrim=0:${durSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,volume=${vol.toFixed(3)},afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0, durSec - 0.8).toFixed(3)}:d=0.8,adelay=${ev.ms}|${ev.ms}[${lbl}]`,
          );
          mixLabels.push(`[${lbl}]`);
          inputIdx += 1;
          bgmTracks += 1;
        }

        for (const beat of story.beats) {
          const ms = beatStartMs.get(beat.id);
          if (ms === undefined) continue;
          if (beat.kind === 'sound' && beat.channel === 'se' && beat.seBundleName && beat.se) {
            const p = sePaths.get(`${beat.seBundleName}:${beat.se}`);
            if (p === undefined) continue;
            ffInputs.push('-i', p);
            const lbl = `se_${inputIdx}`;
            filterParts.push(
              `[${inputIdx}:a]aresample=48000,volume=${(0.55 * beat.volume).toFixed(3)},adelay=${ms}|${ms}[${lbl}]`,
            );
            mixLabels.push(`[${lbl}]`);
            inputIdx += 1;
            seTracks += 1;
          } else if (beat.kind === 'say' && beat.inlineSound !== undefined) {
            const p = sePaths.get(`${beat.inlineSound.seBundleName}:${beat.inlineSound.se}`);
            if (p === undefined) continue;
            ffInputs.push('-i', p);
            const lbl = `ise_${inputIdx}`;
            filterParts.push(
              `[${inputIdx}:a]aresample=48000,volume=${(0.55 * beat.inlineSound.volume).toFixed(3)},adelay=${ms}|${ms}[${lbl}]`,
            );
            mixLabels.push(`[${lbl}]`);
            inputIdx += 1;
            seTracks += 1;
          }
        }

        for (const [beatId, wav] of voiceWavs.entries()) {
          const ms = beatStartMs.get(beatId);
          if (ms === undefined) continue;
          ffInputs.push('-i', wav.path);
          const lbl = `v_${inputIdx}`;
          filterParts.push(
            `[${inputIdx}:a]aresample=48000,volume=${(1.05 * wav.volume).toFixed(3)},adelay=${ms}|${ms}[${lbl}]`,
          );
          mixLabels.push(`[${lbl}]`);
          inputIdx += 1;
          voiceTracks += 1;
        }

        if (mixLabels.length > 0) {
          filterParts.push(
            `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`,
          );
          const muxArgs = [
            '-y',
            ...ffInputs,
            '-filter_complex',
            filterParts.join(';'),
            '-map',
            '0:v',
            '-map',
            '[aout]',
            '-c:v',
            'copy',
            '-bsf:v',
            vuiBsfForCodec(codec),
            '-c:a',
            'aac',
            '-ar',
            '48000',
            '-ac',
            '2',
            '-b:a',
            '160k',
            '-t',
            totalSec.toFixed(3),
            '-movflags',
            '+faststart',
            tempMuxPath,
          ];
          await runProcess(ffmpegInfo.path, muxArgs, signal);
          await fs.rename(tempMuxPath, finalMp4Path);
        } else {
          await fs.rename(tempVideoPath, finalMp4Path);
        }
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
          ffmpegSource: ffmpegInfo.source,
          rustMode: mode,
          webglRenderer: initInfo.webglRenderer,
          cubism2Loaded: initInfo.cubism2Loaded,
          bgmTracks,
          seTracks,
          voiceTracks,
          durationSec: Number(totalSec.toFixed(3)),
          wallMs: Date.now() - startedMs,
          phaseTimings,
          warnings,
        };
        await fs.writeFile(diagPath, JSON.stringify(diagnostics, null, 2), 'utf8');

        return {
          outputFile: finalMp4Name,
          totalFrames: frameCount,
          diagnosticsUrl: `/api/v1/download/${diagName}`,
        };
      } finally {
        if (ffProc !== null) {
          try {
            ffProc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        cdp?.close();
        if (targetId !== null && browser !== null && !browser.isClosed) {
          await browser.devTools.closeTarget(targetId).catch(() => undefined);
        }
        for (const tmp of tempFiles) {
          await fs.unlink(tmp).catch(() => undefined);
        }
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (browser !== null) {
        await browser.close().catch(() => undefined);
        browser = null;
      }
      if (staticServer !== null) {
        await staticServer.close().catch(() => undefined);
        staticServer = null;
      }
    },
  };
}
