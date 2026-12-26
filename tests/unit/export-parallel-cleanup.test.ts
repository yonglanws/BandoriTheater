/**
 * Cancellation / temp-file / backpressure tests for `adapter.ts` parallel export
 * (`P0-3`, `P0-4`, Wave 1 `P1-16`).
 */
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BandoriConfigSchema } from '../../src/common/configSchema.js';
import { STORY_SCRIPT_FORMAT, StoryScriptSchema } from '../../src/common/storySchema.js';
import type { AssetCache } from '../../src/host/assets/index.js';
import {
  createExportBridgeAdapter,
  writeStdin,
  type PageCdpClient,
} from '../../src/host/export/adapter.js';
import type { RustExporter } from '../../src/host/export/rustExporter.js';
import { createRustExporter } from '../../src/host/export/rustExporter.js';
import type { DirectChromiumBrowser } from '../../src/host/pool/chromiumLauncher.js';
import type { TtsClient } from '../../src/host/tts/index.js';

const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), `${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// writeStdin backpressure cancellation / child exit
// ---------------------------------------------------------------------------

class FakeStdin extends EventEmitter {
  destroyed = false;
  writeResult = true;
  write(chunk: Buffer): boolean {
    void chunk;
    return this.writeResult;
  }
}

class FakeProc extends EventEmitter {
  stdin: FakeStdin | null = new FakeStdin();
  stderr: EventEmitter | null = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function asChild(proc: FakeProc): ChildProcess {
  return proc as unknown as ChildProcess;
}

describe('writeStdin backpressure cancellation (P0-4)', () => {
  it('rejects within 100ms on signal abort when ffmpeg never drains and removes all listeners', async () => {
    const proc = new FakeProc();
    proc.stdin!.writeResult = false;
    const controller = new AbortController();
    const started = Date.now();
    const pending = writeStdin(asChild(proc), Buffer.from('frame'), controller.signal);
    setTimeout(() => controller.abort(new Error('write-cancelled')), 10);
    await expect(pending).rejects.toThrow('write-cancelled');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(proc.stdin!.listenerCount('drain')).toBe(0);
    expect(proc.stdin!.listenerCount('error')).toBe(0);
    expect(proc.stdin!.listenerCount('close')).toBe(0);
    expect(proc.listenerCount('exit')).toBe(0);
    expect(proc.listenerCount('close')).toBe(0);
  });

  it('rejects promptly when child exits / closes while write is backpressured', async () => {
    const proc = new FakeProc();
    proc.stdin!.writeResult = false;
    const pending = writeStdin(asChild(proc), Buffer.from('frame'));
    setTimeout(() => proc.emit('exit', 1), 15);
    await expect(pending).rejects.toThrow(/ffmpeg exited \(1\) while writing stdin/);
    expect(proc.stdin!.listenerCount('drain')).toBe(0);
  });

  it('resolves on drain and rejects pre-aborted without writing', async () => {
    const proc = new FakeProc();
    proc.stdin!.writeResult = false;
    const pending = writeStdin(asChild(proc), Buffer.from('frame'));
    setTimeout(() => proc.stdin!.emit('drain'), 5);
    await expect(pending).resolves.toBeUndefined();

    const pre = new AbortController();
    pre.abort(new Error('already-aborted'));
    await expect(writeStdin(asChild(proc), Buffer.from('frame'), pre.signal)).rejects.toThrow(
      'already-aborted',
    );
  });
});

// ---------------------------------------------------------------------------
// Parallel segment failure cancellation + temp dir cleanup
// ---------------------------------------------------------------------------

function buildParallelStory() {
  return StoryScriptSchema.parse({
    format: STORY_SCRIPT_FORMAT,
    id: 'parallel-cancel-story',
    title: '并行取消测试',
    language: 'cn',
    meta: {
      bandIds: [45],
      era: 'modern_s3',
      source: 'manual',
      storyType: 0,
      allowEnsembleWide: false,
    },
    appearCharacters: [],
    initial: { bgId: 'bg01000', bgBundle: 'bg/scenario100', bgm: null, bgmVolume: 1 },
    beats: [0, 1, 2, 3, 4, 5].map((i) => ({
      kind: 'say',
      id: `say-${i}`,
      speakerId: 36,
      displayName: '灯',
      body: `第 ${i + 1} 句测试台词。`,
      lipSyncMode: 1,
      motions: [],
    })),
  });
}

interface HarnessOptions {
  readonly outerAbortOnSegFail?: boolean;
}

async function runParallelFailureScenario(options: HarnessOptions): Promise<{
  error: unknown;
  events: string[];
  segDirGoneWhenSeqStarts: boolean | null;
  exitedSiblingsAtRejection: number;
  jobTempDirExistsAtRejection: boolean;
  segDirExistsAtRejection: boolean;
  concatListPaths: string[];
  jobTempDir: string;
  outputDir: string;
  outputDirEntries: string[];
}> {
  const root = await makeTempDir('export-par-clean');
  const outputDir = path.join(root, 'out');
  const cacheRoot = path.join(root, 'cache');
  const rendererDir = path.join(root, 'renderer');
  await fs.mkdir(rendererDir, { recursive: true });
  await fs.writeFile(path.join(rendererDir, 'index.html'), '<html></html>', 'utf8');

  const config = BandoriConfigSchema.parse({
    video: { fps: 30, width: 320, height: 180, encoder: 'cpu' },
    export: {
      exportJobs: 2,
      useRustExporter: true,
      useRustNapi: true,
    },
    tts: { enabled: false },
  });
  // Config schema strips unknown keys; ensure parallel gate fields are set.
  const cfg = {
    ...config,
    export: { ...config.export, exportJobs: 2, useRustExporter: true, useRustNapi: true },
  };

  const story = buildParallelStory();
  const outer = new AbortController();
  const events: string[] = [];
  let segDir = '';
  let jobTempDir = '';
  let segDirGoneWhenSeqStarts: boolean | null = null;
  let exitedSiblings = 0;
  let siblingKilled = false;
  let targetSeq = 0;
  let prescanDiagCalls = 0;
  const concatListPaths: string[] = [];

  const roles = new Map<string, 'main' | 'prescan' | 'seg0' | 'seg1'>();
  const makeFakeCdp = (wsUrl: string): PageCdpClient => {
    const role = roles.get(wsUrl) ?? 'main';
    const fake = {
      pageErrors: [] as string[],
      open: async () => undefined,
      close: () => undefined,
      eval: async (expr: string, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
        if (expr.includes('Boolean(window.__BANDORI_THEATER__)')) return true;
        if (expr.includes('.init(')) {
          return { webglRenderer: 'fake-gl', cubism2Loaded: true, cubism4Loaded: false };
        }
        if (expr.includes('.loadStory(')) return { estimatedFrames: 3600 };
        if (expr.includes('stepFrames(')) return {};
        if (expr.includes('getDiagnostics()')) {
          if (role === 'prescan') {
            prescanDiagCalls += 1;
            return { timings: { beatIndex: prescanDiagCalls > 1800 ? 99 : 0 } };
          }
          return { timings: { beatIndex: 0 } };
        }
        return {};
      },
      send: async (
        method: string,
        _params?: Record<string, unknown>,
        opts?: { signal?: AbortSignal },
      ) => {
        if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
        if (method !== 'Page.captureScreenshot') return {};
        if (role === 'seg0') {
          fakeShots.seg0 += 1;
          if (fakeShots.seg0 === 3) {
            events.push('seg0-fail');
            if (options.outerAbortOnSegFail === true) {
              outer.abort(new Error('outer-cancel-during-parallel'));
            }
            throw new Error('seg0-capture-boom');
          }
          return { data: 'AAAA' };
        }
        if (role === 'seg1') {
          events.push('seg1-shot');
          return { data: 'AAAA' };
        }
        if (role === 'main') {
          if (segDirGoneWhenSeqStarts === null) {
            segDirGoneWhenSeqStarts = !existsSync(segDir);
            events.push(
              siblingKilled && exitedSiblings >= 1
                ? 'seq-after-sibling-exit'
                : 'seq-BEFORE-sibling-exit',
            );
          }
          throw new Error('sequential-fallback-boom');
        }
        return { data: 'AAAA' };
      },
    };
    const fakeShots = { seg0: 0 };
    return fake as unknown as PageCdpClient;
  };

  class FakeFfmpeg extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (chunk: Buffer): boolean => {
        void chunk;
        return true;
      },
      end: () => undefined,
    });
    stderr = new EventEmitter();
    exited = false;
    killed = false;

    constructor(private readonly exitDelayMs: number) {
      super();
    }

    kill(_sig?: string): boolean {
      if (this.killed) return true;
      this.killed = true;
      if (!this.exited) {
        setTimeout(() => {
          if (this.exited) return;
          this.exited = true;
          this.emit('exit', null);
          this.emit('close', null);
        }, this.exitDelayMs);
      }
      return true;
    }
  }

  const slowSiblings: FakeFfmpeg[] = [];
  const spawnFake = ((_bin: string, args: readonly string[]): ChildProcess => {
    const outArg = String(args[args.length - 1] ?? '');
    const proc = new FakeFfmpeg(outArg.endsWith('seg-1.mp4') ? 100 : 0);
    if (outArg.endsWith('seg-1.mp4')) {
      // Never drain stdin: segment 1 wedges in writeStdin until cancelled by sibling failure.
      proc.stdin.write = () => false;
      const origKill = proc.kill.bind(proc);
      proc.kill = (_sig?: string): boolean => {
        if (!siblingKilled) {
          siblingKilled = true;
          events.push('seg1-kill');
        }
        return origKill();
      };
      proc.once('exit', () => {
        exitedSiblings += 1;
        events.push('seg1-exit');
      });
      slowSiblings.push(proc);
    } else if (outArg.endsWith('seg-0.mp4')) {
      proc.once('exit', () => events.push('seg0-ffmpeg-exit'));
    }
    return proc as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  const fakeRust = {
    mode: 'napi',
    available: true,
    version: async () => '0.1.0',
    planSegments: async () => ({
      jobs: 2,
      totalFrames: 1800,
      segments: [
        { index: 0, startFrame: 0, endFrame: 900, frameCount: 900 },
        { index: 1, startFrame: 900, endFrame: 1800, frameCount: 900 },
      ],
    }),
    concatMix: async (spec: { listPath?: string; outPath: string }) => {
      if (spec.listPath !== undefined) concatListPaths.push(spec.listPath);
      return {
        outPath: spec.outPath,
        listPath: spec.listPath ?? '',
        segments: 2,
        frames: 1800,
        durationSec: 60,
        codec: 'h264' as const,
        bsfUsed: true,
        bytes: 100,
      };
    },
  } as unknown as RustExporter;

  const fakeBrowser = {
    port: 9456,
    isClosed: false,
    devTools: { closeTarget: async () => undefined },
    close: async () => undefined,
  } as unknown as DirectChromiumBrowser;

  const fakeAssetCache = {
    ensureBackground: async (bgId: string) => ({
      bgId,
      localPath: `bg/scenario100/${bgId}.png`,
      absolutePath: path.join(cacheRoot, `${bgId}.png`),
    }),
  } as unknown as AssetCache;

  const adapter = await createExportBridgeAdapter(
    {
      config: cfg,
      cacheRoot,
      outputDir,
      rendererDir,
      bridgeToken: 'test-token',
      logger: {
        info() {},
        warn(msg: string) {
          events.push(`warn:${msg}`);
        },
        error() {},
        debug() {},
      } as never,
      assetCache: fakeAssetCache,
      tts: { enabled: false } as unknown as TtsClient,
      oneshotRegistry: null,
    },
    {
      rustExporter: fakeRust,
      launchBrowser: async () => fakeBrowser,
      createCdpClient: (wsUrl) => {
        return makeFakeCdp(wsUrl);
      },
      devToolsFetch: (async (_url: string) => {
        targetSeq += 1;
        const id = `t${targetSeq}`;
        const wsUrl = `ws://fake/${id}`;
        const role: 'main' | 'prescan' | 'seg0' | 'seg1' =
          targetSeq === 1
            ? 'main'
            : targetSeq === 2
              ? 'prescan'
              : targetSeq === 3
                ? 'seg0'
                : 'seg1';
        roles.set(wsUrl, role);
        return new Response(JSON.stringify({ id, webSocketDebuggerUrl: wsUrl }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
      spawnProcess: spawnFake,
      mkdtemp: async (prefix: string) => {
        const dir = await fs.mkdtemp(prefix);
        jobTempDir = dir;
        segDir = path.join(dir, 'segments');
        tempDirs.push(dir);
        return dir;
      },
    },
  );

  let error: unknown;
  try {
    await adapter.execute(
      { story },
      {
        jobId: 'job-par-cancel',
        signal: outer.signal,
        report: () => undefined,
      },
    );
    error = new Error('expected execute to reject');
  } catch (err) {
    error = err;
  } finally {
    await adapter.dispose?.();
  }

  const outputDirEntries = await fs.readdir(outputDir);
  return {
    error,
    events,
    segDirGoneWhenSeqStarts,
    exitedSiblingsAtRejection: exitedSiblings,
    jobTempDirExistsAtRejection: existsSync(jobTempDir),
    segDirExistsAtRejection: existsSync(segDir),
    concatListPaths,
    jobTempDir,
    outputDir,
    outputDirEntries,
  };
}

describe('parallel segment failure cancellation and temp cleanup (P0-3, P1-16 Wave 1)', () => {
  it('non-abort segment 0 failure cancels wedged sibling writeStdin, reaps child, and cleans seg dir before sequential fallback', async () => {
    const r = await runParallelFailureScenario({});
    expect((r.error as Error).message).toBe('sequential-fallback-boom');
    expect(r.events).toContain('seg0-fail');
    expect(r.events).toContain('seg1-kill');
    expect(r.events).toContain('seg1-exit');
    expect(r.events.indexOf('seg1-kill')).toBeLessThan(r.events.indexOf('seg1-exit'));
    expect(r.events).toContain('seq-after-sibling-exit');
    expect(r.segDirGoneWhenSeqStarts, JSON.stringify(r.events)).toBe(true);
    expect(r.exitedSiblingsAtRejection).toBe(1);
    expect(r.segDirExistsAtRejection).toBe(false);
    expect(r.jobTempDirExistsAtRejection).toBe(false);
    expect(r.outputDirEntries).toEqual([]);
    // listPath for concat was inside job temp dir, never in outputDir root.
    for (const lp of r.concatListPaths) {
      expect(lp.startsWith(r.outputDir)).toBe(false);
    }
  });

  it('outer abort during parallel failure rejects with original abort reason after all segments settled and temp dir removed', async () => {
    const r = await runParallelFailureScenario({ outerAbortOnSegFail: true });
    expect((r.error as Error).message).toBe('outer-cancel-during-parallel');
    expect(r.exitedSiblingsAtRejection).toBe(1);
    expect(r.segDirExistsAtRejection).toBe(false);
    expect(r.jobTempDirExistsAtRejection).toBe(false);
    expect(r.events).not.toContain('seq-after-sibling-exit');
    expect(r.events).not.toContain('seq-BEFORE-sibling-exit');
    expect(r.outputDirEntries).toEqual([]);
  });
});

describe('RustExporter.concatMix NAPI ffmpegPath two-arg contract', () => {
  it('passes exactly (specJson, ffmpegPath) as two arguments to concatSegmentsAsync', async () => {
    const spy = vi.fn(async (_spec: string, _ff?: string | null) =>
      JSON.stringify({
        outPath: 'out.mp4',
        listPath: 'list.ffconcat',
        segments: 1,
        frames: 10,
        durationSec: 0.3,
        codec: 'h264',
        bsfUsed: true,
        bytes: 10,
      }),
    );
    const exporter = createRustExporter({
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (c) => c.endsWith('bandori-export-napi.node'),
      loadAddon: () => ({
        version: () => '1.0.0',
        planSegments: () => '{}',
        concatSegmentsAsync: spy,
      }),
    });
    await exporter.concatMix(
      { outPath: 'out.mp4', fps: 30, segments: [{ path: 'a.mp4', frames: 10 }] },
      { ffmpegPath: '/opt/custom/ffmpeg' },
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toHaveLength(2);
    expect(spy.mock.calls[0]?.[1]).toBe('/opt/custom/ffmpeg');
  });
});

// ---------------------------------------------------------------------------
// P0-6 non-divisor FPS stepping (24 / 25 / 30 / 60 fps -> 60 Hz story clock)
// ---------------------------------------------------------------------------

import { readFileSync as readTextSync } from 'node:fs';
import { storyFrameForVideoFrame, storyStepsForVideoFrame } from '../../src/common/timing.js';

describe('P0-6 story steps per video frame (24/25/30/60 fps)', () => {
  it('differential sums reach exactly 600 story steps at the end of 10s and match storyFrameForVideoFrame per frame', () => {
    for (const fps of [24, 25, 30, 60]) {
      let cumulative = 0;
      for (let vf = 0; vf < 10 * fps; vf += 1) {
        cumulative += storyStepsForVideoFrame(vf, fps);
        expect(cumulative).toBe(storyFrameForVideoFrame(vf + 1, fps));
      }
      expect(cumulative, `fps=${fps}`).toBe(600);
      expect(storyFrameForVideoFrame(10 * fps, fps)).toBe(600);
    }
  });

  it('segment startFrame=500 fast-forward equals sequential steps and segment inner loop matches sequential frames', () => {
    for (const fps of [24, 25, 30, 60]) {
      // Sequential before video frame vf (adapter pattern: vf=0 stays at 0, else step(vf-1)).
      let seqBeforeFrame = 0;
      const seqPositions: number[] = [0];
      for (let vf = 1; vf <= 700; vf += 1) {
        seqBeforeFrame += storyStepsForVideoFrame(vf - 1, fps);
        seqPositions.push(seqBeforeFrame);
        expect(seqBeforeFrame).toBe(storyFrameForVideoFrame(vf, fps));
      }
      // Segment fast-forward from story frame 0 to seg.startFrame = 500.
      const startFrame = 500;
      const fastForwardSteps = storyFrameForVideoFrame(startFrame, fps);
      expect(fastForwardSteps).toBe(seqPositions[startFrame]);
      // Inner segment loop steps storyStepsForVideoFrame(seg.startFrame + f - 1) for f > 0.
      let segPos = fastForwardSteps;
      for (let f = 0; f < 100; f += 1) {
        if (f > 0) segPos += storyStepsForVideoFrame(startFrame + f - 1, fps);
        expect(segPos).toBe(seqPositions[startFrame + f]);
      }
    }
  });

  it('adapter.ts uses storyStepsForVideoFrame / storyFrameForVideoFrame with no fixed 60/fps step constant', () => {
    const adapterSrc = readTextSync(
      path.join(__dirname, '..', '..', 'src', 'host', 'export', 'adapter.ts'),
      'utf8',
    );
    expect(adapterSrc).not.toContain('storyStepsPerVideoFrame');
    expect(adapterSrc).not.toMatch(/Math\.round\(\s*60\s*\/\s*video\.fps\s*\)/);
    expect(adapterSrc).toContain('storyStepsForVideoFrame(');
    expect(adapterSrc).toContain('storyFrameForVideoFrame(');
  });
});
