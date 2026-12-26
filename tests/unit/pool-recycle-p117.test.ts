/**
 * Wave 3 `P1-17` tests: concurrency `.max()` bounds, `RenderPool` worker recycle
 * semantics for `0`, busy-job timeout in `sweep`, `main.ts` pool render config,
 * and adapter singleton browser real recycle (`activeTasks === 0` gate) plus
 * memory-guardrail-gated, bounded parallel segments.
 */
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';

import yaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  ExportConfigSchema,
  RenderConfigSchema,
  TtsConfigSchema,
} from '../../src/common/configSchema.js';
import { parseStoryScript, type StoryScript } from '../../src/common/storySchema.js';
import type { MemoryGuardrailSnapshot } from '../../src/host/pool/renderPool.js';
import { RenderJobCancelledError, RenderPool } from '../../src/host/pool/renderPool.js';
import { resolvePoolRenderConfig } from '../../src/host/main.js';
import {
  createExportBridgeAdapter,
  resolveSegmentJobBudget,
  runBoundedAllSettled,
  type PageCdpClient,
} from '../../src/host/export/adapter.js';
import type { RustExporter } from '../../src/host/export/rustExporter.js';
import type { DirectChromiumBrowser } from '../../src/host/pool/chromiumLauncher.js';
import type { AssetCache } from '../../src/host/assets/index.js';
import type { TtsClient } from '../../src/host/tts/index.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const tempDirs: string[] = [];
const pools: RenderPool[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `bandori-p117-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const pool of pools.splice(0)) {
    await pool.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch(() => undefined);
  }
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function memorySnapshot(availableMb: number): MemoryGuardrailSnapshot {
  return {
    availableMb,
    meminfoAvailableMb: null,
    cgroupAvailableMb: null,
    osFreeMb: availableMb,
    source: 'os',
  };
}

describe('P1-17 configSchema concurrency caps and recycle min(0)', () => {
  it('enforces max(8)/max(8)/max(16), keeps defaults and allows browserRecycleExports: 0', () => {
    expect(RenderConfigSchema.parse({ concurrency: 8 }).concurrency).toBe(8);
    expect(RenderConfigSchema.safeParse({ concurrency: 9 }).success).toBe(false);
    expect(RenderConfigSchema.parse({}).concurrency).toBe(1);

    expect(RenderConfigSchema.parse({}).workerRecycleExports).toBe(5);
    expect(RenderConfigSchema.parse({}).browserRecycleExports).toBe(30);
    expect(RenderConfigSchema.parse({ browserRecycleExports: 0 }).browserRecycleExports).toBe(0);

    expect(ExportConfigSchema.parse({ exportJobs: 8 }).exportJobs).toBe(8);
    expect(ExportConfigSchema.safeParse({ exportJobs: 9 }).success).toBe(false);
    expect(ExportConfigSchema.parse({}).exportJobs).toBe(1);

    expect(TtsConfigSchema.parse({ concurrency: 16 }).concurrency).toBe(16);
    expect(TtsConfigSchema.safeParse({ concurrency: 17 }).success).toBe(false);
    expect(TtsConfigSchema.parse({}).concurrency).toBe(4);

    const exampleRaw = yaml.load(
      readFileSync(path.join(REPO_ROOT, 'config.example.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    const parsed = BandoriConfigSchema.safeParse(exampleRaw);
    expect(parsed.success).toBe(true);
  });
});

describe('P1-17 RenderPool workerRecycleExports=0 and sweep busy timeout', () => {
  it('workerRecycleExports: 0 never recycles workers by count across N jobs, while >0 still recycles', async () => {
    const factory0 = vi.fn(() => ({ dispose: vi.fn() }));
    const pool0 = new RenderPool({
      render: {
        ...DEFAULT_CONFIG.render,
        concurrency: 1,
        workerRecycleExports: 0,
        browserRecycleExports: 0,
      },
      createWorker: factory0,
    });
    pools.push(pool0);
    await pool0.start();
    for (let i = 0; i < 8; i += 1) {
      await expect(pool0.submit({ id: `j0-${i}`, execute: async () => i })).resolves.toBe(i);
    }
    expect(factory0).toHaveBeenCalledTimes(1);
    expect(pool0.stats.exportsCompleted).toBe(8);
    expect(pool0.stats.workerCount).toBe(1);

    const factory2 = vi.fn(() => ({ dispose: vi.fn() }));
    const pool2 = new RenderPool({
      render: {
        ...DEFAULT_CONFIG.render,
        concurrency: 1,
        workerRecycleExports: 2,
        browserRecycleExports: 0,
      },
      createWorker: factory2,
    });
    pools.push(pool2);
    await pool2.start();
    for (let i = 0; i < 3; i += 1) {
      await pool2.submit({ id: `j2-${i}`, execute: async () => i });
    }
    await waitFor(() => pool2.stats.exportsCompleted === 3);
    expect(factory2.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('sweep cancels only busy jobs older than jobTimeoutMs and leaves younger jobs running', async () => {
    let nowMs = 10_000;
    const pool = new RenderPool({
      render: { ...DEFAULT_CONFIG.render, concurrency: 2, workerRecycleExports: 0 },
      createWorker: () => ({ dispose: () => undefined }),
      now: () => nowMs,
      jobTimeoutMs: 1_000,
    });
    pools.push(pool);
    await pool.start();

    let slowAborted = false;
    const slowPromise = pool.submit({
      id: 'slow-job',
      execute: ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            slowAborted = true;
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
          });
        }),
    });

    nowMs = 10_800; // 800 ms after slow-job started
    let fastAborted = false;
    const fastPromise = pool.submit({
      id: 'fast-job',
      execute: async ({ signal }) => {
        signal.addEventListener('abort', () => {
          fastAborted = true;
        });
        await new Promise((r) => setTimeout(r, 30));
        return 'fast-ok';
      },
    });

    await waitFor(() => pool.stats.activeJobs === 2);
    nowMs = 11_100; // slow age = 1100 ms (>= 1000); fast age = 300 ms (< 1000)
    pool.sweep(nowMs);

    await expect(slowPromise).rejects.toBeInstanceOf(RenderJobCancelledError);
    expect(slowAborted).toBe(true);
    await expect(fastPromise).resolves.toBe('fast-ok');
    expect(fastAborted).toBe(false);

    const poolOff = new RenderPool({
      render: { ...DEFAULT_CONFIG.render, concurrency: 1, workerRecycleExports: 0 },
      createWorker: () => ({ dispose: () => undefined }),
      now: () => nowMs,
      jobTimeoutMs: 0,
    });
    pools.push(poolOff);
    await poolOff.start();
    let offAborted = false;
    const p = poolOff.submit({
      id: 'no-timeout-job',
      execute: async ({ signal }) => {
        signal.addEventListener('abort', () => {
          offAborted = true;
        });
        await new Promise((r) => setTimeout(r, 20));
        return 1;
      },
    });
    nowMs += 10 * 60 * 60 * 1_000;
    poolOff.sweep(nowMs);
    await expect(p).resolves.toBe(1);
    expect(offAborted).toBe(false);
  });

  it('resolvePoolRenderConfig disables fake worker recycle only for singleton adapter without mutating input', () => {
    const base = { ...DEFAULT_CONFIG.render, workerRecycleExports: 5 };
    const singletonRender = resolvePoolRenderConfig(base, false);
    expect(singletonRender.workerRecycleExports).toBe(0);
    expect(base.workerRecycleExports).toBe(5);

    const workerRender = resolvePoolRenderConfig(base, true);
    expect(workerRender).toBe(base);
    expect(workerRender.workerRecycleExports).toBe(5);
  });
});

describe('P1-17 segment budget and runBoundedAllSettled', () => {
  it('resolveSegmentJobBudget clamps to [1, 4] by default', () => {
    expect(resolveSegmentJobBudget(8)).toBe(4);
    expect(resolveSegmentJobBudget(2)).toBe(2);
    expect(resolveSegmentJobBudget(1)).toBe(1);
    expect(resolveSegmentJobBudget(0)).toBe(1);
    expect(resolveSegmentJobBudget(Number.NaN)).toBe(1);
  });

  it('runBoundedAllSettled caps concurrency and preserves input order and rejections', async () => {
    let active = 0;
    let peak = 0;
    const input = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const res = await runBoundedAllSettled(input, 3, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10 + (n % 3) * 5));
      active -= 1;
      if (n === 7) throw new Error('seven-bad');
      return n * 10;
    });
    expect(peak).toBe(3);
    expect(res).toHaveLength(10);
    for (let i = 0; i < 10; i += 1) {
      const item = res[i]!;
      if (i === 7) expect(item.status).toBe('rejected');
      else expect(item).toEqual({ status: 'fulfilled', value: i * 10 });
    }
  });
});

// ---------------------------------------------------------------------------
// Adapter harness (sequential DI or parallel segment DI)
// ---------------------------------------------------------------------------

function buildStory(beatCount: number): StoryScript {
  const beats: Record<string, unknown>[] = [];
  for (let i = 0; i < beatCount; i += 1) {
    beats.push({
      kind: 'say',
      id: `s${i}`,
      speakerId: 36,
      displayName: 'Tomori',
      body: `第${i + 1}句台词内容。`,
      lipSyncMode: 1,
      motions: [],
    });
  }
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'p117-story',
    title: 'P117',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats,
  });
}

class FakeFf extends EventEmitter {
  exited = false;
  readonly stderr = new EventEmitter();
  readonly stdin: EventEmitter & {
    destroyed: boolean;
    write: () => boolean;
    end: () => void;
  };

  constructor(
    private readonly outFile: string,
    private readonly exitDelayMs: number,
    private readonly onExit?: () => void,
  ) {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (): boolean => true,
      end: (): void => {
        setTimeout(() => {
          void fs.writeFile(this.outFile, Buffer.from('fake-mp4')).then(() => {
            this.emitExit(0);
          });
        }, this.exitDelayMs);
      },
    });
  }

  private emitExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.onExit?.();
    this.emit('exit', code);
    this.emit('close', code);
  }

  kill(): boolean {
    this.emitExit(null);
    return true;
  }
}

async function makeP117Adapter(opts: {
  browserRecycleExports: number;
  exportJobs?: number;
  minFreeMemoryMb?: number;
  memoryAvailableMb?: number;
  planSegmentsImpl?: (range: unknown, jobs: number) => Promise<unknown>;
  onSegFfmpegSpawn?: () => void;
  onSegFfmpegExit?: () => void;
  holdMainScreenshot?: (jobTag: string) => Promise<void>;
  onConcatMix?: (spec: { segments: Array<{ path: string; frames: number }> }) => void;
}) {
  const root = await makeTempDir('adapter');
  const outputDir = path.join(root, 'out');
  const cacheRoot = path.join(root, 'cache');
  const rendererDir = path.join(root, 'renderer');
  await fs.mkdir(rendererDir, { recursive: true });
  await fs.writeFile(path.join(rendererDir, 'index.html'), '<html></html>', 'utf8');

  const parallelMode = opts.planSegmentsImpl !== undefined;
  const config = BandoriConfigSchema.parse({
    video: { fps: 30, width: 320, height: 180, encoder: 'cpu', lowPower: false },
    export: {
      exportJobs: opts.exportJobs ?? 1,
      useRustExporter: parallelMode,
      useRustNapi: true,
      outputDir,
    },
    render: {
      browserRecycleExports: opts.browserRecycleExports,
      minFreeMemoryMb: opts.minFreeMemoryMb ?? 0,
      concurrency: 1, // default 1 on purpose: single-job segments use min(exportJobs, 4)
    },
    tts: { provider: 'none' },
  });

  const browsers: Array<{ isClosed: boolean; close: ReturnType<typeof vi.fn>; port: number }> = [];
  const launchBrowser = vi.fn(async (): Promise<DirectChromiumBrowser> => {
    const idx = browsers.length;
    const b = {
      port: 9700 + idx,
      isClosed: false,
      devTools: { closeTarget: async () => undefined },
      close: vi.fn(async () => {
        b.isClosed = true;
      }),
    };
    browsers.push(b);
    return b as unknown as DirectChromiumBrowser;
  });

  let targetSeq = 0;
  const targetInfo = new Map<string, { role: 'main' | 'prescan' | 'seg'; mainIndex: number }>();
  let mainTargetOrdinal = 0;

  const makeCdp = (wsUrl: string): PageCdpClient => {
    const info = targetInfo.get(wsUrl) ?? { role: 'main' as const, mainIndex: 0 };
    let shotCount = 0;
    let prescanDiagCalls = 0;
    let jobTag = '';
    const fake = {
      pageErrors: [] as string[],
      open: async () => undefined,
      close: () => undefined,
      eval: async (expr: string) => {
        if (expr.includes('Boolean(window.__BANDORI_THEATER__)')) return true;
        if (expr.includes('.init(')) {
          const m = /\.init\((\{.*\})\)/.exec(expr);
          if (m?.[1] !== undefined) {
            const payload = JSON.parse(m[1]) as { fps?: number };
            jobTag = `fps:${String(payload.fps ?? 0)}`;
          }
          return { webglRenderer: 'fake-gl', cubism2Loaded: false, cubism4Loaded: false };
        }
        if (expr.includes('.loadStory(')) return { estimatedFrames: 3_600 };
        if (expr.includes('stepFrames(')) return {};
        if (expr.includes('getDiagnostics()')) {
          if (info.role === 'prescan') {
            prescanDiagCalls += 1;
            return { timings: { beatIndex: prescanDiagCalls >= 1_800 ? 99 : 0 } };
          }
          return { timings: { beatIndex: shotCount >= 2 ? 99 : 0 } };
        }
        return {};
      },
      send: async (
        method: string,
        _params?: Record<string, unknown>,
        sendOpts?: { signal?: AbortSignal },
      ) => {
        if (sendOpts?.signal?.aborted) throw sendOpts.signal.reason ?? new Error('aborted');
        if (method !== 'Page.captureScreenshot') return {};
        if (info.role === 'main' && opts.holdMainScreenshot !== undefined) {
          await opts.holdMainScreenshot(jobTag);
        }
        shotCount += 1;
        return { data: 'AAAA' };
      },
    };
    return fake as unknown as PageCdpClient;
  };

  const fakeRust = parallelMode
    ? ({
        mode: 'napi',
        available: true,
        version: async () => '0.1.0-test',
        planSegments: opts.planSegmentsImpl!,
        concatMix: async (spec: {
          segments: Array<{ path: string; frames: number }>;
          outPath: string;
        }) => {
          opts.onConcatMix?.(spec);
          await fs.writeFile(spec.outPath, Buffer.from('concat-video-mp4'));
          return {
            outPath: spec.outPath,
            listPath: '',
            segments: spec.segments.length,
            frames: spec.segments.reduce((s, x) => s + x.frames, 0),
            durationSec: 1,
            codec: 'h264' as const,
            bsfUsed: true,
            bytes: 100,
          };
        },
      } as unknown as RustExporter)
    : null;

  const allFf: FakeFf[] = [];
  const spawnFake = ((_bin: string, args: readonly string[]) => {
    const out = String(args[args.length - 1] ?? path.join(root, 'out.mp4'));
    const isSeg = /seg-\d+\.mp4$/.test(out);
    if (isSeg) opts.onSegFfmpegSpawn?.();
    const proc = new FakeFf(out, isSeg ? 25 : 0, isSeg ? opts.onSegFfmpegExit : undefined);
    allFf.push(proc);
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
    {
      launchBrowser: launchBrowser as never,
      createCdpClient: makeCdp,
      devToolsFetch: (async () => {
        targetSeq += 1;
        const id = `t${targetSeq}`;
        const wsUrl = `ws://fake/${id}`;
        if (!parallelMode) {
          targetInfo.set(wsUrl, { role: 'main', mainIndex: mainTargetOrdinal });
          mainTargetOrdinal += 1;
        } else {
          const role = targetSeq === 1 ? 'main' : targetSeq === 2 ? 'prescan' : 'seg';
          targetInfo.set(wsUrl, { role, mainIndex: 0 });
        }
        return new Response(JSON.stringify({ id, webSocketDebuggerUrl: wsUrl }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
      spawnProcess: spawnFake,
      rustExporter: fakeRust,
      memoryProbe: () => memorySnapshot(opts.memoryAvailableMb ?? 4_096),
    },
  );

  return { adapter, launchBrowser, browsers, outputDir, allFf };
}

describe('P1-17 adapter singleton browser real recycle and activeTasks==0 gate', () => {
  const story = buildStory(2);

  it('recycles real browser exactly at browserRecycleExports=3 and lazily creates a fresh one on next job', async () => {
    const { adapter, launchBrowser, browsers } = await makeP117Adapter({
      browserRecycleExports: 3,
    });
    try {
      for (let job = 0; job < 2; job += 1) {
        await adapter.execute(
          { story },
          { jobId: `r-${job}`, signal: new AbortController().signal, report: () => undefined },
        );
      }
      expect(browsers[0]!.close).not.toHaveBeenCalled();
      expect(adapter.getRenderStats?.()).toMatchObject({
        activeTasks: 0,
        completedSinceBrowserRestart: 2,
        browserAlive: true,
      });

      await adapter.execute(
        { story },
        { jobId: 'r-2', signal: new AbortController().signal, report: () => undefined },
      );
      expect(browsers[0]!.close).toHaveBeenCalledTimes(1);
      expect(browsers).toHaveLength(1);
      expect(adapter.getRenderStats?.()).toMatchObject({
        activeTasks: 0,
        completedSinceBrowserRestart: 0,
        browserAlive: false,
      });

      await adapter.execute(
        { story },
        { jobId: 'r-3', signal: new AbortController().signal, report: () => undefined },
      );
      expect(launchBrowser).toHaveBeenCalledTimes(2);
      expect(browsers).toHaveLength(2);
      expect(adapter.getRenderStats?.()).toMatchObject({
        activeTasks: 0,
        completedSinceBrowserRestart: 1,
        browserAlive: true,
      });
    } finally {
      await adapter.dispose?.();
    }
  });

  it('browserRecycleExports: 0 disables singleton browser recycle', async () => {
    const { adapter, launchBrowser, browsers } = await makeP117Adapter({
      browserRecycleExports: 0,
    });
    try {
      for (let i = 0; i < 5; i += 1) {
        await adapter.execute(
          { story },
          { jobId: `off-${i}`, signal: new AbortController().signal, report: () => undefined },
        );
      }
      expect(launchBrowser).toHaveBeenCalledTimes(1);
      expect(browsers[0]!.close).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose?.();
    }
  });

  it('never closes shared browser while another task is active (activeTasks>0); closes once last task finishes', async () => {
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let jobBEnteredShot!: () => void;
    const jobBEntered = new Promise<void>((resolve) => {
      jobBEnteredShot = resolve;
    });

    const { adapter, browsers } = await makeP117Adapter({
      browserRecycleExports: 1,
      // Tag jobs by their own init fps so jobB is always the parked screenshotter
      // regardless of which concurrent execute() creates its browser target first.
      holdMainScreenshot: async (jobTag) => {
        if (jobTag === 'fps:24') {
          jobBEnteredShot();
          await gateB;
        }
      },
    });

    try {
      const jobA = adapter.execute(
        { story, video: { fps: 30 } },
        { jobId: 'conc-A', signal: new AbortController().signal, report: () => undefined },
      );
      const jobB = adapter.execute(
        { story, video: { fps: 24 } },
        { jobId: 'conc-B', signal: new AbortController().signal, report: () => undefined },
      );

      await jobBEntered;
      await jobA; // job A finishes while job B is still parked in screenshot

      expect(browsers).toHaveLength(1);
      expect(browsers[0]!.close).not.toHaveBeenCalled(); // NOT closed while activeTasks > 0!
      expect(adapter.getRenderStats?.()).toMatchObject({
        activeTasks: 1,
        browserAlive: true,
      });

      releaseB();
      await jobB;

      expect(browsers[0]!.close).toHaveBeenCalledTimes(1); // closed after last task ended
      expect(adapter.getRenderStats?.()).toMatchObject({
        activeTasks: 0,
        browserAlive: false,
      });
    } finally {
      releaseB();
      await adapter.dispose?.();
    }
  });
});

describe('P1-17 real memory guardrail and segment fan-out cap in adapter', () => {
  const story = buildStory(6);
  const sixTinySegments = Array.from({ length: 6 }, (_, i) => ({
    index: i,
    startFrame: i * 2,
    endFrame: i * 2 + 2,
    frameCount: 2,
  }));

  it('blocks parallel segments when real memory snapshot is below minFreeMemoryMb and allows when sufficient', async () => {
    const planLow = vi.fn(async () => ({
      jobs: 4,
      totalFrames: 1_800,
      segments: sixTinySegments,
    }));
    const lowMem = await makeP117Adapter({
      browserRecycleExports: 0,
      exportJobs: 8,
      minFreeMemoryMb: 512,
      memoryAvailableMb: 128, // below minFreeMemoryMb=512 -> guardrail false
      planSegmentsImpl: planLow,
    });
    try {
      const res = await lowMem.adapter.execute(
        { story },
        { jobId: 'mem-low', signal: new AbortController().signal, report: () => undefined },
      );
      expect(existsSync(path.join(lowMem.outputDir, res.outputFile))).toBe(true);
      expect(planLow).not.toHaveBeenCalled(); // sequential fallback, parallel gate blocked
    } finally {
      await lowMem.adapter.dispose?.();
    }

    const planHigh = vi.fn(async (_range: unknown, _jobs: number) => ({
      jobs: 4,
      totalFrames: 1_800,
      segments: sixTinySegments,
    }));
    let segInFlight = 0;
    let segPeak = 0;
    let exitedSegCount = 0;
    let concatSegmentsPaths: string[] = [];
    let allSegExitedAtConcat = false;
    const highMem = await makeP117Adapter({
      browserRecycleExports: 0,
      exportJobs: 8, // schema allows up to 8, per-job segment budget must clamp to 4
      minFreeMemoryMb: 512,
      memoryAvailableMb: 4_096, // sufficient memory -> guardrail true
      planSegmentsImpl: planHigh,
      onSegFfmpegSpawn: () => {
        segInFlight += 1;
        segPeak = Math.max(segPeak, segInFlight);
      },
      onSegFfmpegExit: () => {
        segInFlight -= 1;
        exitedSegCount += 1;
      },
      onConcatMix: (spec) => {
        concatSegmentsPaths = spec.segments.map((s) => s.path);
        // Concat must only run after every segment ffmpeg has exited.
        allSegExitedAtConcat = exitedSegCount === 6;
      },
    });
    try {
      const res = await highMem.adapter.execute(
        { story },
        { jobId: 'mem-high', signal: new AbortController().signal, report: () => undefined },
      );
      expect(existsSync(path.join(highMem.outputDir, res.outputFile))).toBe(true);
      expect(planHigh).toHaveBeenCalledTimes(1);
      // min(exportJobs=8, 4) = 4 passed to planSegments.
      expect(planHigh.mock.calls[0]![1]).toBe(4);
      expect(segPeak).toBeLessThanOrEqual(4);
      expect(segPeak).toBeGreaterThanOrEqual(2); // parallel fan-out actually ran concurrently
      expect(exitedSegCount).toBe(6);
      expect(allSegExitedAtConcat).toBe(true);
      // Segment outputs fed to concatMix stay in original segment index order.
      expect(concatSegmentsPaths).toEqual(
        Array.from({ length: 6 }, (_, i) => expect.stringContaining(`seg-${i}.mp4`)),
      );
      const diag = JSON.parse(
        readFileSync(path.join(highMem.outputDir, 'mem-high.diagnostics.json'), 'utf8'),
      ) as { phaseTimings: Record<string, number> };
      expect(diag.phaseTimings['parallelSegments']).toBe(6);
    } finally {
      await highMem.adapter.dispose?.();
    }
  });
});
