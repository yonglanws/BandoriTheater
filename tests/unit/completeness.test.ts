/**
 * Completeness & regression tests covering:
 *  - SPA static fallback never shadows `/api/v1/*` GET routes or API 404s
 *  - `/api/v1/story/export-gbp`, `/api/v1/files`, `/api/v1/cleanup`, `/api/v1/cleanup/stats`
 *  - `% 4` width/height patch check on `POST /api/v1/export`
 *  - `exportGbpScenario` -> `importGbpScenario` 19-key round-trip (`00_Muon`, telop, SE)
 *  - `BANDORI_TTS_ONESHOT_CONFIG`, `TtsClient` auth header + cache key completeness
 *  - `reviseBandoriStory` camera-beat ban & repair
 *  - `parseWavEnvelopeFromBuffer` PCM envelope extraction
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_CONFIG,
  applyBandoriEnvironment,
  type BandoriConfig,
} from '../../src/common/configSchema.js';
import {
  GBP_BASE_KEYS,
  exportGbpScenario,
  importGbpScenario,
} from '../../src/common/bandori/gbpImporter.js';
import { STORY_SCRIPT_FORMAT, type StoryScript } from '../../src/common/storySchema.js';
import {
  createCatalogService,
  createHostApiServer,
  type HostApiServer,
} from '../../src/host/api/server.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { parseWavEnvelopeFromBuffer } from '../../src/host/export/adapter.js';
import { TtsClient, buildTtsCacheKey } from '../../src/host/tts/ttsClient.js';

function makeSampleStory(overrides: Partial<StoryScript> = {}): StoryScript {
  return {
    format: STORY_SCRIPT_FORMAT,
    id: 'test-complete-01',
    title: '完整测试剧本',
    language: 'cn',
    meta: {
      bandIds: [45],
      era: 'modern_s3',
      source: 'manual',
      storyType: 0,
      allowEnsembleWide: false,
    },
    appearCharacters: [
      { characterId: 36, costumeType: '036_casual-2023', displayName: '灯', bandId: 45 },
      { characterId: 37, costumeType: '037_casual-2023', displayName: '爱音', bandId: 45 },
    ],
    initial: {
      bgId: 'bg01000',
      bgBundle: 'bg/scenario100',
      bgm: null,
      bgmVolume: 1,
    },
    beats: [
      {
        kind: 'telop',
        id: 't1',
        text: 'RiNG 排练室',
        durationSec: 2.4,
        position: 'top-left',
      },
      {
        kind: 'layout',
        id: 'l1',
        layoutType: 2,
        characterId: 36,
        costumeType: '036_casual-2023',
        sideFrom: 3,
        sideTo: 3,
        sideFromOffsetX: 0,
        sideToOffsetX: 0,
        depthType: 0,
        moveSpeedType: 0,
        delaySec: 0,
        blocking: false,
      },
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: '灯',
        body: '……准备好了。',
        lipSyncMode: 1,
        motions: [
          {
            characterId: 36,
            motionName: 'nnf03',
            expressionName: 'default',
            timingSyncValue: 0,
          },
        ],
        closeWindow: false,
        hideWindowOnStart: false,
        offscreen: false,
      },
    ],
    ...overrides,
  };
}

function makePcmWav(freqHz = 440, durationSec = 0.25, sampleRate = 48_000): Uint8Array {
  const samples = Math.floor(sampleRate * durationSec);
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16_000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return new Uint8Array(buf);
}

describe('host API routing, files, cleanup, and GBP export', () => {
  let tempDir = '';
  let rendererDir = '';
  let outputDir = '';
  let server: HostApiServer;
  let baseUrl = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'bandori-complete-'));
    rendererDir = path.join(tempDir, '.renderer');
    outputDir = path.join(tempDir, '.output');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(rendererDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      path.join(rendererDir, 'index.html'),
      '<!doctype html><html><body>SPA SHELL</body></html>',
      'utf8',
    );
    // Seed one old file, one fresh file, and one dotfile.
    const oldFile = path.join(outputDir, 'old.mp4');
    const newFile = path.join(outputDir, 'fresh.mp4');
    await writeFile(oldFile, Buffer.alloc(1024, 1));
    await writeFile(newFile, Buffer.alloc(2048, 2));
    await writeFile(path.join(outputDir, '.hidden.mp4'), Buffer.alloc(64, 3));
    const oldTime = new Date(Date.now() - 48 * 3_600_000);
    await utimes(oldFile, oldTime, oldTime);

    const config: BandoriConfig = {
      ...DEFAULT_CONFIG,
      server: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0, apiKey: '' },
      export: { ...DEFAULT_CONFIG.export, fileRetentionHours: 24 },
    };

    const catalog = createCatalogService({
      load: async () => ({
        bands: [],
        characters: [],
        outfits: [],
        backgrounds: [],
        bgm: [],
        se: [],
        summary: {
          counts: { bands: 0, characters: 0, outfits: 0, backgrounds: 0, bgm: 0, se: 0, models: 0 },
          regions: [],
          lastSyncedAt: null,
        },
      }),
    });

    server = createHostApiServer({
      config,
      rendererDir,
      outputDir,
      cacheDir: tempDir,
      services: {
        health: () => ({
          status: 'ok',
          version: '0.1.0',
          draining: false,
          activeExports: 0,
          queuedExports: 0,
          pendingExports: 0,
          renderPool: { browsers: 0, busy: 0, concurrency: 1 },
          rustExporter: { available: false, mode: 'none' },
          assets: {
            catalogReady: true,
            cacheDir: 'cache',
            lastSyncedAt: null,
            cubism2SdkPresent: false,
            fontPresent: false,
          },
          llm: { configured: false },
          tts: { provider: 'none', configured: false },
          videoConfig: config.video,
        }),
        catalog,
        story: {
          exportGbp: async (req) => exportGbpScenario(req.story),
        },
      },
    });
    const info = await server.listen(0, '127.0.0.1');
    baseUrl = info.url;
  });

  afterAll(async () => {
    await server?.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('never lets SPA index.html shadow extensionless GET /api/v1/* routes or API 404s', async () => {
    const health = await fetch(`${baseUrl}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toContain('application/json');
    expect((await health.json()) as { status: string }).toMatchObject({ status: 'ok' });

    const jobs = await fetch(`${baseUrl}/api/v1/jobs`);
    expect(jobs.status).toBe(200);
    expect(jobs.headers.get('content-type')).toContain('application/json');

    const missing = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect((await missing.json()) as { code: string }).toMatchObject({ code: 'not_found' });

    const root = await fetch(`${baseUrl}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('SPA SHELL');

    const spaRoute = await fetch(`${baseUrl}/preview/nested`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('SPA SHELL');
  });

  it('rejects non-multiple-of-4 video patch dimensions on POST /api/v1/export', async () => {
    const res = await fetch(`${baseUrl}/api/v1/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story: makeSampleStory(), video: { width: 1922 } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'invalid_request' });
  });

  it('exports a 19-key GBP scenario and round-trips cleanly via importGbpScenario', async () => {
    const story = makeSampleStory();
    const res = await fetch(`${baseUrl}/api/v1/story/export-gbp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { Base: Record<string, unknown> };
    for (const key of GBP_BASE_KEYS) {
      expect(body.Base).toHaveProperty(key);
    }
    expect(body.Base['firstBgm']).toBe('00_Muon');
    const reimported = importGbpScenario(body);
    expect(reimported.story.initial.bgm).toBeNull();
    expect(reimported.story.beats.some((b) => b.kind === 'say' && b.speakerId === 36)).toBe(true);
    expect(reimported.story.beats.some((b) => b.kind === 'effect' && b.effectType === 8)).toBe(
      true,
    );
  });

  it('lists output files (skipping dotfiles), reports cleanup stats, and prunes expired files', async () => {
    const listRes = await fetch(`${baseUrl}/api/v1/files?page=0&pageSize=1`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      files: Array<{ name: string; kind: string }>;
      total: number;
      page: number;
      pageSize: number;
    };
    expect(listBody.total).toBe(2);
    expect(listBody.files).toHaveLength(1);
    expect(listBody.files[0]?.name).toBe('fresh.mp4');

    const statsRes = await fetch(`${baseUrl}/api/v1/cleanup/stats`);
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as {
      files: number;
      bytes: number;
      retentionHours: number;
    };
    expect(stats.files).toBe(2);
    expect(stats.bytes).toBe(3072);
    expect(stats.retentionHours).toBe(24);

    const cleanupRes = await fetch(`${baseUrl}/api/v1/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ retentionHours: 24 }),
    });
    expect(cleanupRes.status).toBe(200);
    const cleanup = (await cleanupRes.json()) as {
      removed: number;
      bytesFreed: number;
      stats: { files: number };
    };
    expect(cleanup.removed).toBe(1);
    expect(cleanup.bytesFreed).toBe(1024);
    expect(cleanup.stats.files).toBe(1);

    const rangeRes = await fetch(`${baseUrl}/api/v1/download/fresh.mp4`, {
      headers: { Range: 'bytes=0-511' },
    });
    expect(rangeRes.status).toBe(206);
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(512);

    const dotRes = await fetch(`${baseUrl}/api/v1/download/.hidden.mp4`);
    expect(dotRes.status).toBe(400);
  });
});

describe('TTS config, auth header, cache key, WAV envelope, and story revision', () => {
  it('maps BANDORI_TTS_ONESHOT_CONFIG into config.tts.oneshotConfigPath', () => {
    const cfg = applyBandoriEnvironment(DEFAULT_CONFIG, {
      BANDORI_TTS_ONESHOT_CONFIG: 'cache/tts/oneshot.json',
    });
    expect(cfg.tts.oneshotConfigPath).toBe('cache/tts/oneshot.json');
  });

  it('sends Authorization Bearer header when tts.apiKey is set and differentiates cache keys', async () => {
    let seenAuth: string | undefined;
    const client = new TtsClient({
      config: {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori',
        baseUrl: 'http://127.0.0.1:9999',
        apiKey: 'secret-tts-key',
      },
      cacheDir: null,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAuth = headers?.['authorization'];
        return new Response(new Uint8Array(makePcmWav(440, 0.2)), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      },
    });
    const res = await client.synthesize({
      lineId: 's1',
      characterId: 36,
      text: '……うん。',
      voice: { characterId: 36, refWav: '/tmp/a.wav', numSteps: 24 },
    });
    expect(res.silent).toBe(false);
    expect(seenAuth).toBe('Bearer secret-tts-key');

    const k1 = buildTtsCacheKey(
      {
        lineId: 's1',
        characterId: 36,
        text: 'hi',
        voice: { characterId: 36, refWav: '/a.wav', numSteps: 24 },
      },
      'irodori',
    );
    const k2 = buildTtsCacheKey(
      {
        lineId: 's1',
        characterId: 36,
        text: 'hi',
        voice: { characterId: 36, refWav: '/a.wav', numSteps: 32 },
      },
      'irodori',
    );
    expect(k1).not.toBe(k2);
  });

  it('extracts normalized RMS envelope and exact duration from PCM WAV', () => {
    const wav = makePcmWav(440, 0.5, 48_000);
    const env = parseWavEnvelopeFromBuffer(wav, 30);
    expect(env.durationSec).toBeCloseTo(0.5, 2);
    expect(env.rms.length).toBeGreaterThanOrEqual(14);
    expect(Math.max(...env.rms)).toBeGreaterThan(0.5);
  });

  it('strips camera beats returned during reviseBandoriStory', async () => {
    const story = makeSampleStory();
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        title: '修改后标题',
        beats: [
          { kind: 'camera', id: 'cam_bad', command: 'Focus', targetCharacterId: 36 },
          ...story.beats,
        ],
      }),
    );
    const revised = await reviseBandoriStory({
      story,
      instruction: '把标题改成修改后标题',
      llm,
    });
    expect(revised.story.title).toBe('修改后标题');
    expect(revised.story.beats.some((b) => b.kind === 'camera')).toBe(false);
  });
});
