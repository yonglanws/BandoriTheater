/**
 * Host HTTP API + SSE unit tests.
 *
 * Exercises the real Express app on an ephemeral loopback port (`listen(0)`):
 *  - `GET /api/v1/health` (schema-valid snapshot + unauthenticated redaction)
 *  - Bearer auth (`401 unauthorized`, `WWW-Authenticate`, SHA-256 timing-safe compare)
 *  - Sliding-window rate limit (`429 rate_limited` + `Retry-After`, window reset)
 *  - SSE frames, `: ping` heartbeat, `Last-Event-ID` replay and terminal close
 *  - `POST /api/v1/export` → `202` + `POST /api/v1/jobs/:id/cancel`
 *  - Path traversal blocking (`resolveContainedFile`, download + static routes)
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  API_ROUTES,
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  ExportAcceptedResponseSchema,
  HealthResponseSchema,
  JobCancelResponseSchema,
  JobStatusSchema,
  STORY_SCRIPT_FORMAT,
  StoryScriptSchema,
  type BandoriConfig,
  type CatalogSummary,
  type HealthResponse,
  type JobStatusDto,
  type StoryScript,
} from '../../src/common/index.js';

import {
  BRIDGE_TOKEN_HEX_LENGTH,
  HOST_API_VERSION,
  RATE_LIMIT_WINDOW_MS,
  createExportJobService,
  createHostApiServer,
  extractBearerToken,
  generateBridgeToken,
  hashToken,
  isSafeRelativePosixPath,
  resolveContainedFile,
  tokensMatch,
  type CatalogService,
  type HostApiServer,
  type HostApiServerOptions,
  type HostApiServices,
  type JobService,
  type RenderJobLike,
  type RenderPoolLike,
} from '../../src/host/api/server.js';

import {
  JobEventStream,
  createSseHub,
  formatSseEvent,
  formatSseHeartbeat,
  parseLastEventId,
  type SseSink,
} from '../../src/host/api/sse.js';

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

let tempRoot = '';
const servers: HostApiServer[] = [];

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'bandori-host-api-'));
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function makeConfig(server: Partial<BandoriConfig['server']> = {}): BandoriConfig {
  return BandoriConfigSchema.parse({ server });
}

const catalogSummary: CatalogSummary = {
  counts: { bands: 0, characters: 0, outfits: 0, backgrounds: 0, bgm: 0, se: 0, models: 0 },
  regions: [],
  lastSyncedAt: null,
};

function createCatalogStub(): CatalogService {
  return {
    summary: () => catalogSummary,
    bands: () => [],
    characters: () => [],
    outfits: () => [],
    backgrounds: () => [],
    bgm: () => [],
    se: () => [],
    model: () => null,
    refresh: async () => ({ started: true, lastSyncedAt: null }),
  };
}

function healthSnapshot(overrides: Partial<HealthResponse> = {}): HealthResponse {
  return {
    status: 'ok',
    version: '',
    draining: false,
    activeExports: 0,
    queuedExports: 0,
    pendingExports: 0,
    renderPool: { browsers: 1, busy: 0, concurrency: 1 },
    rustExporter: { available: false, mode: 'none', version: 'rust-1.2.3' },
    assets: {
      catalogReady: true,
      cacheDir: '/private/cache',
      lastSyncedAt: '2025-01-02T03:04:05.000Z',
      cubism2SdkPresent: true,
      fontPresent: true,
    },
    llm: { configured: true, model: 'private-model' },
    tts: { provider: 'none', configured: false },
    videoConfig: DEFAULT_CONFIG.video,
    ...overrides,
  };
}

function createServices(overrides: Partial<HostApiServices> = {}): HostApiServices {
  return {
    health: () => healthSnapshot(),
    catalog: createCatalogStub(),
    ...overrides,
  };
}

interface StartServerOptions extends Omit<Partial<HostApiServerOptions>, 'config' | 'services'> {
  readonly config?: BandoriConfig;
  readonly services?: HostApiServices;
}

async function startServer(options: StartServerOptions = {}) {
  const { config = makeConfig(), services = createServices(), ...rest } = options;
  const server = createHostApiServer({
    config,
    services,
    rendererDir: null,
    cacheDir: null,
    outputDir: null,
    ...rest,
  });
  servers.push(server);
  const info = await server.listen(0, '127.0.0.1');
  return { server, info, baseUrl: info.url };
}

function makeStory(): StoryScript {
  return StoryScriptSchema.parse({
    format: STORY_SCRIPT_FORMAT,
    id: 'api-test-story',
    title: 'API test story',
    meta: {},
    appearCharacters: [{ characterId: 35, costumeType: '035_casual-2023' }],
    initial: { bgId: 'bg01000', bgBundle: 'bg/scenario100' },
    beats: [
      {
        kind: 'say',
        id: 'b1',
        speakerId: 35,
        displayName: '高松燈',
        body: 'こんにちは。',
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe('host API health', () => {
  it('serves a schema-valid health snapshot and reports draining', async () => {
    const { baseUrl } = await startServer();
    const response = await fetch(`${baseUrl}${API_ROUTES.health}`);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const parsed = HealthResponseSchema.parse(body);

    expect(parsed.status).toBe('ok');
    expect(parsed.draining).toBe(false);
    expect(parsed.version).toBe(HOST_API_VERSION);
    expect(parsed.assets.cacheDir).toBe('/private/cache');
    expect(parsed.llm.model).toBe('private-model');
  });

  it('redacts health details for unauthenticated callers when an API key is configured', async () => {
    const { server, baseUrl } = await startServer({
      config: makeConfig({ apiKey: 'top-secret' }),
    });

    const anonymous = await fetch(`${baseUrl}${API_ROUTES.health}`);
    expect(anonymous.status).toBe(200);
    const redacted = HealthResponseSchema.parse(await anonymous.json());
    expect(redacted.status).toBe('ok');
    expect(redacted.assets.catalogReady).toBe(true);
    expect(redacted.assets.cacheDir).toBe('');
    expect(redacted.assets.lastSyncedAt).toBeNull();
    expect(redacted.assets.cubism2SdkPresent).toBe(false);
    expect(redacted.assets.fontPresent).toBe(false);
    expect(redacted.llm).toEqual({ configured: true });
    expect(redacted.rustExporter).toEqual({ available: false, mode: 'none' });

    const authorized = await fetch(`${baseUrl}${API_ROUTES.health}`, {
      headers: { authorization: 'Bearer top-secret' },
    });
    expect(authorized.status).toBe(200);
    const full = HealthResponseSchema.parse(await authorized.json());
    expect(full.assets.cacheDir).toBe('/private/cache');
    expect(full.llm.model).toBe('private-model');
    expect(full.rustExporter.version).toBe('rust-1.2.3');

    server.beginDrain();
    expect(server.draining).toBe(true);
    const draining = await fetch(`${baseUrl}${API_ROUTES.health}`, {
      headers: { authorization: 'Bearer top-secret' },
    });
    const drainingBody = HealthResponseSchema.parse(await draining.json());
    expect(drainingBody.status).toBe('draining');
    expect(drainingBody.draining).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Bearer auth
// ---------------------------------------------------------------------------

describe('host API Bearer auth', () => {
  it('parses Bearer headers and compares tokens in constant time', () => {
    expect(extractBearerToken('Bearer abc123')).toBe('abc123');
    expect(extractBearerToken('bearer   abc123  ')).toBe('abc123');
    expect(extractBearerToken('Basic abc123')).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Bearer ')).toBeNull();

    const token = generateBridgeToken();
    expect(token).toMatch(new RegExp(`^[0-9a-f]{${BRIDGE_TOKEN_HEX_LENGTH}}$`));
    expect(hashToken(token)).toHaveLength(32);
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch(token, `${token}0`)).toBe(false);
    expect(tokensMatch('', '')).toBe(false);
  });

  it('rejects missing or wrong tokens with 401 and accepts the configured key', async () => {
    const { baseUrl } = await startServer({ config: makeConfig({ apiKey: 'top-secret' }) });

    const missing = await fetch(`${baseUrl}${API_ROUTES.catalogSummary}`);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');
    expect(await missing.json()).toMatchObject({
      code: 'unauthorized',
      error: 'Missing or invalid Bearer token',
    });

    const wrong = await fetch(`${baseUrl}${API_ROUTES.catalogSummary}`, {
      headers: { authorization: 'Bearer not-the-key' },
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`${baseUrl}${API_ROUTES.catalogSummary}`, {
      headers: { authorization: 'Bearer top-secret' },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(catalogSummary);
  });
});

// ---------------------------------------------------------------------------
// Rate limit
// ---------------------------------------------------------------------------

describe('host API rate limit', () => {
  it('returns 429 rate_limited with Retry-After and resets after the window', async () => {
    let nowMs = 1_000_000;
    let submitted = 0;
    const jobs: JobService = {
      submit: async () => {
        submitted += 1;
        return { jobId: `job-${submitted}`, queuePosition: 0 };
      },
      list: () => [],
      get: () => null,
      cancel: () => null,
    };

    const { baseUrl } = await startServer({
      config: makeConfig({ rateLimitMax: 2 }),
      now: () => nowMs,
      services: createServices({ jobs }),
    });

    const postExport = () =>
      fetch(`${baseUrl}${API_ROUTES.export}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ story: makeStory() }),
      });

    const first = await postExport();
    expect(first.status).toBe(202);
    expect(first.headers.get('x-ratelimit-limit')).toBe('2');
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1');

    const second = await postExport();
    expect(second.status).toBe(202);
    expect(second.headers.get('x-ratelimit-remaining')).toBe('0');

    const limited = await postExport();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await limited.json()).toMatchObject({
      code: 'rate_limited',
      error: 'Rate limit exceeded',
      retryAfterSec: 60,
    });

    nowMs += RATE_LIMIT_WINDOW_MS + 1;
    const afterWindow = await postExport();
    expect(afterWindow.status).toBe(202);
    expect(submitted).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// SSE events + heartbeat/replay
// ---------------------------------------------------------------------------

describe('host API SSE', () => {
  it('streams events, sends : ping heartbeats and replays from Last-Event-ID', async () => {
    const stream = new JobEventStream('job-sse', { heartbeatMs: 5, replayBufferSize: 2 });
    const queued = stream.publish('queued', { jobId: 'job-sse', queuePosition: 0 });
    const phase = stream.publish('phase', { jobId: 'job-sse', phase: 'rendering' });
    expect([queued.id, phase.id]).toEqual([0, 1]);
    expect(stream.eventCount).toBe(2);
    expect(stream.lastEventId).toBe(1);

    const writes: string[] = [];
    let ended = 0;
    let onClose: (() => void) | undefined;
    const sink: SseSink = {
      write: (chunk) => {
        writes.push(chunk);
      },
      end: () => {
        ended += 1;
      },
      on: (event, listener) => {
        if (event === 'close') onClose = listener;
      },
    };

    const unsubscribe = stream.subscribe(sink, { lastEventId: 0, heartbeatMs: 5 });
    expect(stream.subscriberCount).toBe(1);
    expect(writes[0]).toBe(formatSseEvent(phase));

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(writes).toContain(formatSseHeartbeat());

    stream.publish('progress', { jobId: 'job-sse', progress: 0.5 });
    expect(writes.some((frame) => frame.includes('event: progress'))).toBe(true);

    onClose?.();
    unsubscribe();
    expect(stream.subscriberCount).toBe(0);
    expect(ended).toBe(0);

    // The ring buffer keeps only the last 2 events (ids 1 and 2).
    expect(stream.replay(null).map((record) => record.id)).toEqual([1, 2]);
    expect(stream.replay(1).map((record) => record.id)).toEqual([2]);

    stream.publish('completed', { jobId: 'job-sse' });
    expect(stream.isTerminal).toBe(true);
    expect(stream.replay(null).map((record) => record.id)).toEqual([2, 3]);

    const terminalWrites: string[] = [];
    let terminalEnded = 0;
    const terminalSink: SseSink = {
      write: (chunk) => {
        terminalWrites.push(chunk);
      },
      end: () => {
        terminalEnded += 1;
      },
      on: () => undefined,
    };
    stream.subscribe(terminalSink, { lastEventId: 2 });
    expect(terminalWrites.join('')).toContain('id: 3\nevent: completed');
    expect(terminalEnded).toBe(1);

    expect(parseLastEventId('12')).toBe(12);
    expect(parseLastEventId('-1')).toBeNull();
    expect(parseLastEventId('nope')).toBeNull();
    expect(parseLastEventId(null)).toBeNull();
  });

  it('replays buffered events over HTTP and closes terminal streams', async () => {
    const sse = createSseHub();
    const completedJob: JobStatusDto = {
      jobId: 'job-done',
      status: 'completed',
      phase: 'completed',
      progress: 1,
      frame: 120,
      totalFrames: 120,
      elapsedSec: 1.5,
      outputFile: 'output/job-done.mp4',
      downloadUrl: '/api/v1/download/job-done.mp4',
    };
    sse.publish('job-done', 'queued', { jobId: 'job-done', queuePosition: 0 });
    sse.publish('job-done', 'progress', {
      jobId: 'job-done',
      progress: 0.5,
      frame: 60,
      totalFrames: 120,
      elapsedSec: 0.5,
    });
    sse.publish('job-done', 'completed', {
      jobId: 'job-done',
      outputFile: 'output/job-done.mp4',
      downloadUrl: '/api/v1/download/job-done.mp4',
      elapsedSec: 1.5,
      totalFrames: 120,
    });

    const restartedJob: JobStatusDto = {
      jobId: 'job-restarted',
      status: 'failed',
      phase: 'failed',
      progress: 0,
      frame: 0,
      totalFrames: 0,
      elapsedSec: 0,
      error: 'boom',
    };
    const jobs: JobService = {
      submit: async () => {
        throw new Error('not used');
      },
      list: () => [],
      get: (jobId) =>
        jobId === 'job-done' ? completedJob : jobId === 'job-restarted' ? restartedJob : null,
      cancel: () => null,
    };

    const { baseUrl } = await startServer({ services: createServices({ jobs }), sse });

    const response = await fetch(`${baseUrl}${API_ROUTES.jobEvents.replace(':id', 'job-done')}`, {
      headers: { 'last-event-id': '1' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const text = await response.text();
    expect(text).toContain('id: 2\nevent: completed\n');
    expect(text).not.toContain('id: 0\nevent:');
    expect(text).not.toContain('id: 1\nevent:');

    // Terminal job with no buffered events gets one synthetic terminal frame.
    const synthetic = await fetch(
      `${baseUrl}${API_ROUTES.jobEvents.replace(':id', 'job-restarted')}`,
    );
    expect(synthetic.status).toBe(200);
    const syntheticText = await synthetic.text();
    expect(syntheticText).toContain('id: 0\nevent: failed\n');
    expect(syntheticText).toContain('"error":"boom"');

    const missing = await fetch(`${baseUrl}${API_ROUTES.jobEvents.replace(':id', 'unknown')}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'not_found' });
  });
});

// ---------------------------------------------------------------------------
// Export 202 + cancel
// ---------------------------------------------------------------------------

describe('host API export + cancel', () => {
  it('accepts an export with 202, exposes status, and cancels queued jobs', async () => {
    const submitted: string[] = [];
    const cancelled: Array<{ jobId: string; reason: string | undefined }> = [];
    const pending = new Map<string, RenderJobLike<unknown>>();
    const pool: RenderPoolLike = {
      submit<T>(job: RenderJobLike<T>): Promise<T> {
        submitted.push(job.id);
        pending.set(job.id, job as RenderJobLike<unknown>);
        return new Promise<T>(() => undefined);
      },
      cancel: (jobId, reason) => {
        cancelled.push({ jobId, reason });
        return true;
      },
      stats: { concurrency: 1, activeJobs: 0, queuedJobs: 0 },
    };

    const sse = createSseHub();
    const manager = createExportJobService({
      pool,
      sse,
      execute: async () => ({ outputFile: 'output/job-api-1.mp4' }),
      makeJobId: () => 'job-api-1',
    });

    const { baseUrl } = await startServer({
      services: createServices({ jobs: manager }),
      sse,
    });

    const accepted = await fetch(`${baseUrl}${API_ROUTES.export}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story: makeStory() }),
    });
    expect(accepted.status).toBe(202);
    const acceptedBody = ExportAcceptedResponseSchema.parse(await accepted.json());
    expect(acceptedBody).toEqual({
      jobId: 'job-api-1',
      status: 'queued',
      statusUrl: '/api/v1/jobs/job-api-1',
      eventsUrl: '/api/v1/jobs/job-api-1/events',
      cancelUrl: '/api/v1/jobs/job-api-1/cancel',
    });
    expect(submitted).toEqual(['job-api-1']);
    expect(pending.has('job-api-1')).toBe(true);

    const status = await fetch(`${baseUrl}${API_ROUTES.job.replace(':id', 'job-api-1')}`);
    expect(status.status).toBe(200);
    expect(JobStatusSchema.parse(await status.json())).toMatchObject({
      jobId: 'job-api-1',
      status: 'queued',
      progress: 0,
    });

    const list = await fetch(`${baseUrl}${API_ROUTES.jobs}`);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ activeCount: 0, queuedCount: 1 });

    const cancelResponse = await fetch(
      `${baseUrl}${API_ROUTES.jobCancel.replace(':id', 'job-api-1')}`,
      { method: 'POST' },
    );
    expect(cancelResponse.status).toBe(200);
    const cancelBody = JobCancelResponseSchema.parse(await cancelResponse.json());
    expect(cancelBody).toEqual({
      jobId: 'job-api-1',
      cancelled: true,
      status: 'cancelled',
    });
    expect(cancelled).toEqual([{ jobId: 'job-api-1', reason: 'cancelled by API client' }]);

    const afterCancel = await fetch(`${baseUrl}${API_ROUTES.job.replace(':id', 'job-api-1')}`);
    expect(await afterCancel.json()).toMatchObject({
      jobId: 'job-api-1',
      status: 'cancelled',
      phase: 'cancelled',
    });
    expect(sse.replay('job-api-1').map((record) => record.event)).toEqual(['queued', 'cancelled']);
    expect(sse.replay('job-api-1')[1]?.data).toMatchObject({
      jobId: 'job-api-1',
      reason: 'cancelled by API client',
    });

    const unknownCancel = await fetch(
      `${baseUrl}${API_ROUTES.jobCancel.replace(':id', 'missing-job')}`,
      { method: 'POST' },
    );
    expect(unknownCancel.status).toBe(404);
    expect(await unknownCancel.json()).toMatchObject({ code: 'not_found' });
  });
});

// ---------------------------------------------------------------------------
// Traversal blocking
// ---------------------------------------------------------------------------

describe('host API traversal blocking', () => {
  it('validates relative POSIX paths and resolves contained files with realpath', async () => {
    expect(isSafeRelativePosixPath('clips/out.mp4')).toBe(true);
    expect(isSafeRelativePosixPath('nested\\file.mp4')).toBe(true);
    expect(isSafeRelativePosixPath('../secret.txt')).toBe(false);
    expect(isSafeRelativePosixPath('a/../../b')).toBe(false);
    expect(isSafeRelativePosixPath('/etc/passwd')).toBe(false);
    expect(isSafeRelativePosixPath('C:\\Windows\\win.ini')).toBe(false);
    expect(isSafeRelativePosixPath('a//b')).toBe(false);
    expect(isSafeRelativePosixPath('a/\0b')).toBe(false);

    const root = path.join(tempRoot, 'contained');
    await mkdir(path.join(root, 'nested'), { recursive: true });
    await writeFile(path.join(root, 'nested', 'ok.mp4'), 'video-data', 'utf8');
    await writeFile(path.join(tempRoot, 'secret.txt'), 'top-secret', 'utf8');

    const resolved = await resolveContainedFile(root, 'nested/ok.mp4');
    expect(resolved).toBe(await realpath(path.join(root, 'nested', 'ok.mp4')));
    expect(await resolveContainedFile(root, '../secret.txt')).toBeNull();
    expect(await resolveContainedFile(root, 'nested/../../secret.txt')).toBeNull();
    expect(await resolveContainedFile(root, '/etc/passwd')).toBeNull();
    expect(await resolveContainedFile(root, 'nested')).toBeNull();
    expect(await resolveContainedFile(root, 'missing.mp4')).toBeNull();
  });

  it('blocks traversal on download and static routes while serving safe files', async () => {
    const outputDir = path.join(tempRoot, 'outputs');
    const cacheDir = path.join(tempRoot, 'cache');
    await mkdir(path.join(cacheDir, 'assets'), { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'inside.mp4'), 'video-data', 'utf8');
    await writeFile(path.join(tempRoot, 'secret.txt'), 'top-secret', 'utf8');

    const { baseUrl } = await startServer({ outputDir, cacheDir });

    const ok = await fetch(`${baseUrl}${API_ROUTES.download.replace(':filename', 'inside.mp4')}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('video-data');

    const encodedTraversal = await fetch(
      `${baseUrl}${API_ROUTES.download.replace(':filename', '..%2Fsecret.txt')}`,
    );
    expect(encodedTraversal.status).toBe(400);
    expect(await encodedTraversal.json()).toMatchObject({
      code: 'invalid_request',
      error: 'Invalid filename',
    });

    const backslashTraversal = await fetch(
      `${baseUrl}${API_ROUTES.download.replace(':filename', '%2e%2e%5csecret.txt')}`,
    );
    expect(backslashTraversal.status).toBe(400);

    const unknown = await fetch(
      `${baseUrl}${API_ROUTES.download.replace(':filename', 'missing.mp4')}`,
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: 'not_found' });

    const staticTraversal = await fetch(`${baseUrl}/cache/assets/..%2Fsecret.txt`);
    expect(staticTraversal.status).toBe(400);
    expect(await staticTraversal.json()).toMatchObject({
      code: 'invalid_request',
      error: 'Unsafe path',
    });
  });
});
