/**
 * Wave 3 `P1-16` tests: stale temp sweeper, cancellable/timeout external media
 * commands, Chromium profile lifecycle (close waits for SIGKILL exit, unexpected
 * exit cleanup, startup-failure cleanup, ownsUserDataDir guard), and adapter
 * `ensureBrowser` stale-instance close / shared in-flight launch.
 *
 * Never runs real `taskkill` on fake PIDs (`killTreeImpl` injected for fake
 * children). Real process tests spawn only our own `node -e` child processes and
 * kill only those exact PIDs.
 */
import { EventEmitter, getEventListeners } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BandoriConfigSchema } from '../../src/common/configSchema.js';
import { parseStoryScript, type StoryScript } from '../../src/common/storySchema.js';
import {
  sweepBandoriOsTmpTempDirs,
  sweepStaleTempFiles,
  startStaleTempSweeper,
} from '../../src/host/api/tempSweep.js';
import { runFfmpegCommand } from '../../src/host/export/ffmpeg.js';
import { runProcess } from '../../src/host/export/adapter.js';
import { createExportBridgeAdapter, type PageCdpClient } from '../../src/host/export/adapter.js';
import { DirectChromiumBrowser } from '../../src/host/pool/chromiumLauncher.js';
import type { DirectChromiumBrowser as BrowserType } from '../../src/host/pool/chromiumLauncher.js';
import type { AssetCache } from '../../src/host/assets/index.js';
import type { TtsClient } from '../../src/host/tts/index.js';

const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `bandori-p116-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch(() => undefined);
  }
});

async function setMtime(target: string, mtimeMs: number): Promise<void> {
  const d = new Date(mtimeMs);
  await fs.utimes(target, d, d);
}

async function waitFor(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

describe('P1-16 sweepStaleTempFiles and Bandori tmp sweep', () => {
  it('removes only stale .tmp-* / *.ffconcat / owned stale dirs and keeps fresh or unrelated files', async () => {
    const dir = await makeTempDir('sweep-out');
    const nowMs = Date.now();
    const oldMs = nowMs - 48 * 60 * 60 * 1_000;

    const oldTmp = path.join(dir, '.tmp-old.mp4');
    const freshTmp = path.join(dir, '.tmp-fresh.mp4');
    const oldConcat = path.join(dir, 'list-old.ffconcat');
    const freshConcat = path.join(dir, 'list-fresh.ffconcat');
    const keepMp4 = path.join(dir, 'final-old.mp4');
    const keepDiag = path.join(dir, 'final.diagnostics.json');
    for (const f of [oldTmp, freshTmp, oldConcat, freshConcat, keepMp4, keepDiag]) {
      await fs.writeFile(f, 'x');
    }
    await setMtime(oldTmp, oldMs);
    await setMtime(oldConcat, oldMs);
    await setMtime(keepMp4, oldMs);
    await setMtime(keepDiag, oldMs);

    // Old owned dir whose children are old -> removed.
    const staleOwnedDir = path.join(dir, 'bandori-export-old');
    await fs.mkdir(staleOwnedDir);
    const staleChild = path.join(staleOwnedDir, 'piece.mp4');
    await fs.writeFile(staleChild, 'x');
    await setMtime(staleChild, oldMs);
    await setMtime(staleOwnedDir, oldMs);

    // Old root dir mtime but fresh child inside -> preserved (active write protection).
    const activeOwnedDir = path.join(dir, 'bandori-export-active');
    await fs.mkdir(activeOwnedDir);
    await fs.writeFile(path.join(activeOwnedDir, 'writing.wav'), 'x');
    await setMtime(activeOwnedDir, oldMs);

    // Unrelated directory with bandori-ish but non-owned prefix -> untouched.
    const unrelatedDir = path.join(dir, 'bandori-keep-me');
    await fs.mkdir(unrelatedDir);
    await setMtime(unrelatedDir, oldMs);

    const res = await sweepStaleTempFiles(dir, 24 * 60 * 60 * 1_000, nowMs);
    expect(res.errors).toBe(0);
    expect(res.removed).toBe(3); // oldTmp, oldConcat, staleOwnedDir

    expect(existsSync(oldTmp)).toBe(false);
    expect(existsSync(oldConcat)).toBe(false);
    expect(existsSync(staleOwnedDir)).toBe(false);

    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(freshConcat)).toBe(true);
    expect(existsSync(keepMp4)).toBe(true);
    expect(existsSync(keepDiag)).toBe(true);
    expect(existsSync(activeOwnedDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);

    // Missing directory is a clean no-op, never throws.
    const missing = await sweepStaleTempFiles(path.join(dir, 'does-not-exist'), 1000, nowMs);
    expect(missing).toEqual({ removed: 0, errors: 0 });
  });

  it('sweepBandoriOsTmpTempDirs only touches owned bandori temp dir prefixes in tmp root', async () => {
    const fakeTmpRoot = await makeTempDir('fake-os-tmp');
    const nowMs = Date.now();
    const oldMs = nowMs - 2 * 24 * 60 * 60 * 1_000;

    const namesOld = ['bandori-export-old', 'bandori-chrome-old'];
    for (const n of namesOld) {
      await fs.mkdir(path.join(fakeTmpRoot, n));
      await setMtime(path.join(fakeTmpRoot, n), oldMs);
    }
    await fs.mkdir(path.join(fakeTmpRoot, 'bandori-export-fresh'));

    await fs.mkdir(path.join(fakeTmpRoot, 'other-tool-dir'));
    await setMtime(path.join(fakeTmpRoot, 'other-tool-dir'), oldMs);
    await fs.writeFile(path.join(fakeTmpRoot, '.tmp-other-tool'), 'x');
    await setMtime(path.join(fakeTmpRoot, '.tmp-other-tool'), oldMs);

    const res = await sweepBandoriOsTmpTempDirs(24 * 60 * 60 * 1_000, nowMs, fakeTmpRoot);
    expect(res).toEqual({ removed: 2, errors: 0 });
    expect(existsSync(path.join(fakeTmpRoot, 'bandori-export-old'))).toBe(false);
    expect(existsSync(path.join(fakeTmpRoot, 'bandori-chrome-old'))).toBe(false);
    expect(existsSync(path.join(fakeTmpRoot, 'bandori-export-fresh'))).toBe(true);
    expect(existsSync(path.join(fakeTmpRoot, 'other-tool-dir'))).toBe(true);
    expect(existsSync(path.join(fakeTmpRoot, '.tmp-other-tool'))).toBe(true);
  });

  it('startStaleTempSweeper runs immediately, respects stop() and unrefs its interval', async () => {
    const dir = await makeTempDir('sweeper-live');
    const target = path.join(dir, '.tmp-boot-leftover');
    await fs.writeFile(target, 'x');
    await setMtime(target, Date.now() - 48 * 60 * 60 * 1_000);

    const warnings: string[] = [];
    const sweeper = startStaleTempSweeper({
      outputDir: dir,
      includeOsTmp: false,
      intervalMs: 10_000,
      onWarn: (m) => warnings.push(m),
    });
    try {
      await waitFor(() => !existsSync(target));
      expect(warnings).toEqual([]);
    } finally {
      sweeper.stop();
      sweeper.stop(); // idempotent
    }
    expect(await sweeper.runOnce()).toEqual({ removed: 0, errors: 0 });
  });
});

describe('P1-16 runFfmpegCommand and runProcess cancellation / timeout', () => {
  it('rejects on pre-aborted signal without spawning anything', async () => {
    const ac = new AbortController();
    ac.abort(new Error('pre-abort-reason'));
    const onSpawn = vi.fn();
    await expect(
      runFfmpegCommand(['-e', 'setInterval(() => {}, 1000)'], {
        ffmpegPath: process.execPath,
        signal: ac.signal,
        onSpawn,
      }),
    ).rejects.toThrow('pre-abort-reason');
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it('kills a real long-running child on mid-run abort, waits for exit and removes listener', async () => {
    const ac = new AbortController();
    let childPid: number | undefined;
    const pending = runFfmpegCommand(['-e', 'setInterval(() => {}, 1000)'], {
      ffmpegPath: process.execPath,
      signal: ac.signal,
      timeoutMs: 30_000,
      onSpawn: (pid) => {
        childPid = pid;
      },
    });
    await waitFor(() => childPid !== undefined);
    const started = Date.now();
    setTimeout(() => ac.abort(new Error('abort-mid-run-ok')), 50);
    await expect(pending).rejects.toThrow('abort-mid-run-ok');
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
    expect(childPid).toBeDefined();
    expect(isPidAlive(childPid!)).toBe(false);
  });

  it('times out a real long-running child with ETIMEDOUT and reaps it before rejecting', async () => {
    let childPid: number | undefined;
    const started = Date.now();
    await expect(
      runFfmpegCommand(['-e', 'setInterval(() => {}, 1000)'], {
        ffmpegPath: process.execPath,
        timeoutMs: 150,
        onSpawn: (pid) => {
          childPid = pid;
        },
      }),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(childPid).toBeDefined();
    await waitFor(() => !isPidAlive(childPid!), 3_000);
  });

  it('propagates non-zero exit stderr tail and resolves on exit 0', async () => {
    await expect(
      runFfmpegCommand(['-e', 'process.stderr.write("boom-err"); process.exit(3)'], {
        ffmpegPath: process.execPath,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/ffmpeg exited with code 3.*boom-err/s);
    await expect(
      runFfmpegCommand(['-e', 'process.exit(0)'], {
        ffmpegPath: process.execPath,
        timeoutMs: 10_000,
      }),
    ).resolves.toBeUndefined();
  });

  it('runProcess optional timeoutMs rejects with ETIMEDOUT and cleans abort listeners', async () => {
    const ac = new AbortController();
    await expect(
      runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], ac.signal, {
        timeoutMs: 150,
      }),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// DirectChromiumBrowser profile lifecycle with fake child (no real taskkill)
// ---------------------------------------------------------------------------

class FakeChromeChild extends EventEmitter {
  pid = 987_654;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stderr = new EventEmitter();
  readonly signals: string[] = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(typeof signal === 'string' ? signal : String(signal));
    return true;
  }

  emitExit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, null);
  }

  emitDevTools(port = 9333): void {
    queueMicrotask(() => {
      this.stderr.emit(
        'data',
        `DevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake\n`,
      );
    });
  }
}

describe('P1-16 DirectChromiumBrowser profile lifecycle', () => {
  it('close() waits for SIGKILL/tree-kill real exit before removing owned profile, and dedupes concurrent close', async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-chrome-test-'));
    tempDirs.push(profileDir);
    await fs.writeFile(path.join(profileDir, 'prefs'), 'data');

    const child = new FakeChromeChild();
    const order: string[] = [];
    let dirExistedAtExit = false;
    const treeKillImpl = vi.fn(async (c: ChildProcess) => {
      order.push('treeKill');
      void c;
      setTimeout(() => {
        dirExistedAtExit = existsSync(profileDir);
        order.push('exit');
        child.emitExit(0);
      }, 30);
    });

    const spawnImpl = (() => {
      child.emitDevTools(9441);
      return child;
    }) as unknown as typeof spawn;

    const browser = await DirectChromiumBrowser.launch({
      chromePath: '/fake/chrome.exe',
      platform: 'win32',
      disableDevShmUsage: false,
      makeTempDir: async () => profileDir,
      spawnImpl,
      killTreeImpl: treeKillImpl,
      killGraceMs: 40,
      launchTimeoutMs: 1_000,
    });

    await Promise.all([browser.close(), browser.close()]);
    expect(dirExistedAtExit).toBe(true);
    expect(order).toEqual(['treeKill', 'exit']);
    // SIGTERM first, SIGKILL from tree-kill helper, then real exit observed.
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(profileDir)).toBe(false);
    expect(browser.isClosed).toBe(true);
  });

  it('close() on an already SIGKILLed/exited browser still removes owned profile; user-supplied profile is kept', async () => {
    const ownedProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-chrome-owned-'));
    const userProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-chrome-user-'));
    tempDirs.push(ownedProfile, userProfile);

    const ownedChild = new FakeChromeChild();
    const b1 = await DirectChromiumBrowser.launch({
      chromePath: '/fake/chrome.exe',
      platform: 'win32',
      disableDevShmUsage: false,
      makeTempDir: async () => ownedProfile,
      spawnImpl: (() => {
        ownedChild.emitDevTools(9442);
        return ownedChild;
      }) as unknown as typeof spawn,
      killTreeImpl: async () => undefined,
      killGraceMs: 30,
    });
    // Simulate crash BEFORE close(): process exited on its own, profile still there.
    ownedChild.emitExit(1);
    expect(existsSync(ownedProfile)).toBe(true);
    await b1.close();
    expect(existsSync(ownedProfile)).toBe(false);

    const userChild = new FakeChromeChild();
    const b2 = await DirectChromiumBrowser.launch({
      chromePath: '/fake/chrome.exe',
      platform: 'win32',
      disableDevShmUsage: false,
      userDataDir: userProfile, // user-supplied -> ownsUserDataDir false
      spawnImpl: (() => {
        userChild.emitDevTools(9443);
        return userChild;
      }) as unknown as typeof spawn,
      killTreeImpl: async (c) => {
        (c as unknown as FakeChromeChild).emitExit(0);
      },
      killGraceMs: 30,
    });
    await b2.close();
    expect(existsSync(userProfile)).toBe(true);
  });

  it('unexpected exit schedules delayed profile cleanup for owned profiles', async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-chrome-crash-'));
    tempDirs.push(profileDir);
    const child = new FakeChromeChild();

    const browser = await DirectChromiumBrowser.launch({
      chromePath: '/fake/chrome.exe',
      platform: 'win32',
      disableDevShmUsage: false,
      makeTempDir: async () => profileDir,
      spawnImpl: (() => {
        child.emitDevTools(9444);
        return child;
      }) as unknown as typeof spawn,
      killTreeImpl: async () => undefined,
      killGraceMs: 30,
      exitCleanupDelayMs: 30,
    });

    child.emitExit(1);
    expect(browser.isClosed).toBe(true);
    await waitFor(() => !existsSync(profileDir), 4_000);
    expect(existsSync(profileDir)).toBe(false);
    await browser.close();
  });

  it('startup failure kills and waits for exit before removing owned profile', async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-chrome-launchfail-'));
    tempDirs.push(profileDir);
    const child = new FakeChromeChild();
    let dirExistedAtExit = false;

    await expect(
      DirectChromiumBrowser.launch({
        chromePath: '/fake/chrome.exe',
        platform: 'win32',
        disableDevShmUsage: false,
        makeTempDir: async () => profileDir,
        spawnImpl: (() => child) as unknown as typeof spawn, // never announces DevTools
        killTreeImpl: async () => {
          setTimeout(() => {
            dirExistedAtExit = existsSync(profileDir);
            child.emitExit(1);
          }, 20);
        },
        killGraceMs: 30,
        launchTimeoutMs: 40,
      }),
    ).rejects.toThrow();

    expect(dirExistedAtExit).toBe(true);
    expect(existsSync(profileDir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Adapter `ensureBrowser` DI tests (sequential cdp-jpeg with fake CDP/ffmpeg)
// ---------------------------------------------------------------------------

function buildAdapterStory(): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'p116-adapter',
    title: 'P116',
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
        body: '测试第一句。',
        lipSyncMode: 1,
        motions: [],
      },
      { kind: 'wait', id: 'w1', durationSec: 0.5 },
    ],
  });
}

class FakeSeqFfmpeg extends EventEmitter {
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
        void fs.writeFile(this.outFile, Buffer.from('fake-video-mp4')).then(() => {
          this.emitExit(0);
        });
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

async function makeSequentialAdapter(options: {
  launchDelayMs?: number;
  onLaunch?: (index: number) => Promise<BrowserType> | BrowserType;
}) {
  const root = await makeTempDir('adapter-ensure');
  const outputDir = path.join(root, 'out');
  const cacheRoot = path.join(root, 'cache');
  const rendererDir = path.join(root, 'renderer');
  await fs.mkdir(rendererDir, { recursive: true });
  await fs.writeFile(path.join(rendererDir, 'index.html'), '<html></html>', 'utf8');

  const config = BandoriConfigSchema.parse({
    video: { fps: 30, width: 320, height: 180, encoder: 'cpu', lowPower: false },
    export: { useRustExporter: false, outputDir },
    tts: { provider: 'none' },
  });

  const fakeBrowser = (port: number): BrowserType => {
    const b = {
      port,
      isClosed: false,
      devTools: { closeTarget: async () => undefined },
      close: vi.fn(async () => {
        b.isClosed = true;
      }),
    };
    return b as unknown as BrowserType;
  };

  const launchBrowser = vi.fn(async (): Promise<BrowserType> => {
    if (options.launchDelayMs !== undefined) {
      await new Promise((r) => setTimeout(r, options.launchDelayMs));
    }
    if (options.onLaunch !== undefined) {
      return await options.onLaunch(launchBrowser.mock.calls.length - 1);
    }
    return fakeBrowser(9500 + launchBrowser.mock.calls.length);
  });

  const fakeFfmpegs: FakeSeqFfmpeg[] = [];
  const spawnFake = ((_bin: string, args: readonly string[]) => {
    const proc = new FakeSeqFfmpeg(String(args[args.length - 1] ?? path.join(root, 'out.mp4')));
    fakeFfmpegs.push(proc);
    return proc as unknown as ChildProcess;
  }) as unknown as typeof spawn;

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
        if (expr.includes('getDiagnostics()')) {
          diagCalls += 1;
          return { timings: { beatIndex: diagCalls > 3 ? 99 : 0 } };
        }
        return {};
      },
      send: async (method: string) => {
        if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
        return {};
      },
    } as unknown as PageCdpClient;
  };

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
      devToolsFetch: (async () =>
        new Response(JSON.stringify({ id: 'main-t', webSocketDebuggerUrl: 'ws://fake/main-t' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
      spawnProcess: spawnFake,
      rustExporter: null,
    },
  );

  const story = buildAdapterStory();
  const runJob = (jobId: string): ReturnType<typeof adapter.execute> =>
    adapter.execute(
      { story },
      {
        jobId,
        signal: new AbortController().signal,
        report: () => undefined,
      },
    );

  return { adapter, launchBrowser, runJob, outputDir };
}

describe('P1-16 adapter ensureBrowser stale close and in-flight sharing', () => {
  it('closes a closed/crashed singleton browser before launching replacement and never returns stale browserPromise', async () => {
    const closes: string[] = [];
    const launches: string[] = [];
    const created: Array<{ isClosed: boolean }> = [];
    const { adapter, launchBrowser, runJob, outputDir } = await makeSequentialAdapter({
      onLaunch: (index) => {
        const b = {
          port: 9600 + index,
          isClosed: false,
          devTools: { closeTarget: async () => undefined },
          close: vi.fn(async () => {
            closes.push(`close:${index}`);
            b.isClosed = true;
          }),
        };
        created.push(b);
        launches.push(`launch:${index}`);
        return b as unknown as BrowserType;
      },
    });

    try {
      const r1 = await runJob('job-a');
      expect(existsSync(path.join(outputDir, r1.outputFile))).toBe(true);
      expect(launchBrowser).toHaveBeenCalledTimes(1);

      // Job 1 succeeded with healthy browser -> sequential reuse of same browser.
      await runJob('job-b');
      expect(launchBrowser).toHaveBeenCalledTimes(1);

      // Simulate browser 0 externally closed/crashed -> next ensureBrowser must close stale & launch new.
      created[0]!.isClosed = true;
      await runJob('job-c');
      expect(launchBrowser).toHaveBeenCalledTimes(2);
      expect(created).toHaveLength(2);
      expect(closes).toEqual(['close:0']);
      expect(launches).toEqual(['launch:0', 'launch:1']);
    } finally {
      await adapter.dispose?.();
    }
  });

  it('shares a single in-flight launch across concurrent execute calls when browser is null', async () => {
    const { adapter, launchBrowser, runJob } = await makeSequentialAdapter({ launchDelayMs: 60 });
    try {
      const results = await Promise.all([runJob('job-c1'), runJob('job-c2')]);
      expect(results).toHaveLength(2);
      expect(launchBrowser).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.dispose?.();
    }
  });
});
