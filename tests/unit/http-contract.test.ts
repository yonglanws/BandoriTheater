import { createServer, request, type Server, type ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import {
  API_ROUTES,
  HealthResponseSchema,
  StoryValidateResponseSchema,
  type HealthResponse,
} from '../../src/common/apiSchema.js';
import { DEFAULT_CONFIG, type BandoriConfig } from '../../src/common/configSchema.js';
import { parseStoryScript } from '../../src/common/storySchema.js';
import { LlmClient } from '../../src/host/ai/llmClient.js';
import {
  createHostApiServer,
  redactHealth,
  type CatalogService,
  type HostApiServer,
  type StoryRequestContext,
} from '../../src/host/api/server.js';
import { buildStoryService } from '../../src/host/main.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const tempDirs: string[] = [];
const apiServers: HostApiServer[] = [];
const llmServers: Server[] = [];
const openFakeResponses = new Set<ServerResponse>();

afterEach(async () => {
  for (const res of openFakeResponses) {
    try {
      res.destroy();
    } catch {
      // ignore
    }
  }
  openFakeResponses.clear();
  while (apiServers.length > 0) {
    const s = apiServers.pop()!;
    await s.close().catch(() => undefined);
  }
  while (llmServers.length > 0) {
    const s = llmServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeConfig(overrides: Partial<BandoriConfig['server']> = {}): BandoriConfig {
  return {
    ...DEFAULT_CONFIG,
    server: {
      ...DEFAULT_CONFIG.server,
      host: '127.0.0.1',
      port: 0,
      apiKey: '',
      rateLimitMax: 1000,
      ...overrides,
    },
  };
}

function healthSnapshot(): HealthResponse {
  return HealthResponseSchema.parse({
    status: 'ok',
    version: '1.0.0-test',
    draining: false,
    activeExports: 0,
    queuedExports: 0,
    pendingExports: 0,
    renderPool: { browsers: 0, busy: 0, concurrency: 1 },
    rustExporter: { available: false, mode: 'none' },
    assets: {
      catalogReady: true,
      cacheDir: '/private/cache',
      lastSyncedAt: null,
      cubism2SdkPresent: true,
      fontPresent: true,
    },
    llm: { configured: true, model: 'model-staged' },
    tts: { provider: 'none', configured: false },
    videoConfig: DEFAULT_CONFIG.video,
  });
}

function baseStory() {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'base-story',
    title: 'Base Story',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: [
      {
        kind: 'layout',
        id: 'l1',
        layoutType: 2,
        characterId: 36,
        costumeType: '036_casual-2023',
        sideFrom: 4,
        sideTo: 4,
      },
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: '灯',
        body: '今天也来练习吧。',
        lipSyncMode: 1,
        motions: [{ characterId: 36, motionName: 'nnf01', expressionName: 'default' }],
      },
      {
        kind: 'say',
        id: 's2',
        speakerId: 36,
        displayName: '灯',
        body: '嗯，一起加油吧。',
        lipSyncMode: 1,
        motions: [{ characterId: 36, motionName: 'nnf02', expressionName: 'default' }],
      },
    ],
  });
}

function stubCatalog(): CatalogService {
  const summary = {
    counts: { bands: 0, characters: 0, outfits: 1, backgrounds: 1, bgm: 0, se: 0, models: 0 },
    regions: ['cn'],
    lastSyncedAt: null,
  };
  return {
    summary: () => summary,
    bands: () => [],
    characters: () => [],
    outfits: () => [{ characterId: 36, bundleKey: '036_casual-2023' }],
    backgrounds: () => [{ bgId: 'bg00053' }],
    bgm: () => [],
    se: () => [],
    model: () => null,
    refresh: async () => ({ started: false, lastSyncedAt: null }),
  } as unknown as CatalogService;
}

async function startApi(
  config: BandoriConfig,
  services: Parameters<typeof createHostApiServer>[0]['services'],
): Promise<string> {
  const server = createHostApiServer({
    config,
    services,
    rendererDir: null,
    cacheDir: null,
    outputDir: null,
    logger: { info() {}, warn() {}, error() {} },
  });
  apiServers.push(server);
  const info = await server.listen(0, '127.0.0.1');
  return info.url;
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

describe('HTTP health authentication flag and disconnect abort propagation', () => {
  it('marks health authenticated true/false explicitly alongside redaction', async () => {
    expect(redactHealth(healthSnapshot()).authenticated).toBe(false);

    const config = makeConfig({ apiKey: 'secret-token' });
    const baseUrl = await startApi(config, {
      health: () => healthSnapshot(),
      catalog: stubCatalog(),
    });
    const anon = await fetch(`${baseUrl}${API_ROUTES.health}`);
    expect(anon.status).toBe(200);
    const anonBody = HealthResponseSchema.parse(await anon.json());
    expect(anonBody.authenticated).toBe(false);
    expect(anonBody.assets.cacheDir).toBe('');

    const auth = await fetch(`${baseUrl}${API_ROUTES.health}`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    const authBody = HealthResponseSchema.parse(await auth.json());
    expect(authBody.authenticated).toBe(true);
    expect(authBody.assets.cacheDir).toBe('/private/cache');
  });

  it('passes a signal that stays un-aborted on normal completion and aborts on socket disconnect', async () => {
    const contexts: Array<StoryRequestContext | undefined> = [];
    let normalAbortedAfterClose = false;
    const storyGenResponse = { story: baseStory(), diagnostics: [], ragHits: [] };

    const config = makeConfig();
    const baseUrl = await startApi(config, {
      health: () => healthSnapshot(),
      catalog: stubCatalog(),
      story: {
        async generate(req, context) {
          contexts.push(context);
          if (req.prompt.includes('HANG_UNTIL_DISCONNECT')) {
            return await new Promise<never>((_resolve, reject) => {
              const signal = context?.signal;
              if (signal === undefined) {
                setTimeout(() => reject(new Error('no signal passed to generate')), 1500);
                return;
              }
              signal.addEventListener(
                'abort',
                () => reject(signal.reason ?? new Error('aborted')),
                {
                  once: true,
                },
              );
            });
          }
          await new Promise((r) => setTimeout(r, 30));
          const captured = context?.signal;
          setTimeout(() => {
            if (captured?.aborted) normalAbortedAfterClose = true;
          }, 50);
          return storyGenResponse;
        },
        async revise(_req, context) {
          contexts.push(context);
          return await new Promise<never>((_resolve, reject) => {
            const signal = context?.signal;
            if (signal === undefined) {
              setTimeout(() => reject(new Error('no signal passed to revise')), 1500);
              return;
            }
            signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
              once: true,
            });
          });
        },
      },
    });

    const normal = await fetch(`${baseUrl}/api/v1/story/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'normal prompt' }),
    });
    expect(normal.status).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(contexts[0]).toBeDefined();
    expect(contexts[0]?.signal).toBeDefined();
    expect(contexts[0]?.signal?.aborted).toBe(false);
    expect(normalAbortedAfterClose).toBe(false);

    // Abort an in-flight generate via client disconnect.
    await new Promise<void>((resolve) => {
      const req = request(
        `${baseUrl}/api/v1/story/generate`,
        { method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
        },
      );
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.end(JSON.stringify({ prompt: 'HANG_UNTIL_DISCONNECT' }));
      setTimeout(() => req.destroy(), 100);
    });
    expect(await waitFor(() => contexts.length >= 2, 1500)).toBe(true);
    expect(contexts[1]).toBeDefined();
    expect(contexts[1]?.signal).toBeDefined();
    expect(await waitFor(() => contexts[1]?.signal?.aborted === true, 1500)).toBe(true);

    // Abort an in-flight revise via client disconnect.
    await new Promise<void>((resolve) => {
      const req = request(
        `${baseUrl}/api/v1/story/revise`,
        { method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
        },
      );
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.end(JSON.stringify({ story: baseStory(), instruction: 'shorten' }));
      setTimeout(() => req.destroy(), 100);
    });
    expect(await waitFor(() => contexts.length >= 3, 1500)).toBe(true);
    expect(contexts[2]?.signal).toBeDefined();
    expect(await waitFor(() => contexts[2]?.signal?.aborted === true, 1500)).toBe(true);
  });
});

describe('Real StoryService HTTP integration (mode, targetDurationSec, signal, validate contract)', () => {
  async function bootRealService() {
    const rootDir = path.join(REPO_ROOT, 'cache');
    await fs.mkdir(rootDir, { recursive: true });
    const tempDir = await fs.mkdtemp(path.join(rootDir, 'http-contract-'));
    tempDirs.push(tempDir);

    const calls: Array<{ model: string; text: string }> = [];
    const singlePayload = { ...baseStory(), id: 'single-mode-story', title: 'Single Mode Story' };
    let upstreamClosed = 0;

    const llmServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => {
        raw += c.toString('utf8');
      });
      req.on('end', () => {
        let body: { model?: string; messages?: Array<{ content?: string }> };
        try {
          body = JSON.parse(raw) as typeof body;
        } catch {
          res.writeHead(400);
          res.end('{}');
          return;
        }
        const text = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
        const model = body.model ?? '';
        calls.push({ model, text });

        if (text.includes('HANG_UNTIL_DISCONNECT')) {
          openFakeResponses.add(res);
          res.on('close', () => {
            upstreamClosed += 1;
            openFakeResponses.delete(res);
          });
          return;
        }

        if (model !== 'model-single' && model !== 'model-revise') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: `unexpected model ${model}`, type: 'invalid_request_error' },
            }),
          );
          return;
        }

        const payload =
          model === 'model-single'
            ? singlePayload
            : { ...baseStory(), id: 'revised-story-id', title: 'Revised Story' };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1,
            model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: JSON.stringify(payload) },
              },
            ],
          }),
        );
      });
    });
    llmServers.push(llmServer);
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = llmServer.address();
    if (addr === null || typeof addr === 'string') throw new Error('fake LLM bind failed');
    const llmBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const llm = new LlmClient({
      baseUrl: llmBaseUrl,
      model: 'model-staged',
      fallbackModels: [],
      maxRetries: 0,
      timeoutMs: 10_000,
      jsonMode: 'off',
      stageModels: { single: 'model-single', revise: 'model-revise' },
    });

    const storiesDir = path.join(tempDir, 'stories');
    const storyService = buildStoryService(
      stubCatalog(),
      llm,
      null,
      undefined,
      undefined,
      { info() {}, warn() {}, error() {} },
      storiesDir,
      null,
      [],
      { pipeline: 'staged', cacheRoot: tempDir },
    );
    const baseUrl = await startApi(makeConfig(), {
      health: () => healthSnapshot(),
      catalog: stubCatalog(),
      story: storyService,
    });
    return { baseUrl, calls, getUpstreamClosed: () => upstreamClosed, storyService };
  }

  it('honours request.mode single over ai.pipeline staged and forwards targetDurationSec', async () => {
    const { baseUrl, calls } = await bootRealService();
    const res = await fetch(`${baseUrl}/api/v1/story/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '高松灯在 RiNG 练习写词',
        mode: 'single',
        targetDurationSec: 45,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { story: { id: string; title: string } };
    expect(body.story.title).toBe('Single Mode Story');
    expect(calls.some((c) => c.model === 'model-single')).toBe(true);
    expect(calls.every((c) => c.model === 'model-single')).toBe(true);
    expect(calls.some((c) => c.text.includes('~45 seconds'))).toBe(true);
  });

  it('aborts real LLM HTTP transport on client disconnect and skips rememberStory for generate/revise', async () => {
    const { baseUrl, calls, getUpstreamClosed, storyService } = await bootRealService();
    const startClosed = getUpstreamClosed();

    await new Promise<void>((resolve) => {
      const req = request(
        `${baseUrl}/api/v1/story/generate`,
        { method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
        },
      );
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.end(JSON.stringify({ prompt: 'HANG_UNTIL_DISCONNECT 高松灯', mode: 'single' }));
      setTimeout(() => req.destroy(), 200);
    });

    expect(await waitFor(() => getUpstreamClosed() > startClosed, 2500)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(await storyService.get!('hanging-story-id')).toBeNull();

    // Also revise: abort during LLM call -> revised story never cached/persisted.
    const beforeReviseClosed = getUpstreamClosed();
    await new Promise<void>((resolve) => {
      const req = request(
        `${baseUrl}/api/v1/story/revise`,
        { method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
        },
      );
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.end(JSON.stringify({ story: baseStory(), instruction: 'HANG_UNTIL_DISCONNECT 精简' }));
      setTimeout(() => req.destroy(), 200);
    });
    expect(await waitFor(() => getUpstreamClosed() > beforeReviseClosed, 2500)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(await storyService.get!('revised-story-id')).toBeNull();
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it('returns original diagnostics plus repairedDiagnostics and repairedStory on /story/validate', async () => {
    const { baseUrl } = await bootRealService();
    const broken = { ...baseStory(), initial: { ...baseStory().initial, bgId: 'bg99999' } };
    const res = await fetch(`${baseUrl}/api/v1/story/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story: broken }),
    });
    expect(res.status).toBe(200);
    const parsed = StoryValidateResponseSchema.parse(await res.json());
    expect(parsed.valid).toBe(true);
    expect(parsed.repairedStory?.initial.bgId).toBe('bg00053');
    // Original diagnostics are preserved so callers can explain WHY repair happened.
    expect(
      parsed.diagnostics.some((d) => d.code === 'VALID_ASSETS' && d.severity === 'ERROR'),
    ).toBe(true);
    expect(parsed.repairedDiagnostics).toBeDefined();
    expect((parsed.repairedDiagnostics ?? []).filter((d) => d.severity === 'ERROR')).toHaveLength(
      0,
    );

    // Clean input -> valid true without requiring repairedStory.
    const clean = await fetch(`${baseUrl}/api/v1/story/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story: baseStory() }),
    });
    const cleanParsed = StoryValidateResponseSchema.parse(await clean.json());
    expect(cleanParsed.valid).toBe(true);
  });
});

describe('SPA static fallback vs unknown /api routes', () => {
  it('never serves index.html for unknown /api/* paths while keeping SPA routes working', async () => {
    const dir = await fs.mkdtemp(path.join(REPO_ROOT, 'cache', 'spa-test-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'index.html'), '<html><body>SPA INDEX</body></html>', 'utf8');
    const server = createHostApiServer({
      config: makeConfig(),
      services: { health: () => healthSnapshot(), catalog: stubCatalog() },
      rendererDir: dir,
      cacheDir: null,
      outputDir: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    apiServers.push(server);
    const info = await server.listen(0, '127.0.0.1');

    const root = await fetch(`${info.url}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('SPA INDEX');
    const spaPage = await fetch(`${info.url}/some/spa/page`);
    expect(spaPage.status).toBe(200);
    expect(await spaPage.text()).toContain('SPA INDEX');

    for (const p of ['/api/v1/definitely-missing', '/api/v1/story/nonexistent-subpath']) {
      const res = await fetch(`${info.url}${p}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type') ?? '').toContain('application/json');
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe('not_found');
    }
  });
});
