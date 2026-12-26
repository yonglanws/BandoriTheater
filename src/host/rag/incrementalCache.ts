/**
 * Incremental `chunkHash`-keyed SQ8 embedding cache for BandoriTheater RAG.
 *
 * Persists quantized embeddings across rebuilds so `build-rag.mjs --embed`
 * only calls the remote `/embeddings` API for new or modified chunks.
 *
 * Each cache generation is a single self-contained `'BDTH'` SQ8 file written
 * with ONE atomic rename (`embed-cache.sq8.bin`). Record IDs hold the
 * `chunkHash` and record metadata carries `model`/`chunkHash`, so a reader can
 * never pair writer A's slab with writer B's hash manifest. Concurrent writers
 * are last-writer-wins for whole cache generations (never per-row corruption);
 * an uncached hash is simply embedded on the next run.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../assets/atomicFs.js';
import type { EmbeddingClient } from './embeddingClient.js';
import { computeChunkHash } from './storyCorpus.js';
import { Sq8VectorIndex, type VectorChunk } from './vectorIndex.js';

export const EMBED_CACHE_BIN = 'embed-cache.sq8.bin';
/** Legacy two-file sidecar name (no longer read; removed after a successful save). */
export const EMBED_CACHE_INDEX = 'embed-cache.index.json';

export interface IncrementalEmbedStats {
  readonly totalChunks: number;
  readonly reused: number;
  readonly embedded: number;
  readonly dims: number;
  readonly model: string;
  readonly cacheDir: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

export class IncrementalSq8Cache {
  readonly model: string;
  readonly dims: number;
  private slab: Sq8VectorIndex;
  private readonly hashToRow = new Map<string, number>();

  constructor(model: string, dims: number, slab?: Sq8VectorIndex) {
    this.model = model;
    this.dims = dims;
    this.slab = slab ?? new Sq8VectorIndex(dims);
    if (slab !== undefined) {
      for (let row = 0; row < this.slab.size; row += 1) {
        const record = this.slab.recordAt(row);
        if (record === undefined) continue;
        const metaHash = record.metadata['chunkHash'];
        const hash =
          typeof metaHash === 'string' && metaHash !== ''
            ? metaHash
            : record.id.startsWith('row-')
              ? ''
              : record.id;
        if (hash === '' || this.hashToRow.has(hash)) continue;
        record.metadata['model'] = this.model;
        record.metadata['chunkHash'] = hash;
        this.hashToRow.set(hash, row);
      }
    }
  }

  get size(): number {
    return this.hashToRow.size;
  }

  has(chunkHash: string): boolean {
    const row = this.hashToRow.get(chunkHash);
    return row !== undefined && this.slab.scaleAt(row) > 0;
  }

  getVector(chunkHash: string): Float32Array | null {
    const row = this.hashToRow.get(chunkHash);
    if (row === undefined) return null;
    if (this.slab.scaleAt(row) <= 0) return null;
    return this.slab.getFloat32(row);
  }

  set(chunkHash: string, vector: Float32Array): void {
    const existing = this.hashToRow.get(chunkHash);
    if (existing !== undefined) {
      this.slab.setVector(existing, vector);
      return;
    }
    const row = this.slab.add(
      { id: chunkHash, text: '', metadata: { model: this.model, chunkHash } },
      vector,
    );
    this.hashToRow.set(chunkHash, row);
  }

  /** Drop rows not referenced by the current corpus. Returns true when rows were removed. */
  pruneTo(liveHashes: ReadonlySet<string>): boolean {
    if (
      this.hashToRow.size <= liveHashes.size &&
      [...liveHashes].every((h) => this.hashToRow.has(h))
    ) {
      return false;
    }
    const next = new Sq8VectorIndex(this.dims);
    const keptHashes: string[] = [];
    for (let row = 0; row < this.slab.size; row += 1) {
      const record = this.slab.recordAt(row);
      const hash =
        typeof record?.metadata['chunkHash'] === 'string'
          ? (record.metadata['chunkHash'] as string)
          : (record?.id ?? '');
      if (hash === '' || !liveHashes.has(hash) || this.slab.scaleAt(row) <= 0) continue;
      if (keptHashes.includes(hash)) continue;
      next.add(
        { id: hash, text: '', metadata: { model: this.model, chunkHash: hash } },
        this.slab.getFloat32(row),
      );
      keptHashes.push(hash);
    }
    this.slab = next;
    this.hashToRow.clear();
    keptHashes.forEach((hash, row) => this.hashToRow.set(hash, row));
    return true;
  }

  async save(cacheDir: string): Promise<void> {
    await fs.mkdir(cacheDir, { recursive: true });
    const binPath = path.join(cacheDir, EMBED_CACHE_BIN);
    await atomicWriteFile(binPath, this.slab.toBytes({ includeRecords: true }));
    // Remove any legacy non-authoritative sidecar from pre-single-file builds.
    await fs.rm(path.join(cacheDir, EMBED_CACHE_INDEX), { force: true }).catch(() => undefined);
  }

  static async load(
    cacheDir: string,
    expectedModel: string,
    expectedDims = 0,
  ): Promise<IncrementalSq8Cache | null> {
    const binPath = path.join(cacheDir, EMBED_CACHE_BIN);
    try {
      const binBytes = await fs.readFile(binPath);
      const slab = Sq8VectorIndex.fromBytes(new Uint8Array(binBytes));
      if (slab.dims <= 0 || slab.size === 0) return null;
      if (expectedDims > 0 && slab.dims !== expectedDims) return null;

      const seen = new Set<string>();
      for (let row = 0; row < slab.size; row += 1) {
        const record = slab.recordAt(row);
        const scale = slab.scaleAt(row);
        if (record === undefined || record.metadata['model'] !== expectedModel) return null;
        const rawHash = record.metadata['chunkHash'];
        const hash = typeof rawHash === 'string' && rawHash !== '' ? rawHash : record.id;
        if (hash === '' || seen.has(hash) || !Number.isFinite(scale) || scale <= 0) return null;
        seen.add(hash);
        record.metadata['chunkHash'] = hash;
      }

      const cache = new IncrementalSq8Cache(expectedModel, slab.dims, slab);
      return cache.size === slab.size ? cache : null;
    } catch {
      return null;
    }
  }
}

/**
 * Populate a `Sq8VectorIndex` from `chunks` using `IncrementalSq8Cache` so only
 * unseen `chunkHash` entries hit `embeddingClient.embed()`. Embeds in bounded
 * outer groups and periodically checkpoints the single-file slab so a later
 * group failure does not discard already-paid vectors.
 */
export async function embedChunksIncrementally(input: {
  readonly chunks: readonly VectorChunk[];
  readonly embeddingClient: EmbeddingClient;
  readonly cacheDir: string;
  readonly signal?: AbortSignal;
  readonly batchSize?: number;
  readonly checkpointEvery?: number;
}): Promise<{ index: Sq8VectorIndex; stats: IncrementalEmbedStats }> {
  const { chunks, embeddingClient, cacheDir, signal } = input;
  throwIfAborted(signal);

  const hashes = chunks.map((chunk) =>
    typeof chunk.metadata['chunkHash'] === 'string' && chunk.metadata['chunkHash'] !== ''
      ? (chunk.metadata['chunkHash'] as string)
      : computeChunkHash(chunk.text),
  );
  const liveHashes = new Set(hashes);

  let cache = await IncrementalSq8Cache.load(
    cacheDir,
    embeddingClient.model,
    embeddingClient.dimensions,
  );
  throwIfAborted(signal);

  let missingIndices: number[] = [];
  let reusedIndices: number[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const hash = hashes[i]!;
    if (cache !== null && cache.has(hash)) reusedIndices.push(i);
    else missingIndices.push(i);
  }
  let reused = reusedIndices.length;
  let embedded = 0;
  let dirty = false;
  let sinceCheckpoint = 0;
  let dims = cache?.dims ?? embeddingClient.dimensions;
  const groupSize = positiveInt(input.batchSize, 32);
  const checkpointEvery = positiveInt(input.checkpointEvery, 2048);

  const checkpoint = async (force: boolean): Promise<void> => {
    if (cache === null || !dirty) return;
    if (!force && sinceCheckpoint < checkpointEvery) return;
    throwIfAborted(signal);
    cache.pruneTo(liveHashes);
    await cache.save(cacheDir);
    sinceCheckpoint = 0;
    dirty = false;
  };

  const applyVectors = (
    indices: readonly number[],
    vectors: readonly (Float32Array | undefined)[],
    targetDims: number,
  ): void => {
    if (cache === null) throw new Error('Incremental cache is not initialized');
    for (let j = 0; j < indices.length; j += 1) {
      const vec = vectors[j];
      if (vec === undefined || vec.length !== targetDims) {
        throw new Error(
          `Embedding batch returned invalid vector dimensions (expected ${targetDims}, received ${vec?.length ?? 0})`,
        );
      }
      const idx = indices[j]!;
      cache.set(hashes[idx]!, vec);
    }
    embedded += indices.length;
    dirty = true;
    sinceCheckpoint += indices.length;
  };

  // Migrate all previously cached live rows to a new vector dimensionality once.
  const migrateReused = async (indices: readonly number[], targetDims: number): Promise<void> => {
    for (let start = 0; start < indices.length; start += groupSize) {
      throwIfAborted(signal);
      const slice = indices.slice(start, start + groupSize);
      const res = await embeddingClient.embed(
        slice.map((idx) => chunks[idx]?.text ?? ''),
        { isQuery: false, ...(signal === undefined ? {} : { signal }) },
      );
      applyVectors(slice, res.vectors, targetDims);
      await checkpoint(false);
    }
    reusedIndices = [];
    reused = 0;
  };

  if (missingIndices.length > 0) {
    const firstSlice = missingIndices.slice(0, groupSize);
    const firstRes = await embeddingClient.embed(
      firstSlice.map((idx) => chunks[idx]?.text ?? ''),
      { isQuery: false, ...(signal === undefined ? {} : { signal }) },
    );
    throwIfAborted(signal);
    const firstDims =
      firstRes.dims || firstRes.vectors[0]?.length || embeddingClient.dimensions || dims || 1;

    if (cache === null || cache.dims !== firstDims) {
      cache = new IncrementalSq8Cache(embeddingClient.model, firstDims);
      dims = firstDims;
      applyVectors(firstSlice, firstRes.vectors, firstDims);
      await checkpoint(false);
      await migrateReused(reusedIndices, firstDims);
      missingIndices = missingIndices.slice(firstSlice.length);
    } else {
      applyVectors(firstSlice, firstRes.vectors, firstDims);
      await checkpoint(false);
      missingIndices = missingIndices.slice(firstSlice.length);
    }

    for (let start = 0; start < missingIndices.length; start += groupSize) {
      throwIfAborted(signal);
      const slice = missingIndices.slice(start, start + groupSize);
      const res = await embeddingClient.embed(
        slice.map((idx) => chunks[idx]?.text ?? ''),
        { isQuery: false, ...(signal === undefined ? {} : { signal }) },
      );
      throwIfAborted(signal);
      applyVectors(slice, res.vectors, dims || firstDims);
      await checkpoint(false);
    }
  }

  if (cache !== null) {
    if (cache.pruneTo(liveHashes)) dirty = true;
    await checkpoint(true);
  }

  const finalDims = Math.max(1, dims);
  const index = new Sq8VectorIndex(finalDims);
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const hash = hashes[i]!;
    const vec = cache?.getVector(hash) ?? null;
    index.add(
      {
        id: chunk.id,
        text: chunk.text,
        metadata: { ...chunk.metadata, chunkHash: hash, embeddingModel: embeddingClient.model },
      },
      vec,
    );
  }

  return {
    index,
    stats: {
      totalChunks: chunks.length,
      reused,
      embedded,
      dims: finalDims,
      model: embeddingClient.model,
      cacheDir,
    },
  };
}
