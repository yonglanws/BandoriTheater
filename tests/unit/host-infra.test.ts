/**
 * Host infrastructure unit tests.
 *
 * Covers the host subsystems that do not need a browser or network:
 *  - `config/loader`: precedence chain (env > presets > YAML > `.env` > Zod
 *    defaults), `.env` parsing / merging, secret redaction + credential masking
 *  - `pool/chromiumLauncher`: the single `/dev/shm` 256 MiB threshold and
 *    Chromium binary discovery order
 *  - `pool/renderPool`: queue, cancel (queued / active / external signal),
 *    memory guardrail, parallel-segment gate, worker loss + recycle
 *  - `tts/ttsClient` + `tts/ttsPipeline`: lookahead / concurrency, skip rules
 *    (`lipSyncMode === 2`), silent WAV fallback and telemetry
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULT_CONFIG } from '../../src/common/configSchema.js';

import {
  CONFIG_ENV_VARS,
  DEFAULT_ENV_FILE,
  REDACTED,
  SECRET_CONFIG_PATHS,
  isInsecureWildcardBind,
  loadBandoriConfig,
  mergeDotenv,
  parseDotenv,
  parseConfigYaml,
  safeConfigSummary,
} from '../../src/host/config/loader.js';

import {
  CHROME_BINARY_ENV,
  ChromiumNotFoundError,
  DEFAULT_DEV_SHM_MIN_MB,
  DEV_SHM_PATH,
  MIB,
  buildChromiumArgs,
  discoverChromium,
  probeDevShmTotalBytes,
  shouldDisableDevShmUsage,
} from '../../src/host/pool/chromiumLauncher.js';

import {
  PARALLEL_SEGMENT_MIN_FRAMES,
  RenderJobCancelledError,
  RenderPool,
  RenderPoolStoppedError,
  RenderWorkerLostError,
  computeCgroupAvailableMb,
  evaluateMemoryGuardrail,
  isMemoryGuardrailSatisfied,
  parseCgroupLimitMb,
  parseCgroupUsageMb,
  parseMemoryStatMb,
  parseProcMeminfoAvailableMb,
  type MemoryGuardrailSnapshot,
} from '../../src/host/pool/renderPool.js';

import {
  TTS_CAPTION_MAX_CHARS,
  TtsClient,
  buildTtsRequestPayload,
  clampTtsSpeed,
  createSilentWav,
  estimateSpeechDurationSec,
  sanitizeTtsCaption,
  wavDurationSec,
  type TtsAudioResult,
  type TtsSynthesisRequest,
  type TtsVoiceProfile,
} from '../../src/host/tts/ttsClient.js';

import { createBangOneshotRegistry } from '../../src/host/tts/bangOneshotRegistry.js';

import {
  TtsPipeline,
  formatTtsTelemetryLine,
  runTtsPipeline,
  ttsSkipReason,
  type TtsPipelineBeat,
  type TtsSynthesisClient,
} from '../../src/host/tts/ttsPipeline.js';

let tempRoot = '';
const createdPools: RenderPool[] = [];

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'bandori-host-infra-'));
});

afterAll(async () => {
  for (const pool of createdPools) await pool.stop().catch(() => undefined);
  await rm(tempRoot, { recursive: true, force: true });
});

async function writeFixture(relativePath: string, text: string): Promise<string> {
  const full = path.join(tempRoot, relativePath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, text, 'utf8');
  return full;
}

// ---------------------------------------------------------------------------
// config/loader — precedence
// ---------------------------------------------------------------------------

describe('config/loader precedence', () => {
  it('parses `.env` syntax: export, quotes, escapes, comments and continuations', () => {
    const entries = parseDotenv(
      [
        '# comment',
        'export BANDORI_PORT=9883',
        'BANDORI_API_KEY="a b\\nc"',
        "BANDORI_HOST='1.2.3.4' # trailing",
        'BANDORI_WIDTH=1280 # inline comment',
        'LINE_A=one\\',
        'two',
        'not a valid line',
        '=missing-key',
      ].join('\n'),
    );

    expect(entries).toEqual([
      { key: 'BANDORI_PORT', value: '9883' },
      { key: 'BANDORI_API_KEY', value: 'a b\nc' },
      { key: 'BANDORI_HOST', value: '1.2.3.4' },
      { key: 'BANDORI_WIDTH', value: '1280' },
      { key: 'LINE_A', value: 'onetwo' },
    ]);
  });

  it('never lets `.env` override a value already present in the process env', () => {
    const merged = mergeDotenv({ BANDORI_PORT: '9000', OTHER: undefined }, [
      { key: 'BANDORI_PORT', value: '1111' },
      { key: 'BANDORI_WIDTH', value: '1280' },
    ]);
    expect(merged.BANDORI_PORT).toBe('9000');
    expect(merged.BANDORI_WIDTH).toBe('1280');
  });

  it('rejects a non-mapping YAML root', () => {
    expect(() => parseConfigYaml('- a\n- b\n', 'bad.yaml')).toThrow(/mapping/);
    expect(parseConfigYaml('', 'empty.yaml')).toEqual({});
  });

  it('applies Zod defaults when no file is present', () => {
    const loaded = loadBandoriConfig({
      env: {},
      cwd: tempRoot,
      envFilePath: null,
      configPath: null,
    });
    expect(loaded.config.video.width).toBe(1920);
    expect(loaded.config.video.height).toBe(1080);
    expect(loaded.config.video.crf).toBe(30);
    expect(loaded.config.render.concurrency).toBe(1);
    expect(loaded.config.render.devShmMinMb).toBe(256);
    expect(loaded.sources.configPath).toBeNull();
    expect(loaded.sources.envFilePath).toBeNull();
  });

  it('resolves the file precedence: fine-grained env > presets > config.yaml > .env', async () => {
    const dir = path.join(tempRoot, 'precedence');
    await writeFixture(
      path.join('precedence', 'config.yaml'),
      'server:\n  port: 7000\nvideo:\n  crf: 20\n  encoder: cpu\nrender:\n  concurrency: 3\n',
    );
    const configPath = path.join(dir, 'config.yaml');
    await writeFixture(
      path.join('precedence', DEFAULT_ENV_FILE),
      [`BANDORI_CONFIG_PATH=${configPath}`, 'BANDORI_PORT=8000', 'BANDORI_CRF=25', ''].join('\n'),
    );

    const loaded = loadBandoriConfig({
      cwd: dir,
      env: {
        // process env wins over .env; presets win over YAML; fine-grained wins over presets
        BANDORI_PORT: '9000',
        BANDORI_GPU_PROFILE: 'nvidia',
        BANDORI_MEMORY_PROFILE: 'high',
        BANDORI_RENDER_CONCURRENCY: '4',
        BANDORI_CRF: '18',
      },
    });

    expect(loaded.sources.configPath).toBe(configPath);
    expect(loaded.sources.envFilePath).toBe(path.join(dir, DEFAULT_ENV_FILE));
    expect(loaded.sources.gpuProfile).toBe('nvidia');
    expect(loaded.sources.memoryProfile).toBe('high');

    // fine-grained env beats .env / YAML / presets
    expect(loaded.config.server.port).toBe(9000);
    expect(loaded.config.video.crf).toBe(18);
    expect(loaded.config.render.concurrency).toBe(4);
    // preset beats YAML (yaml says encoder: cpu, GPU preset says nvidia)
    expect(loaded.config.video.encoder).toBe('nvidia');
    // memory preset value not touched by YAML or fine-grained env
    expect(loaded.config.render.workerRecycleExports).toBe(10);
    expect(loaded.sources.dotenvKeyCount).toBe(3);
  });

  it('falls back to `.env` values for fields not set elsewhere and counts process overrides', async () => {
    const dir = path.join(tempRoot, 'dotenv-only');
    const configPath = path.join(dir, 'config.yaml');
    await writeFixture(path.join('dotenv-only', 'config.yaml'), 'video:\n  crf: 22\n');
    await writeFixture(
      path.join('dotenv-only', DEFAULT_ENV_FILE),
      ['BANDORI_PORT=8000', 'BANDORI_WIDTH=1280', ''].join('\n'),
    );

    const loaded = loadBandoriConfig({
      cwd: dir,
      configPath,
      env: { BANDORI_WIDTH: '1920' },
    });

    expect(loaded.config.server.port).toBe(8000);
    expect(loaded.config.video.crf).toBe(22);
    expect(loaded.config.video.width).toBe(1920);
    expect(loaded.sources.processEnvOverrideCount).toBe(1);
    expect(loaded.sources.dotenvKeyCount).toBe(2);
  });

  it('honours explicit `envFilePath: null` / `configPath: null` and the env-var path overrides', () => {
    const dir = path.join(tempRoot, 'explicit-null');
    const loaded = loadBandoriConfig({
      cwd: dir,
      env: {
        [CONFIG_ENV_VARS.configPath]: 'missing.yaml',
        [CONFIG_ENV_VARS.envFile]: 'missing.env',
      },
      envFilePath: null,
      configPath: null,
    });
    expect(loaded.sources.configPath).toBeNull();
    expect(loaded.sources.envFilePath).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// config/loader — secret redaction
// ---------------------------------------------------------------------------

describe('config/loader secret redaction', () => {
  it('redacts every secret path and masks URL credentials', () => {
    const config = {
      ...DEFAULT_CONFIG,
      server: { ...DEFAULT_CONFIG.server, apiKey: 'server-secret', host: '0.0.0.0' },
      ai: { ...DEFAULT_CONFIG.ai, apiKey: 'llm-secret', baseUrl: 'https://user:pass@llm.local/v1' },
      tts: { ...DEFAULT_CONFIG.tts, apiKey: 'tts-secret', baseUrl: 'https://tts.local' },
      rag: {
        ...DEFAULT_CONFIG.rag,
        embeddingBaseUrl: 'https://emb.local:8080/v1',
        embeddingApiKey: 'emb-secret',
        rerankApiKey: 'rerank-secret',
      },
    };

    const summary = safeConfigSummary(config);

    for (const [section, key] of SECRET_CONFIG_PATHS) {
      const target = summary.config[section] as unknown as Record<string, unknown>;
      expect(target[key]).toBe(REDACTED);
      expect(summary.secrets[`${section}.${key}`]).toBe(true);
    }
    // the source config is untouched (deep clone)
    expect(config.server.apiKey).toBe('server-secret');
    expect(JSON.stringify(summary)).not.toContain('llm-secret');
    expect(summary.endpoints.aiBaseUrl).toBe('https://llm.local/v1');
    expect(summary.endpoints.ttsBaseUrl).toBe('https://tts.local');
    expect(summary.endpoints.embeddingBaseUrl).toBe('https://emb.local:8080/v1');
  });

  it('reports empty secrets as false and leaves them empty', () => {
    const summary = safeConfigSummary(DEFAULT_CONFIG);
    expect(summary.secrets['server.apiKey']).toBe(false);
    expect(summary.secrets['ai.apiKey']).toBe(false);
    expect(summary.secrets['tts.apiKey']).toBe(false);
    expect(summary.config.server.apiKey).toBe('');
  });

  it('flags wildcard binds without an API key', () => {
    expect(
      isInsecureWildcardBind({
        ...DEFAULT_CONFIG,
        server: { ...DEFAULT_CONFIG.server, host: '0.0.0.0' },
      }),
    ).toBe(true);
    expect(
      isInsecureWildcardBind({
        ...DEFAULT_CONFIG,
        server: { ...DEFAULT_CONFIG.server, host: '0.0.0.0', apiKey: 'key' },
      }),
    ).toBe(false);
    expect(isInsecureWildcardBind(DEFAULT_CONFIG)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// pool/chromiumLauncher — /dev/shm threshold
// ---------------------------------------------------------------------------

describe('chromiumLauncher /dev/shm threshold', () => {
  it('uses the single 256 MiB threshold and only applies on Linux', () => {
    expect(DEFAULT_DEV_SHM_MIN_MB).toBe(256);

    const exactly = 256 * MIB;
    expect(shouldDisableDevShmUsage({ platform: 'linux', totalBytes: exactly })).toBe(false);
    expect(shouldDisableDevShmUsage({ platform: 'linux', totalBytes: exactly - 1 })).toBe(true);
    expect(shouldDisableDevShmUsage({ platform: 'linux', totalBytes: 64 * MIB })).toBe(true);
    expect(shouldDisableDevShmUsage({ platform: 'linux', totalBytes: 1024 * MIB })).toBe(false);

    // stat failure on Linux → disable
    expect(shouldDisableDevShmUsage({ platform: 'linux', totalBytes: null })).toBe(true);
    // non-Linux never disables, nor does minMb = 0
    expect(shouldDisableDevShmUsage({ platform: 'win32', totalBytes: 1 })).toBe(false);
    expect(shouldDisableDevShmUsage({ platform: 'darwin', totalBytes: 1 })).toBe(false);
    expect(shouldDisableDevShmUsage({ platform: 'linux', minMb: 0, totalBytes: 1 })).toBe(false);
  });

  it('probes /dev/shm total bytes and tolerates statfs failures', () => {
    expect(probeDevShmTotalBytes(() => ({ bsize: 4096, blocks: 16384 }))).toBe(64 * MIB);
    expect(probeDevShmTotalBytes(() => ({}))).toBeNull();
    expect(
      probeDevShmTotalBytes(() => {
        throw new Error('ENOENT');
      }),
    ).toBeNull();
    expect(DEV_SHM_PATH).toBe('/dev/shm');
  });

  it('passes --disable-dev-shm-usage and --no-sandbox only on Linux', () => {
    const linuxLow = buildChromiumArgs({
      userDataDir: '/tmp/profile',
      platform: 'linux',
      disableDevShmUsage: true,
    });
    expect(linuxLow).toContain('--disable-dev-shm-usage');
    expect(linuxLow).toContain('--no-sandbox');
    expect(linuxLow).toContain('--headless=new');
    expect(linuxLow).toContain('--user-data-dir=/tmp/profile');
    expect(linuxLow).toContain('--remote-debugging-port=0');

    const linuxOk = buildChromiumArgs({
      userDataDir: '/tmp/profile',
      platform: 'linux',
      disableDevShmUsage: false,
    });
    expect(linuxOk).not.toContain('--disable-dev-shm-usage');
    expect(linuxOk).toContain('--no-sandbox');

    const win = buildChromiumArgs({ userDataDir: 'C:/p', platform: 'win32' });
    expect(win).not.toContain('--no-sandbox');
    expect(win).not.toContain('--disable-dev-shm-usage');
  });
});

// ---------------------------------------------------------------------------
// pool/chromiumLauncher — binary discovery
// ---------------------------------------------------------------------------

describe('chromiumLauncher discovery', () => {
  it('prefers the explicit BANDORI_CHROME_PATH env binary', () => {
    const result = discoverChromium({
      platform: 'linux',
      homedir: '/home/test',
      env: { [CHROME_BINARY_ENV]: '/opt/custom/chrome' },
      exists: (candidate) => candidate === '/opt/custom/chrome',
      readdir: () => [],
    });
    expect(result.source).toBe('env');
    expect(result.path).toBe('/opt/custom/chrome');
    expect(result.candidates[0]).toBe('/opt/custom/chrome');
  });

  it('falls back to the newest Playwright chromium cache and never uses headless shell', () => {
    const home = '/home/test';
    const cacheDir = path.join(home, '.cache', 'ms-playwright');
    const newest = path.join(cacheDir, 'chromium-1200', 'chrome-linux64', 'chrome');

    const result = discoverChromium({
      platform: 'linux',
      homedir: home,
      env: {},
      readdir: (dir) =>
        dir === cacheDir ? ['chromium-999', 'chromium-1200', 'chromium_headless_shell-1200'] : [],
      exists: (candidate) => candidate === newest,
    });

    expect(result.source).toBe('playwright-cache');
    expect(result.path).toBe(newest);
    expect(result.candidates.some((candidate) => candidate.includes('headless_shell'))).toBe(false);
  });

  it('falls through to system Chrome → Edge → Chromium and throws when nothing is found', () => {
    const chrome = discoverChromium({
      platform: 'linux',
      homedir: '/home/test',
      env: {},
      readdir: () => [],
      exists: (candidate) => candidate === '/usr/bin/google-chrome',
    });
    expect(chrome.source).toBe('system-chrome');

    const edge = discoverChromium({
      platform: 'linux',
      homedir: '/home/test',
      env: {},
      readdir: () => [],
      exists: (candidate) => candidate === '/usr/bin/microsoft-edge',
    });
    expect(edge.source).toBe('system-edge');

    const chromium = discoverChromium({
      platform: 'linux',
      homedir: '/home/test',
      env: {},
      readdir: () => [],
      exists: (candidate) => candidate === '/usr/bin/chromium',
    });
    expect(chromium.source).toBe('system-chromium');

    let caught: unknown;
    try {
      discoverChromium({
        platform: 'linux',
        homedir: '/home/test',
        env: {},
        readdir: () => [],
        exists: () => false,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChromiumNotFoundError);
    expect((caught as ChromiumNotFoundError).candidates.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// pool/renderPool — memory guardrail
// ---------------------------------------------------------------------------

function memorySnapshot(availableMb: number): MemoryGuardrailSnapshot {
  return {
    availableMb,
    meminfoAvailableMb: availableMb,
    cgroupAvailableMb: null,
    osFreeMb: availableMb,
    source: 'meminfo',
  };
}

describe('renderPool memory guardrail', () => {
  it('parses /proc/meminfo, cgroup limits/usage/stat', () => {
    expect(parseProcMeminfoAvailableMb('MemTotal: 1024 kB\nMemAvailable: 524288 kB\n')).toBe(512);
    expect(parseProcMeminfoAvailableMb('MemTotal: 1024 kB\n')).toBeNull();

    expect(parseCgroupLimitMb('536870912')).toBe(512);
    expect(parseCgroupLimitMb('max')).toBeNull();
    expect(parseCgroupLimitMb(`${2 ** 63}`)).toBeNull();

    expect(parseCgroupUsageMb('268435456')).toBe(256);
    expect(parseCgroupUsageMb('-1')).toBeNull();

    expect(
      parseMemoryStatMb('inactive_file 1048576\ntotal_inactive_file 2097152\n', 'inactive_file'),
    ).toBe(1);
    expect(parseMemoryStatMb('inactive_file 1048576\n', 'total_inactive_file')).toBeNull();

    expect(computeCgroupAvailableMb({ limitMb: 512, usageMb: 300, inactiveFileMb: 100 })).toBe(312);
    expect(computeCgroupAvailableMb({ limitMb: 512, usageMb: 600, inactiveFileMb: null })).toBe(0);
  });

  it('takes the most conservative source and respects the disabled (0) guardrail', () => {
    const files: Record<string, string> = {
      '/proc/meminfo': 'MemAvailable: 524288 kB',
      '/sys/fs/cgroup/memory.max': String(512 * MIB),
      '/sys/fs/cgroup/memory.current': String(300 * MIB),
      '/sys/fs/cgroup/memory.stat': `inactive_file ${100 * MIB}`,
    };
    const snapshot = evaluateMemoryGuardrail({
      platform: 'linux',
      freememMb: 9999,
      readText: (filePath) => files[filePath] ?? null,
      meminfoPath: '/proc/meminfo',
      cgroupV2Root: '/sys/fs/cgroup',
      cgroupV1Root: '/sys/fs/cgroup/memory',
    });
    expect(snapshot.source).toBe('meminfo+cgroup');
    expect(snapshot.meminfoAvailableMb).toBe(512);
    expect(snapshot.cgroupAvailableMb).toBe(312);
    expect(snapshot.availableMb).toBe(312);

    expect(isMemoryGuardrailSatisfied(snapshot, 0)).toBe(true);
    expect(isMemoryGuardrailSatisfied(snapshot, 256)).toBe(true);
    expect(isMemoryGuardrailSatisfied(snapshot, 400)).toBe(false);

    const osOnly = evaluateMemoryGuardrail({ platform: 'darwin', freememMb: 123 });
    expect(osOnly.source).toBe('os');
    expect(osOnly.availableMb).toBe(123);
  });
});

// ---------------------------------------------------------------------------
// pool/renderPool — queue / cancel / guardrails
// ---------------------------------------------------------------------------

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('renderPool queue / cancel / guardrails', () => {
  it('caps in-flight work at concurrency, queues the rest and completes in order', async () => {
    const pool = new RenderPool({ createWorker: () => ({ dispose: () => undefined }) });
    createdPools.push(pool);
    await pool.start();

    const seen: string[] = [];
    const jobs = [1, 2, 3, 4].map((index) =>
      pool.submit({
        id: `job-${index}`,
        execute: async (context) => {
          seen.push(context.jobId);
          await new Promise((resolve) => setTimeout(resolve, 10));
          return index * 10;
        },
      }),
    );

    await expect(Promise.all(jobs)).resolves.toEqual([10, 20, 30, 40]);
    expect(seen).toEqual(['job-1', 'job-2', 'job-3', 'job-4']);
    expect(pool.stats.exportsCompleted).toBe(4);
    expect(pool.stats.activeJobs).toBe(0);
    expect(pool.stats.queuedJobs).toBe(0);
    await pool.stop();
  });

  it('cancels a queued job immediately and an active job via its AbortSignal', async () => {
    const pool = new RenderPool({ createWorker: () => ({ dispose: () => undefined }) });
    createdPools.push(pool);
    await pool.start();

    const gate = deferred<string>();
    const active = pool.submit({
      id: 'active-job',
      execute: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
          );
          void gate.promise.then(() => resolve());
        });
        return 'never';
      },
    });
    const queued = pool.submit({ id: 'queued-job', execute: async () => 'queued' });

    expect(pool.cancel('queued-job', 'client cancelled')).toBe(true);
    await expect(queued).rejects.toBeInstanceOf(RenderJobCancelledError);
    expect(pool.wasCancelled('queued-job')).toBe(true);

    expect(pool.cancel('active-job', 'stop now')).toBe(true);
    await expect(active).rejects.toBeInstanceOf(RenderJobCancelledError);
    expect(pool.cancel('unknown-job')).toBe(false);
    await pool.stop();
  });

  it('honours the external abort signal and stops queued/active jobs on shutdown', async () => {
    const pool = new RenderPool({ createWorker: () => ({ dispose: () => undefined }) });
    createdPools.push(pool);
    await pool.start();

    const controller = new AbortController();
    const job = pool.submit({
      id: 'external-abort',
      signal: controller.signal,
      execute: async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () =>
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
          );
        });
      },
    });
    controller.abort();
    await expect(job).rejects.toBeInstanceOf(RenderJobCancelledError);

    const pending = pool.submit({
      id: 'stopped-active',
      execute: async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () =>
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
          );
        });
        return 'never';
      },
    });
    const queuedOnStop = pool.submit({ id: 'stopped-queued', execute: async () => 'never' });
    await pool.stop('shutdown');
    await expect(pending).rejects.toBeInstanceOf(RenderJobCancelledError);
    await expect(queuedOnStop).rejects.toBeInstanceOf(RenderPoolStoppedError);
    await expect(pool.submit({ id: 'post-stop', execute: async () => 'x' })).rejects.toBeInstanceOf(
      RenderPoolStoppedError,
    );
  });

  it('gates dispatch on the memory guardrail and parallel-segment rules', async () => {
    let freeMb = 100;
    const disposed: string[] = [];
    const pool = new RenderPool({
      render: { ...DEFAULT_CONFIG.render, concurrency: 2, minFreeMemoryMb: 256 },
      exportJobs: 2,
      memoryProbe: () => memorySnapshot(freeMb),
      createWorker: ({ workerId }) => ({
        dispose: () => {
          disposed.push(workerId);
        },
      }),
    });
    createdPools.push(pool);
    await pool.start();

    expect(pool.isMemoryGuardrailSatisfied()).toBe(false);
    const job = pool.submit({
      id: 'guarded',
      execute: async () => 'ok',
    });

    // blocked: no active work while memory is below the threshold
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pool.stats.activeJobs).toBe(0);
    expect(pool.stats.queuedJobs).toBe(1);

    expect(pool.canUseParallelSegments(PARALLEL_SEGMENT_MIN_FRAMES - 1)).toBe(false);
    expect(pool.canUseParallelSegments(PARALLEL_SEGMENT_MIN_FRAMES)).toBe(false);

    freeMb = 512;
    pool.pump();
    await expect(job).resolves.toBe('ok');
    expect(pool.stats.activeJobs).toBe(0);
    expect(pool.canUseParallelSegments(PARALLEL_SEGMENT_MIN_FRAMES)).toBe(true);
    expect(pool.canUseParallelSegments(PARALLEL_SEGMENT_MIN_FRAMES, { exportJobs: 1 })).toBe(false);

    await pool.stop();
    expect(disposed).toHaveLength(2);
  });

  it('fails the active job when a worker never reconnects and recycles the slot', async () => {
    let nowMs = 1_000;
    const dispose = vi.fn();
    const pool = new RenderPool({
      createWorker: () => ({ dispose }),
      now: () => nowMs,
      wsReconnectGraceMs: 100,
    });
    createdPools.push(pool);
    await pool.start();

    let workerId = '';
    const job = pool.submit({
      id: 'lost-worker',
      execute: async (context) => {
        workerId = context.workerId;
        await new Promise<void>((_, reject) => {
          context.signal.addEventListener('abort', () =>
            reject(
              context.signal.reason instanceof Error ? context.signal.reason : new Error('lost'),
            ),
          );
        });
      },
    });
    await waitFor(() => workerId !== '');

    pool.notifyWorkerDisconnected(workerId, nowMs);
    expect(pool.stats.reconnectingWorkers).toBe(1);
    expect(pool.notifyWorkerReconnected(workerId, nowMs + 50)).toBe(true);
    expect(pool.stats.reconnectingWorkers).toBe(0);

    pool.notifyWorkerDisconnected(workerId, nowMs + 100);
    nowMs += 500;
    pool.sweep(nowMs);
    await expect(job).rejects.toBeInstanceOf(RenderWorkerLostError);
    await waitFor(() => pool.stats.workerCount === 0);
    expect(dispose).toHaveBeenCalled();

    await pool.stop();
  });
});

// ---------------------------------------------------------------------------
// tts/ttsClient — pure helpers + silent fallback
// ---------------------------------------------------------------------------

function silentResult(): TtsAudioResult {
  return {
    audio: new Uint8Array([1, 2, 3]),
    mimeType: 'audio/wav',
    provider: 'none',
    cached: false,
    silent: true,
    fallbackReason: 'tts_disabled',
    characterId: 35,
    emotion: 'neutral',
    caption: '',
    refWav: '',
    unit: 'chara-35',
    pack: 'silent',
    durationSec: 0.5,
  };
}

describe('ttsClient helpers + silent fallback', () => {
  it('sanitizes captions and clamps speed within the timbre lock', () => {
    const raw = ' angry! she shouts. male voice, a. b. c. d. e.';
    const sanitized = sanitizeTtsCaption(raw);
    expect(sanitized.length).toBeLessThanOrEqual(TTS_CAPTION_MAX_CHARS);
    expect(sanitized).not.toMatch(/\bmale\b/i);
    expect(sanitizeTtsCaption(undefined)).toBe('');
    expect(sanitizeTtsCaption('   ')).toBe('');

    expect(clampTtsSpeed(5)).toBe(1.08);
    expect(clampTtsSpeed(0.1)).toBe(0.92);
    expect(clampTtsSpeed(5, { specialScene: true })).toBe(1.18);
    expect(clampTtsSpeed(5, { timbreLockMode: 'off' })).toBe(2);
    expect(clampTtsSpeed(undefined)).toBe(1);
  });

  it('builds provider payloads for both GPT-SoVITS and Irodori', () => {
    const request: TtsSynthesisRequest = {
      text: 'こんにちは',
      lineId: 'b1',
      characterId: 35,
      emotion: 'happy',
      speed: 1,
      voice: { characterId: 35, refWav: '/voices/tomori.wav' },
    };

    const gpt = buildTtsRequestPayload(request, {
      ...DEFAULT_CONFIG.tts,
      provider: 'gpt-sovits',
      baseUrl: 'http://localhost:9880/',
    });
    expect(gpt?.url).toBe('http://localhost:9880/tts');
    expect(gpt?.body['text']).toBe('こんにちは');
    expect(gpt?.body['ref_audio_path']).toBe('/voices/tomori.wav');

    const irodori = buildTtsRequestPayload(request, {
      ...DEFAULT_CONFIG.tts,
      provider: 'irodori',
      baseUrl: 'http://localhost:8080',
    });
    expect(irodori?.url).toBe('http://localhost:8080/v1/audio/speech');
    expect((irodori?.body['irodori'] as Record<string, unknown>)['ref_wav']).toBe(
      '/voices/tomori.wav',
    );

    expect(
      buildTtsRequestPayload(request, { ...DEFAULT_CONFIG.tts, provider: 'none', baseUrl: '' }),
    ).toBeNull();
  });

  it('produces a valid silent WAV whose duration is readable', () => {
    const duration = estimateSpeechDurationSec('hello world');
    expect(duration).toBeGreaterThanOrEqual(0.5);
    expect(duration).toBeLessThanOrEqual(30);

    const wav = createSilentWav(0.75);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(wav.byteLength).toBe(44 + Math.round(0.75 * 48_000) * 2);
    expect(wavDurationSec(wav)).toBeCloseTo(0.75, 5);
    expect(wavDurationSec(new Uint8Array(10))).toBeNull();
    // out-of-range durations are clamped to the silent bounds
    expect(wavDurationSec(createSilentWav(100))).toBeCloseTo(30, 5);
  });

  it('falls back to a silent WAV when TTS is disabled and never throws on HTTP errors', async () => {
    const disabled = new TtsClient({
      config: { ...DEFAULT_CONFIG.tts, provider: 'none', baseUrl: '' },
    });
    const disabledResult = await disabled.synthesize({
      text: 'こんにちは',
      lineId: 'b1',
      characterId: 35,
    });
    expect(disabledResult.silent).toBe(true);
    expect(disabledResult.fallbackReason).toBe('tts_disabled');
    expect(disabledResult.audio.byteLength).toBeGreaterThan(44);
    expect(wavDurationSec(disabledResult.audio)).toBeGreaterThan(0);

    const failingFetch = vi.fn(
      async () => new Response('boom', { status: 500 }),
    ) as unknown as typeof fetch;
    const client = new TtsClient({
      config: { ...DEFAULT_CONFIG.tts, provider: 'gpt-sovits', baseUrl: 'http://localhost:9880' },
      fetchImpl: failingFetch,
      sleep: async () => undefined,
      maxRetries: 0,
    });
    const failed = await client.synthesize({
      text: 'こんにちは',
      lineId: 'b2',
      characterId: 35,
    });
    expect(failed.silent).toBe(true);
    expect(failed.fallbackReason).toMatch(/tts_error/);
    expect(failingFetch).toHaveBeenCalledTimes(1);
    expect(client.effectiveConcurrency).toBeLessThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// tts/ttsPipeline — lookahead, skips, lipSyncMode = 2, telemetry
// ---------------------------------------------------------------------------

interface FakeClientOptions {
  readonly lookahead?: number;
  readonly concurrency?: number;
  readonly delay?: number;
}

class FakeTtsClient implements TtsSynthesisClient {
  readonly config = { ...DEFAULT_CONFIG.tts };
  readonly effectiveConcurrency: number;
  readonly calls: TtsSynthesisRequest[] = [];
  readonly inFlight: { count: number; peak: number } = { count: 0, peak: 0 };
  private readonly delay: number;
  private readonly voice: TtsVoiceProfile = { characterId: 35, refWav: '/voices/tomori.wav' };

  constructor(options: FakeClientOptions = {}) {
    this.effectiveConcurrency = options.concurrency ?? 2;
    this.delay = options.delay ?? 5;
    this.config.lookahead = options.lookahead ?? 2;
  }

  voiceFor(characterId: number, explicit?: TtsVoiceProfile): TtsVoiceProfile | undefined {
    return explicit ?? { ...this.voice, characterId };
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsAudioResult> {
    this.calls.push(request);
    this.inFlight.count += 1;
    this.inFlight.peak = Math.max(this.inFlight.peak, this.inFlight.count);
    await new Promise((resolve) => setTimeout(resolve, this.delay));
    this.inFlight.count -= 1;
    return {
      ...silentResult(),
      characterId: request.characterId,
      emotion: request.emotion ?? 'neutral',
      caption: request.caption ?? '',
      refWav: request.voice?.refWav ?? '',
      unit: `chara-${request.characterId}`,
    };
  }
}

describe('ttsPipeline lookahead + skips', () => {
  it('computes skip reasons for lipSyncMode 2 (monologue), 0, empty and non-verbal text', () => {
    expect(ttsSkipReason({ text: 'こんにちは', lipSyncMode: 2 })).toBe('lip_sync_mode_2_bypass');
    expect(ttsSkipReason({ text: 'こんにちは', lipSyncMode: 0 })).toBe('lip_sync_mode_0');
    expect(ttsSkipReason({ text: '   ', lipSyncMode: 1 })).toBe('empty_text');
    expect(ttsSkipReason({ text: '……！？', lipSyncMode: 1 })).toBe('non_verbal_skip');
    expect(ttsSkipReason({ text: 'こんにちは', lipSyncMode: 1 })).toBeNull();
    expect(ttsSkipReason({ text: 'こんにちは' })).toBeNull();
  });

  it('skips lipSyncMode=2 synthesis entirely while synthesizing mode 1 beats', async () => {
    const client = new FakeTtsClient({ lookahead: 3, concurrency: 2 });
    const beats: TtsPipelineBeat[] = [
      { id: 'b1', text: 'こんにちは', speakerId: 35, lipSyncMode: 1 },
      { id: 'b2', text: '心の声', speakerId: 35, lipSyncMode: 2 },
      { id: 'b3', text: '……', speakerId: 35, lipSyncMode: 1 },
      { id: 'b4', text: 'さようなら', speakerId: 35, lipSyncMode: 1 },
    ];

    const result = await runTtsPipeline(beats, { client });

    // lipSyncMode=2 and non-verbal beats never reach the TTS server
    expect(client.calls.map((call) => call.lineId)).toEqual(['b1', 'b4']);

    const byId = new Map(result.entries.map((entry) => [entry.beatId, entry]));
    expect(byId.get('b1')?.status).toBe('ready');
    expect(byId.get('b2')?.status).toBe('skipped');
    expect(byId.get('b2')?.skipped).toBe(true);
    expect(byId.get('b2')?.skipReason).toBe('lip_sync_mode_2_bypass');
    expect(byId.get('b3')?.status).toBe('skipped');
    expect(byId.get('b3')?.skipReason).toBe('non_verbal_skip');
    expect(byId.get('b4')?.status).toBe('ready');

    expect(result.telemetry.total).toBe(4);
    expect(result.telemetry.ready).toBe(2);
    expect(result.telemetry.skipped).toBe(2);
    expect(result.telemetry.silentFallbacks).toBe(2);

    const line = formatTtsTelemetryLine(result.telemetry.lines[0]!);
    expect(line).toContain('tts beat=b1');
    expect(line).toContain('emo=');
    expect(line).toContain('caption=');
    expect(line).toContain('ref_wav="/voices/tomori.wav"');
  });

  it('starts up to `lookahead` lines ahead without exceeding concurrency', async () => {
    const client = new FakeTtsClient({ lookahead: 3, concurrency: 2, delay: 15 });
    const beats: TtsPipelineBeat[] = Array.from({ length: 6 }, (_, index) => ({
      id: `b${index + 1}`,
      text: `line ${index + 1}`,
      speakerId: 35,
      lipSyncMode: 1 as const,
    }));

    const pipeline = new TtsPipeline(beats, { client });
    expect(pipeline.lookahead).toBe(3);
    expect(pipeline.concurrency).toBe(2);

    const started = pipeline.waitFor('b1');
    await waitFor(() => client.inFlight.count === 2);
    // only 2 requests may run at once
    expect(client.inFlight.peak).toBeLessThanOrEqual(2);
    expect(client.calls.length).toBeLessThanOrEqual(3);
    await started;

    const all = await pipeline.runAll();
    expect(all.entries).toHaveLength(6);
    expect(client.inFlight.peak).toBeLessThanOrEqual(2);
    expect(pipeline.inFlight).toBe(0);
  });

  it('cancels pending entries without throwing', async () => {
    const client = new FakeTtsClient({ lookahead: 1, concurrency: 1, delay: 50 });
    const beats: TtsPipelineBeat[] = [
      { id: 'c1', text: 'one', speakerId: 35, lipSyncMode: 1 },
      { id: 'c2', text: 'two', speakerId: 35, lipSyncMode: 1 },
    ];
    const pipeline = new TtsPipeline(beats, { client });
    pipeline.start();
    pipeline.cancel('user cancelled');

    expect(pipeline.cancellationReason).toBe('user cancelled');
    const snapshot = pipeline.snapshot();
    expect(snapshot.every((entry) => entry.status === 'cancelled')).toBe(true);
  });
});

describe('bangOneshotRegistry (35-char main120_cap7)', () => {
  it('maps Chinese / alias persona names to canonical IDs and attaches emotion captions', () => {
    const reg = createBangOneshotRegistry(
      {
        recipe: 'main120_cap7',
        server_ref_root: '/vol2/1000/Irodori-TTS/models/OneShot/Bang',
        recommended_params: {
          num_steps: 24,
          cfg_scale_speaker: 7,
          cfg_scale_caption: 3,
          cfg_scale_text: 3,
        },
        persona_storage: [
          {
            persona_id: '户山香澄',
            ref_audio_path:
              '/vol2/1000/Irodori-TTS/models/OneShot/Bang/户山香澄/emotion_refs/main.wav',
            num_steps: 24,
          },
          {
            persona_id: 'CHU²（珠手知由）',
            ref_audio_path: '/vol2/1000/Irodori-TTS/models/OneShot/Bang/CHU²/emotion_refs/main.wav',
            num_steps: 24,
          },
        ],
        emotion_storage: [
          {
            persona_id: '户山香澄',
            emotion: '平静',
            caption: '落ち着いた声。',
          },
          {
            persona_id: '户山香澄',
            emotion: '开心',
            caption: '明るく楽しそうに話している。',
          },
        ],
      },
      'D:\\tts',
    );

    expect(reg.recipe).toBe('main120_cap7');
    expect(reg.byCharacterId.size).toBe(2);
    expect(reg.resolveVoice(1, '开心')).toEqual({
      characterId: 1,
      refWav: '/vol2/1000/Irodori-TTS/models/OneShot/Bang/户山香澄/emotion_refs/main.wav',
      caption: '明るく楽しそうに話している。',
      numSteps: 24,
      cfgScaleSpeaker: 7,
      cfgScaleCaption: 3,
      cfgScaleText: 3,
    });
    expect(reg.resolveVoice(1, 'unknown')?.caption).toBe('落ち着いた声。');
    expect(reg.resolveVoice(35)?.refWav).toContain('CHU²');
    expect(reg.byCharacterId.get(1)?.localRefWav).toContain('kasumi');
  });

  it('resolves MyGO 36..40 and Mujica 337..341 by ground-truth names, romaji slugs and given names', async () => {
    const { BANDORI_ROMAJI_BY_ID } = await import('../../src/host/tts/bangOneshotRegistry.js');
    expect(Object.keys(BANDORI_ROMAJI_BY_ID)).toHaveLength(45);
    expect(BANDORI_ROMAJI_BY_ID[36]).toBe('tomori');
    expect(BANDORI_ROMAJI_BY_ID[337]).toBe('uika');
    expect(BANDORI_ROMAJI_BY_ID[341]).toBe('sakiko');

    const reg = createBangOneshotRegistry(
      {
        persona_storage: [
          { persona_id: 'tomori', ref_audio_path: '/refs/x.wav' },
          { persona_id: '高松 灯', ref_audio_path: '/refs/tomori-cn.wav' },
          { persona_id: 'uika', ref_audio_path: '/refs/uika.wav' },
          { persona_id: '三角 初华', ref_audio_path: '/refs/uika-cn.wav' },
          { persona_id: 'Doloris', ref_audio_path: '/refs/doloris.wav' },
          { persona_id: 'Sakiko', ref_audio_path: '/refs/sakiko.wav' },
          { persona_id: '丰川 祥子', ref_audio_path: '/refs/sakiko-cn.wav' },
          { persona_id: 'Umiri', ref_audio_path: '/refs/umiri.wav' },
          { persona_id: 'Nyamu', ref_audio_path: '/refs/nyamu.wav' },
          { persona_id: 'Mutsumi', ref_audio_path: '/refs/mutsumi.wav' },
          { persona_id: 'anon', ref_audio_path: '/refs/anon.wav' },
          { persona_id: 'Rana', ref_audio_path: '/refs/rana.wav' },
          { persona_id: 'Soyo', ref_audio_path: '/refs/soyo.wav' },
          { persona_id: 'Taki', ref_audio_path: '/refs/taki.wav' },
          { persona_id: '不存在角色xyz', ref_audio_path: '/refs/unknown.wav' },
        ],
      },
      '/local/root',
    );

    // Ground truth from characters.ts: 337 = Uika Misumi, 341 = Sakiko Togawa (not shifted!).
    expect(reg.resolveVoice(36)?.refWav).toBe('/refs/tomori-cn.wav');
    expect(reg.resolveVoice(37)?.refWav).toBe('/refs/anon.wav');
    expect(reg.resolveVoice(38)?.refWav).toBe('/refs/rana.wav');
    expect(reg.resolveVoice(39)?.refWav).toBe('/refs/soyo.wav');
    expect(reg.resolveVoice(40)?.refWav).toBe('/refs/taki.wav');
    expect(reg.resolveVoice(337)?.refWav).toBe('/refs/doloris.wav');
    expect(reg.resolveVoice(338)?.refWav).toBe('/refs/mutsumi.wav');
    expect(reg.resolveVoice(339)?.refWav).toBe('/refs/umiri.wav');
    expect(reg.resolveVoice(340)?.refWav).toBe('/refs/nyamu.wav');
    expect(reg.resolveVoice(341)?.refWav).toBe('/refs/sakiko-cn.wav');
    expect(reg.resolveVoice(338)).toBeDefined();

    // 10 distinct characters (all 5 MyGO + all 5 Mujica) even with multiple aliases each.
    expect(reg.loadedCount).toBe(10);
    expect(reg.byCharacterId.size).toBe(10);
    for (const id of [36, 37, 38, 39, 40, 337, 338, 339, 340, 341]) {
      expect(reg.resolveVoice(id), `voice ${id}`).toBeDefined();
    }
    expect(reg.unmatchedPersonaIds).toEqual(['不存在角色xyz']);
    // Local ref path always derived (never dropped for any matched character).
    expect(reg.byCharacterId.get(337)?.localRefWav).toContain('uika');
    expect(reg.byCharacterId.get(341)?.localRefWav).toContain('sakiko');
  });

  it('forwards optional main120_cap7 params into Irodori request payload', () => {
    const payload = buildTtsRequestPayload(
      {
        text: 'キラキラドキドキ！',
        lineId: 's1',
        characterId: 1,
        voice: {
          characterId: 1,
          refWav: '/ref/main.wav',
          caption: '明るく話している。',
          numSteps: 24,
          cfgScaleSpeaker: 7,
          cfgScaleCaption: 3,
          cfgScaleText: 3,
        },
      },
      { ...DEFAULT_CONFIG.tts, provider: 'irodori', baseUrl: 'http://127.0.0.1:9999' },
    );
    expect(payload?.body['irodori']).toMatchObject({
      ref_wav: '/ref/main.wav',
      num_steps: 24,
      cfg_scale_speaker: 7,
      cfg_scale_caption: 3,
      cfg_scale_text: 3,
    });
  });
});
