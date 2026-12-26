import { getEventListeners } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { load as parseYaml } from 'js-yaml';
import {
  BANDORI_ENV_SPECS,
  BandoriConfigSchema,
  PRESET_ENV_VARS,
  applyBandoriEnv,
  type BandoriConfig,
} from '../../src/common/configSchema.js';
import { CONFIG_ENV_VARS } from '../../src/host/config/loader.js';
import {
  BandoriRagRetriever,
  EMBED_CACHE_INDEX,
  EmbeddingClient,
  IncrementalSq8Cache,
  RerankClient,
  RerankError,
  Sq8VectorIndex,
  VECTOR_INDEX_MAGIC,
  computeChunkHash,
  embedChunksIncrementally,
  extractCanonicalEntityTokens,
  resolveCharacterIdsFromHint,
  type BuildRagCliArgs,
  type ResolvedBuildRagOptions,
} from '../../src/host/rag/index.js';
import type { RerankOutput } from '../../src/host/rag/rerankClient.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEMP_ROOT = path.join(REPO_ROOT, 'cache', 'test-rag-hardening');
const createdDirs: string[] = [];

async function makeTempDir(name: string): Promise<string> {
  await fs.mkdir(TEMP_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TEMP_ROOT, `${name}-`));
  createdDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of createdDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  await fs.rmdir(TEMP_ROOT).catch(() => undefined);
});

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function embedResponse(vectors: readonly (readonly number[])[]): Response {
  return jsonResponse({
    data: vectors.map((embedding, index) => ({ index, embedding })),
  });
}

function makeRecordsIndex(entries: readonly { region: string; text: string }[]): Sq8VectorIndex {
  const index = new Sq8VectorIndex(2);
  for (const entry of entries) {
    index.add(
      {
        id: `${entry.region}-${entry.text}`,
        text: entry.text,
        metadata: {
          scenarioId: 'shared-story',
          region: entry.region,
          kind: 'scene',
          sourceKind: 'canon_story',
          characterIds: [36],
          bandIds: [45],
        },
      },
      Float32Array.from([1, 0]),
    );
  }
  return index;
}

describe('RAG incremental cache atomicity and bounded rebuilds', () => {
  it('never misbinds hashes when a legacy sidecar belongs to another generation', async () => {
    const dir = await makeTempDir('torn-pair');
    const model = 'test-embed';
    const a = new IncrementalSq8Cache(model, 2);
    a.set('hash-a', Float32Array.from([1, 0]));
    await a.save(dir);

    const b = new IncrementalSq8Cache(model, 2);
    b.set('hash-b', Float32Array.from([0, 1]));
    await b.save(dir);

    // Simulate the cross-writer crash/interleaving window: B's slab + A's manifest.
    await fs.writeFile(
      path.join(dir, EMBED_CACHE_INDEX),
      JSON.stringify({ magic: VECTOR_INDEX_MAGIC, model, dims: 2, hashes: ['hash-a'] }),
      'utf8',
    );

    const loaded = await IncrementalSq8Cache.load(dir, model, 2);
    expect(loaded).not.toBeNull();
    expect(loaded!.has('hash-a')).toBe(false);
    expect(loaded!.has('hash-b')).toBe(true);
    expect(Array.from(loaded!.getVector('hash-b') ?? [])).toEqual([
      expect.closeTo(0, 5),
      expect.closeTo(1, 5),
    ]);

    // The slab must be self-contained without trusting a separate sidecar file.
    await fs.rm(path.join(dir, EMBED_CACHE_INDEX), { force: true });
    const withoutSidecar = await IncrementalSq8Cache.load(dir, model, 2);
    expect(withoutSidecar?.has('hash-b')).toBe(true);
  });

  it('prunes stale content hashes so repeated edits do not grow the cache forever', async () => {
    const dir = await makeTempDir('compact');
    const client = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'm',
      dimensions: 2,
      retries: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return embedResponse(body.input.map((t) => (t.includes('one') ? [1, 0] : [0, 1])));
      },
    });

    await embedChunksIncrementally({
      chunks: [{ id: 'c1', text: 'version one', metadata: {} }],
      embeddingClient: client,
      cacheDir: dir,
    });
    await embedChunksIncrementally({
      chunks: [{ id: 'c1', text: 'version two', metadata: {} }],
      embeddingClient: client,
      cacheDir: dir,
    });

    const loaded = await IncrementalSq8Cache.load(dir, 'm', 2);
    expect(loaded?.size).toBe(1);
  });

  it('migrates dimensions without re-embedding already computed missing inputs twice', async () => {
    const dir = await makeTempDir('dims');
    const seed = new IncrementalSq8Cache('m', 2);
    seed.set(computeChunkHash('alpha'), Float32Array.from([1, 0]));
    await seed.save(dir);

    const sent: string[] = [];
    const client = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'm',
      dimensions: 0,
      retries: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        sent.push(...body.input);
        return embedResponse(body.input.map((t) => (t === 'alpha' ? [1, 0, 0] : [0, 1, 0])));
      },
    });

    const result = await embedChunksIncrementally({
      chunks: [
        { id: 'a', text: 'alpha', metadata: {} },
        { id: 'b', text: 'beta', metadata: {} },
      ],
      embeddingClient: client,
      cacheDir: dir,
    });

    expect(result.index.dims).toBe(3);
    expect(result.index.scaleAt(0)).toBeGreaterThan(0);
    expect(result.index.scaleAt(1)).toBeGreaterThan(0);
    expect(sent.filter((t) => t === 'alpha')).toHaveLength(1);
    expect(sent.filter((t) => t === 'beta')).toHaveLength(1);
  });

  it('checkpoints completed groups so a later batch failure does not discard paid vectors', async () => {
    const dir = await makeTempDir('checkpoint');
    const makeClient = (fail: boolean): EmbeddingClient =>
      new EmbeddingClient({
        baseUrl: 'http://embed.local/v1',
        model: 'm',
        dimensions: 2,
        retries: 0,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          if (fail && body.input.includes('t4')) {
            return jsonResponse({ error: 'upstream overloaded' }, 500);
          }
          return embedResponse(body.input.map((t) => [1, Number(t.slice(1)) + 1]));
        },
      });
    const chunks = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      text: `t${i}`,
      metadata: {},
    }));

    await expect(
      embedChunksIncrementally({
        chunks,
        embeddingClient: makeClient(true),
        cacheDir: dir,
        batchSize: 2,
        checkpointEvery: 4,
      } as Parameters<typeof embedChunksIncrementally>[0]),
    ).rejects.toThrow();

    const second = await embedChunksIncrementally({
      chunks,
      embeddingClient: makeClient(false),
      cacheDir: dir,
      batchSize: 2,
      checkpointEvery: 4,
    } as Parameters<typeof embedChunksIncrementally>[0]);
    expect(second.stats.reused).toBe(4);
    expect(second.stats.embedded).toBe(2);
  });
});

describe('Embedding and rerank protocol boundaries', () => {
  const invalidEmbeddingCases: Array<{ name: string; body: unknown }> = [
    { name: 'all-zero vector', body: { data: [{ index: 0, embedding: [0, 0] }] } },
    { name: 'empty vector', body: { data: [{ index: 0, embedding: [] }] } },
    {
      name: 'inconsistent vector lengths',
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 1, embedding: [1, 0, 0] },
        ],
      },
    },
    {
      name: 'duplicate indices',
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 0, embedding: [0, 1] },
        ],
      },
    },
    {
      name: 'out-of-range index',
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 7, embedding: [0, 1] },
        ],
      },
    },
    {
      name: 'NaN in vector',
      body: {
        data: [
          { index: 0, embedding: [Number.NaN, 0] },
          { index: 1, embedding: [0, 1] },
        ],
      },
    },
  ];

  for (const tc of invalidEmbeddingCases) {
    it(`rejects ${tc.name} without tripping cooldown or retrying schema errors`, async () => {
      let calls = 0;
      const client = new EmbeddingClient({
        baseUrl: 'http://embed.local/v1',
        model: 'm',
        retries: 1,
        cooldownMs: 60_000,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse(tc.body);
        },
      });
      const input =
        tc.name.includes('inconsistent') ||
        tc.name.includes('duplicate') ||
        tc.name.includes('out-of-range')
          ? ['a', 'b']
          : ['a'];
      await expect(client.embed(input)).rejects.toBeInstanceOf(Error);
      expect(client.available).toBe(true);
      expect(calls).toBe(1);
    });
  }

  it('rejects vectors that mismatch configured dimensions and treats malformed JSON as non-retryable', async () => {
    let dimCalls = 0;
    const wrongDims = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'm',
      dimensions: 3,
      retries: 1,
      cooldownMs: 60_000,
      fetchImpl: async () => {
        dimCalls += 1;
        return embedResponse([[1, 0]]);
      },
    });
    await expect(wrongDims.embed(['a'])).rejects.toThrow(/dimension|Embedding/i);
    expect(wrongDims.available).toBe(true);
    expect(dimCalls).toBe(1);

    let badJsonCalls = 0;
    const badJson = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'm',
      retries: 1,
      cooldownMs: 60_000,
      fetchImpl: async () => {
        badJsonCalls += 1;
        return new Response('not-json', { status: 200 });
      },
    });
    await expect(badJson.embed(['a'])).rejects.toThrow(/JSON|Embedding/i);
    expect(badJson.available).toBe(true);
    expect(badJsonCalls).toBe(1);
  });

  it('does not trip cooldown on transient timeouts, respects Retry-After, and removes sleep abort listeners', async () => {
    vi.useFakeTimers();
    try {
      let timeoutCalls = 0;
      const timeoutClient = new EmbeddingClient({
        baseUrl: 'http://embed.local/v1',
        model: 'm',
        retries: 1,
        timeoutMs: 1000,
        cooldownMs: 60_000,
        fetchImpl: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            timeoutCalls += 1;
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('aborted', 'AbortError')),
              { once: true },
            );
          }),
      });
      const pendingTimeout = timeoutClient.embed(['x']).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2500);
      await pendingTimeout;
      expect(timeoutCalls).toBe(2);
      expect(timeoutClient.available).toBe(true);

      let rateCalls = 0;
      const rateLimited = new EmbeddingClient({
        baseUrl: 'http://embed.local/v1',
        model: 'm',
        retries: 1,
        cooldownMs: 60_000,
        fetchImpl: async () => {
          rateCalls += 1;
          if (rateCalls === 1) {
            return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } });
          }
          return embedResponse([[1, 0]]);
        },
      });
      const ratePromise = rateLimited.embed(['x']);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1500);
      expect(rateCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(700);
      await expect(ratePromise).resolves.toBeDefined();
      expect(rateCalls).toBe(2);

      const controller = new AbortController();
      const failing = new EmbeddingClient({
        baseUrl: 'http://embed.local/v1',
        model: 'm',
        retries: 1,
        cooldownMs: 60_000,
        fetchImpl: async () => new Response('busy', { status: 503 }),
      });
      const failingPromise = failing
        .embed(['x'], { signal: controller.signal })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(500);
      await failingPromise;
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  const badRerankBodies: Array<{ name: string; body: unknown }> = [
    { name: 'empty results', body: { results: [] } },
    {
      name: 'partial coverage',
      body: { results: [{ index: 0, relevance_score: 0.9 }] },
    },
    {
      name: 'duplicate index',
      body: {
        results: [
          { index: 0, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.8 },
        ],
      },
    },
    {
      name: 'out-of-range index',
      body: {
        results: [
          { index: 0, relevance_score: 0.9 },
          { index: 9, relevance_score: 0.8 },
        ],
      },
    },
  ];

  for (const tc of badRerankBodies) {
    it(`rejects rerank ${tc.name} without cooldown`, async () => {
      let calls = 0;
      const client = new RerankClient({
        baseUrl: 'http://rerank.local/v1',
        retries: 1,
        cooldownMs: 60_000,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse(tc.body);
        },
      });
      await expect(
        client.rerank({ query: '香澄', documents: ['a', 'b'], topN: 2 }),
      ).rejects.toBeInstanceOf(RerankError);
      expect(client.available).toBe(true);
      expect(calls).toBe(1);
    });
  }

  it('treats malformed rerank JSON as non-retryable and non-cooldown', async () => {
    let calls = 0;
    const client = new RerankClient({
      baseUrl: 'http://rerank.local/v1',
      retries: 1,
      cooldownMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response('{broken', { status: 200 });
      },
    });
    await expect(client.rerank({ query: 'q', documents: ['a'] })).rejects.toBeInstanceOf(
      RerankError,
    );
    expect(client.available).toBe(true);
    expect(calls).toBe(1);
  });
});

describe('Retriever cancellation, rerank fusion, region grouping, and model identity', () => {
  it('propagates pre-aborted and mid-embed/mid-rerank abort signals instead of falling back', async () => {
    const reason = new Error('caller cancelled');
    const preController = new AbortController();
    preController.abort(reason);
    const emptyRetriever = new BandoriRagRetriever({ index: new Sq8VectorIndex(1) });
    await expect(
      emptyRetriever.retrieve({ prompt: '', stage: 'script', signal: preController.signal }),
    ).rejects.toBe(reason);

    const index = makeRecordsIndex([
      { region: 'cn', text: '高松灯在 RiNG 排练写词' },
      { region: 'cn', text: '高松灯讨论乐队排练方向' },
    ]);
    const embedController = new AbortController();
    const embedder = {
      available: true,
      model: 'm',
      embed: async (_texts: readonly string[], opts?: { signal?: AbortSignal }) => {
        embedController.abort(reason);
        void opts;
        throw reason;
      },
    } as unknown as EmbeddingClient;
    const denseRetriever = new BandoriRagRetriever({
      index,
      embeddingClient: embedder,
      candidatePool: 8,
    });
    await expect(
      denseRetriever.retrieve({
        prompt: '高松灯 排练',
        stage: 'script',
        signal: embedController.signal,
      }),
    ).rejects.toBe(reason);
    expect(embedController.signal.aborted).toBe(true);

    const rerankController = new AbortController();
    const availableEmbedder = {
      available: true,
      model: 'm',
      embed: async () => ({ vectors: [Float32Array.from([1, 0])], dims: 2, usage: null }),
    } as unknown as EmbeddingClient;
    const reranker = {
      available: true,
      model: 'r',
      rerank: async () => {
        rerankController.abort(reason);
        throw reason;
      },
    } as unknown as RerankClient;
    const rerankRetriever = new BandoriRagRetriever({
      index,
      embeddingClient: availableEmbedder,
      rerankClient: reranker,
      candidatePool: 8,
    });
    await expect(
      rerankRetriever.retrieve({
        prompt: '高松灯 排练',
        stage: 'script',
        signal: rerankController.signal,
      }),
    ).rejects.toBe(reason);
  });

  it('falls back cleanly when a custom rerank backend returns partial or duplicate indices', async () => {
    const index = makeRecordsIndex([
      { region: 'cn', text: '高松灯在 RiNG 排练写词' },
      { region: 'cn', text: '高松灯和千早爱音讨论排练' },
      { region: 'cn', text: '千早爱音在 RiNG 练习吉他' },
    ]);
    const partial: RerankOutput = {
      results: [{ index: 0, rawScore: 0.99, score: 0.99 }],
      latencyMs: 1,
      model: 'mock-r',
    };
    const reranker = {
      available: true,
      model: 'mock-r',
      rerank: async () => partial,
    } as unknown as RerankClient;
    const retriever = new BandoriRagRetriever({ index, rerankClient: reranker, candidatePool: 8 });
    const result = await retriever.retrieve({ prompt: '高松灯 排练', stage: 'script' });
    expect(result.rerankMode).toBe('fallback');
    expect(result.items.every((item) => item.rerankScore === undefined)).toBe(true);
  });

  it('keeps context expansion and listStories region-pure when scenarioIds collide', async () => {
    const index = makeRecordsIndex([
      { region: 'cn', text: 'cn-0 高松灯' },
      { region: 'cn', text: 'cn-1 高松灯' },
      { region: 'cn', text: 'cn-2 高松灯' },
      { region: 'jp', text: 'jp-3 高松燈' },
      { region: 'jp', text: 'jp-4 高松燈' },
      { region: 'jp', text: 'jp-5 高松燈' },
    ]);
    const retriever = new BandoriRagRetriever({ index });
    const cnLast = index.records.find((r) => r.text === 'cn-2 高松灯')?.ordinal ?? 2;
    const neighbors = retriever.expandScenario('shared-story', cnLast, 1);
    expect(neighbors.length).toBeGreaterThan(0);
    expect(neighbors.every((r) => r.metadata['region'] === 'cn')).toBe(true);

    const stories = retriever.listStories().filter((s) => s.scenarioId === 'shared-story');
    expect(stories).toHaveLength(2);
    expect(stories.map((s) => s.chunkCount).sort()).toEqual([3, 3]);
  });

  it('refuses dense recall when the index was embedded by a different model at the same dims', async () => {
    const index = new Sq8VectorIndex(2);
    index.add(
      {
        id: 'r1',
        text: '高松灯在 RiNG 排练',
        metadata: { sourceKind: 'canon_story', embeddingModel: 'model-a' },
      },
      Float32Array.from([1, 0]),
    );
    let embedCalls = 0;
    const embedder = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'model-b',
      dimensions: 2,
      retries: 0,
      fetchImpl: async () => {
        embedCalls += 1;
        return embedResponse([[1, 0]]);
      },
    });
    const retriever = new BandoriRagRetriever({ index, embeddingClient: embedder });
    expect(retriever.canDense).toBe(false);
    const result = await retriever.retrieve({ prompt: '高松灯 排练', stage: 'script' });
    expect(result.mode).toBe('lexical_fallback');
    expect(embedCalls).toBe(0);
  });

  it('sanitizes non-finite maxChunks/maxCharBudget instead of disabling quotas', async () => {
    const index = makeRecordsIndex(
      Array.from({ length: 12 }, (_, i) => ({ region: 'cn', text: `高松灯排练片段 ${i}` })),
    );
    const retriever = new BandoriRagRetriever({ index });
    const result = await retriever.retrieve({
      prompt: '高松灯 排练',
      stage: 'script',
      maxChunks: Number.NaN,
      maxCharBudget: Number.NaN,
      expandContext: false,
    });
    expect(result.selectedCount).toBeLessThanOrEqual(8);
    expect(Number.isFinite(result.totalChars)).toBe(true);
  });
});

describe('Entity token boundaries, SQ8 record integrity, and config/env contracts', () => {
  it('matches ASCII aliases on token boundaries rather than substrings of English words', () => {
    const neg = extractCanonicalEntityTokens('Rehearse on stage again during the concert block');
    expect(neg.bandIds).not.toContain(2);
    expect(neg.characterIds).not.toContain(32);
    expect(neg.tokens).not.toContain('loc:ring');
    expect(resolveCharacterIdsFromHint('Block party')).not.toContain(32);

    const pos = extractCanonicalEntityTokens('LOCK and LAYER with Afterglow at RiNG');
    expect(pos.characterIds).toEqual(expect.arrayContaining([32, 31]));
    expect(pos.bandIds).toContain(2);
    expect(pos.tokens).toContain('loc:ring');
  });

  it('forces sequential ordinals on load and rejects NaN scales or record-count mismatches', () => {
    const index = new Sq8VectorIndex(2);
    index.add({ id: 'a', text: 'A', metadata: {} }, Float32Array.from([1, 0]));
    index.add({ id: 'b', text: 'B', metadata: {} }, Float32Array.from([0, 1]));
    const bytes = index.toBytes({ includeRecords: true });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(8, true);
    const dims = view.getUint32(12, true);
    const tailOffset = 16 + count * 4 + count * dims;
    const jsonLen = view.getUint32(tailOffset, true);
    const records = JSON.parse(
      new TextDecoder().decode(bytes.subarray(tailOffset + 4, tailOffset + 4 + jsonLen)),
    ) as Array<Record<string, unknown>>;
    records[0]!['ordinal'] = 99;
    records[1]!['ordinal'] = -5;
    const encoded = new TextEncoder().encode(JSON.stringify(records));
    const tampered = new Uint8Array(tailOffset + 4 + encoded.length);
    tampered.set(bytes.subarray(0, tailOffset + 4), 0);
    new DataView(tampered.buffer).setUint32(tailOffset, encoded.length, true);
    tampered.set(encoded, tailOffset + 4);
    const loaded = Sq8VectorIndex.fromBytes(tampered);
    expect(loaded.records.map((r) => r.ordinal)).toEqual([0, 1]);

    const nanScale = new Uint8Array(index.toBytes({ includeRecords: false }));
    new DataView(nanScale.buffer).setFloat32(16, Number.NaN, true);
    expect(() => Sq8VectorIndex.fromBytes(nanScale)).toThrow(/scale|finite|SQ8/i);

    const shortRecords = new TextEncoder().encode(JSON.stringify([records[0]]));
    const mismatch = new Uint8Array(tailOffset + 4 + shortRecords.length);
    mismatch.set(bytes.subarray(0, tailOffset + 4), 0);
    new DataView(mismatch.buffer).setUint32(tailOffset, shortRecords.length, true);
    mismatch.set(shortRecords, tailOffset + 4);
    expect(() => Sq8VectorIndex.fromBytes(mismatch)).toThrow(/record/i);
  });

  it('merges stageModels overrides per stage and rejects junk integers without leaking JSON secrets', () => {
    const base = BandoriConfigSchema.parse({
      ai: {
        stageModels: {
          plan: 'plan-model',
          script: { model: 'script-model', temperature: 0.5 },
        },
      },
    });
    const merged = applyBandoriEnv(base, {
      BANDORI_LLM_STAGE_MODELS: JSON.stringify({
        script: { temperature: 0.8 },
        polish: 'polish-model',
      }),
    });
    expect(merged.ai.stageModels['plan']).toBe('plan-model');
    expect(merged.ai.stageModels['polish']).toBe('polish-model');
    expect(merged.ai.stageModels['script']).toMatchObject({
      model: 'script-model',
      temperature: 0.8,
    });

    expect(() => applyBandoriEnv(base, { BANDORI_EMBEDDING_DIMENSIONS: '1024abc' })).toThrow(
      /BANDORI_EMBEDDING_DIMENSIONS/,
    );

    let jsonError = '';
    try {
      applyBandoriEnv(base, {
        BANDORI_LLM_STAGE_MODELS: '{"plan":"super-secret-token-value",}',
      });
    } catch (error) {
      jsonError = error instanceof Error ? error.message : String(error);
    }
    expect(jsonError).toContain('BANDORI_LLM_STAGE_MODELS');
    expect(jsonError).not.toContain('super-secret-token-value');
  });

  it('keeps config.example.yaml and .env.example aligned with schema defaults and env specs', async () => {
    const yamlText = await fs.readFile(path.join(REPO_ROOT, 'config.example.yaml'), 'utf8');
    const yamlObj = parseYaml(yamlText) as Record<string, unknown>;
    const defaults = BandoriConfigSchema.parse({});
    for (const section of Object.keys(defaults)) {
      const schemaPart =
        BandoriConfigSchema.shape[section as keyof typeof BandoriConfigSchema.shape];
      const parsed = schemaPart.parse(yamlObj[section]);
      if (section === 'ai' || section === 'rag') {
        expect(parsed, `config.example.yaml section ${section}`).toEqual(
          (defaults as unknown as Record<string, unknown>)[section],
        );
      }
    }

    const envText = await fs.readFile(path.join(REPO_ROOT, '.env.example'), 'utf8');
    const env: Record<string, string> = {};
    for (const rawLine of envText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key.startsWith('BANDORI_')) {
        const known =
          BANDORI_ENV_SPECS.some((s) => s.env === key) ||
          (Object.values(PRESET_ENV_VARS) as string[]).includes(key) ||
          (Object.values(CONFIG_ENV_VARS) as string[]).includes(key);
        expect(known, `unknown env key in .env.example: ${key}`).toBe(true);
        if (value !== '' && BANDORI_ENV_SPECS.some((s) => s.env === key)) env[key] = value;
      }
    }
    const fromExample = applyBandoriEnv(defaults, env);
    expect(fromExample.ai).toEqual(defaults.ai);
    expect(fromExample.rag).toEqual(defaults.rag);

    for (const spec of BANDORI_ENV_SPECS.filter((s) => s.path[0] === 'ai' || s.path[0] === 'rag')) {
      expect(envText).toContain(`${spec.env}=`);
    }
  });
});

interface BuildRagModuleApi {
  parseBuildRagArgs?: (argv: readonly string[]) => BuildRagCliArgs;
  resolveBuildRagOptions?: (input: {
    cli?: BuildRagCliArgs;
    config: BandoriConfig;
    cwd: string;
  }) => ResolvedBuildRagOptions;
}

describe('build-rag option resolution', () => {
  async function loadBuildApi(): Promise<
    Required<Pick<BuildRagModuleApi, 'parseBuildRagArgs' | 'resolveBuildRagOptions'>>
  > {
    const mod = (await import('../../src/host/rag/index.js')) as unknown as BuildRagModuleApi;
    expect(typeof mod.parseBuildRagArgs).toBe('function');
    expect(typeof mod.resolveBuildRagOptions).toBe('function');
    return {
      parseBuildRagArgs: mod.parseBuildRagArgs!,
      resolveBuildRagOptions: mod.resolveBuildRagOptions!,
    };
  }

  it('rejects unknown flags, missing values, flag-like values, and non-integer numeric args', async () => {
    const { parseBuildRagArgs } = await loadBuildApi();
    expect(() => parseBuildRagArgs(['--embd'])).toThrow(/unknown|--embd/i);
    expect(() => parseBuildRagArgs(['--out'])).toThrow(/out|value|missing/i);
    expect(() => parseBuildRagArgs(['--out', '--embed'])).toThrow(/out|value|missing/i);
    expect(() => parseBuildRagArgs(['--dialogue-stride', 'abc'])).toThrow(/integer|stride/i);
    expect(() => parseBuildRagArgs(['--dialogue-stride', '0'])).toThrow(/stride|positive/i);
  });

  it('derives paths, sources, personas, and embed credentials from loaded config and matches host path', async () => {
    const { parseBuildRagArgs, resolveBuildRagOptions } = await loadBuildApi();
    const cwd = REPO_ROOT;
    const config = BandoriConfigSchema.parse({
      assets: { cacheDir: 'custom-cache' },
      ai: { baseUrl: 'http://chat.local/v1', apiKey: 'llm-key', personaDir: 'custom-personas' },
      rag: {
        embeddingApiKey: '',
        loreDirs: ['lore-a'],
        dialogueDirs: ['dlg-a'],
        cachePath: 'custom-index/corpus.sq8.bin',
        includePersonas: false,
      },
    });
    const cli = parseBuildRagArgs(['--embed', '--lore-dir', 'extra-lore']);
    const resolved = resolveBuildRagOptions({ cli, config, cwd });
    expect(resolved.outPath).toBe(path.resolve(cwd, 'custom-index/corpus.sq8.bin'));
    expect(resolved.scenarioDir).toBe(path.resolve(cwd, 'custom-cache/assets/scenario'));
    expect(resolved.personaDir).toBe(path.resolve(cwd, 'custom-personas'));
    expect(resolved.loreDirs).toEqual([
      path.resolve(cwd, 'lore-a'),
      path.resolve(cwd, 'extra-lore'),
    ]);
    expect(resolved.dialogueDirs).toEqual([path.resolve(cwd, 'dlg-a')]);
    expect(resolved.includePersonas).toBe(false);
    expect(resolved.embed).toBe(true);
    expect(resolved.embedBase).toBe('http://chat.local/v1');
    expect(resolved.embedApiKey).toBe('llm-key');

    const defaultPath = resolveBuildRagOptions({
      cli: parseBuildRagArgs([]),
      config: BandoriConfigSchema.parse({}),
      cwd,
    });
    expect(defaultPath.outPath).toBe(path.resolve(cwd, 'cache/rag/corpus.sq8.bin'));
  });

  it('refuses an explicit --embed run with no usable embedding endpoint', async () => {
    const { parseBuildRagArgs, resolveBuildRagOptions } = await loadBuildApi();
    expect(() =>
      resolveBuildRagOptions({
        cli: parseBuildRagArgs(['--embed']),
        config: BandoriConfigSchema.parse({}),
        cwd: REPO_ROOT,
      }),
    ).toThrow(/embed|endpoint|base/i);
  });
});
