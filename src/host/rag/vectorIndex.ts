/**
 * `'BDTH'` SQ8 vector index — contiguous `Int8Array` slab + `Float32Array`
 * scales, with a deterministic BM25 + CJK-bigram lexical fallback.
 *
 * Layout (all little-endian):
 *
 * ```
 * offset  size          field
 * 0       4             magic  "BDTH"
 * 4       2             uint16 version (1)
 * 6       2             uint16 quantType (2 = sq8_sym)
 * 8       4             uint32 count (rows)
 * 12      4             uint32 dims
 * 16      count * 4     float32 per-row scales (`maxAbs / 127`)
 * …       count * dims  int8 quantized rows, row-major in `[-127, 127]`
 * …       optional      uint32 jsonByteLength + UTF-8 JSON of the records
 * ```
 *
 * Rows live in one growable contiguous slab so a cosine scan touches a single
 * `Int8Array` (zero per-row TypedArray fragmentation) and `get(row)` is a
 * zero-copy `subarray` view. A row whose scale is `0` is "not embedded yet" —
 * it never wins a dense scan but still participates in lexical retrieval.
 *
 * When no query vector is supplied (or the index has no embedded rows) the
 * store transparently falls back to deterministic BM25 over ASCII words plus
 * CJK unigrams/bigrams — the exact same tokenizer the hybrid fusion uses.
 */
import { promises as fs } from 'node:fs';
import { atomicWriteFile } from '../assets/atomicFs.js';

// ---------------------------------------------------------------------------
// Format constants
// ---------------------------------------------------------------------------

/** Fixed domain magic — never `'PJSK'` / `'ONV1'`. */
export const VECTOR_INDEX_MAGIC = 'BDTH' as const;
export const VECTOR_INDEX_VERSION = 1 as const;
/** `2` = symmetric per-row SQ8 quantization. */
export const QUANT_SQ8_SYM = 2 as const;
export const VECTOR_HEADER_BYTES = 16;
export const SQ8_MAX_ABS = 127;

/** BM25 defaults (deterministic — no randomness anywhere in this module). */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/** Mood buckets observed in the GBP corpus (`moodBucket` metadata field). */
export const RAG_MOOD_BUCKETS = [
  'tense',
  'melancholy',
  'everyday',
  'comedy',
  'live',
  'inspirational',
] as const;
export type RagMoodBucket = (typeof RAG_MOOD_BUCKETS)[number];

export const RAG_STORY_TYPES = ['main', 'band', 'event', 'afterlive', 'birthday'] as const;
export type RagStoryType = (typeof RAG_STORY_TYPES)[number];

export const RAG_CHUNK_KINDS = ['scene', 'banter', 'directing'] as const;
export type RagChunkKind = (typeof RAG_CHUNK_KINDS)[number];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Thrown when a `.sq8.bin` payload is malformed or fails a header check. */
export class VectorIndexFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VectorIndexFormatError';
  }
}

/** Thrown when a vector does not match the index dimensionality. */
export class VectorDimensionError extends Error {
  constructor(expected: number, actual: number) {
    super(`Vector dimension mismatch: expected ${expected}, received ${actual}`);
    this.name = 'VectorDimensionError';
  }
}

// ---------------------------------------------------------------------------
// Chunk metadata (pre-vector filter schema, §5.2 of doc 05)
// ---------------------------------------------------------------------------

export interface ChunkMetadata {
  scenarioId?: string;
  storyType?: string;
  era?: string;
  region?: string;
  bandIds?: readonly number[];
  characterIds?: readonly number[];
  /** Telop / location label (`"羽泽咖啡店"`, `"羽沢珈琲店"`). */
  location?: string;
  bgIds?: readonly string[];
  bgmIds?: readonly string[];
  effectTags?: readonly string[];
  mood?: string;
  hasMonologue?: boolean;
  nnfRatio?: number;
  avgLineChars?: number;
  sourceFile?: string;
  /** `'scene'` | `'banter'` | `'directing'`. */
  kind?: string;
  [key: string]: unknown;
}

export interface VectorChunk {
  readonly id: string;
  readonly text: string;
  readonly metadata: ChunkMetadata;
}

export interface VectorIndexRecord extends VectorChunk {
  /** Row index inside the contiguous slab. */
  readonly ordinal: number;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** Metadata pre-filter (all supplied constraints must hold — logical AND). */
export interface VectorFilter {
  bandId?: number;
  bandIds?: readonly number[];
  characterId?: number;
  characterIds?: readonly number[];
  location?: string | readonly string[];
  mood?: string | readonly string[];
  era?: string | readonly string[];
  storyType?: string | readonly string[];
  region?: string;
  kind?: string | readonly string[];
  /** Arbitrary scalar equality constraints on metadata keys. */
  equals?: Readonly<Record<string, string | number | boolean>>;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[\s\u3000]+/g, '');
}

function asArray(value: string | readonly string[] | undefined): readonly string[] | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? [value] : value;
}

function matchesAny(candidate: string | undefined, wanted: readonly string[]): boolean {
  if (candidate === undefined) return false;
  const haystack = normalizeText(candidate);
  return wanted.some((item) => {
    const needle = normalizeText(item);
    return needle.length > 0 && (haystack === needle || haystack.includes(needle));
  });
}

function intersects(have: readonly number[] | undefined, wanted: readonly number[]): boolean {
  if (have === undefined || have.length === 0) return false;
  return wanted.some((value) => have.includes(value));
}

/** True when `metadata` satisfies every constraint in `filter`. */
export function matchesVectorFilter(
  metadata: ChunkMetadata,
  filter: VectorFilter | undefined,
): boolean {
  if (filter === undefined) return true;

  if (filter.bandId !== undefined && !(metadata.bandIds ?? []).includes(filter.bandId)) {
    return false;
  }
  if (filter.bandIds !== undefined && !intersects(metadata.bandIds, filter.bandIds)) return false;
  if (
    filter.characterId !== undefined &&
    !(metadata.characterIds ?? []).includes(filter.characterId)
  ) {
    return false;
  }
  if (
    filter.characterIds !== undefined &&
    !intersects(metadata.characterIds, filter.characterIds)
  ) {
    return false;
  }

  const locations = asArray(filter.location);
  if (locations !== undefined && !matchesAny(metadata.location, locations)) return false;

  const moods = asArray(filter.mood);
  if (moods !== undefined && !matchesAny(metadata.mood, moods)) return false;

  const eras = asArray(filter.era);
  if (eras !== undefined && !matchesAny(metadata.era, eras)) return false;

  const storyTypes = asArray(filter.storyType);
  if (storyTypes !== undefined && !matchesAny(metadata.storyType, storyTypes)) return false;

  const kinds = asArray(filter.kind);
  if (kinds !== undefined && !matchesAny(metadata.kind, kinds)) return false;

  if (filter.region !== undefined && !matchesAny(metadata.region, [filter.region])) return false;

  if (filter.equals !== undefined) {
    for (const [key, expected] of Object.entries(filter.equals)) {
      if (metadata[key] !== expected) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// SQ8 quantization helpers
// ---------------------------------------------------------------------------

export interface QuantizedVector {
  readonly scale: number;
  readonly data: Int8Array;
}

/** Symmetric per-vector SQ8 quantization (`scale = maxAbs / 127`). */
export function quantizeSq8(vector: Float32Array): QuantizedVector {
  let maxAbs = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = Math.abs(vector[i] ?? 0);
    if (value > maxAbs) maxAbs = value;
  }
  const scale = maxAbs > 0 ? maxAbs / SQ8_MAX_ABS : 0;
  const data = new Int8Array(vector.length);
  if (scale > 0) {
    for (let i = 0; i < vector.length; i += 1) {
      const raw = Math.round((vector[i] ?? 0) / scale);
      data[i] = raw > SQ8_MAX_ABS ? SQ8_MAX_ABS : raw < -SQ8_MAX_ABS ? -SQ8_MAX_ABS : raw;
    }
  }
  return { scale, data };
}

/** Dequantize `count` int8 values into a fresh `Float32Array`. */
export function dequantizeSq8(data: Int8Array, scale: number): Float32Array {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = (data[i] ?? 0) * scale;
  return out;
}

/** L2 norm of an int8 row (used to recover a true cosine from a quantized dot). */
export function sq8RowNorm(data: Int8Array, scale: number): number {
  if (scale <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i] ?? 0;
    sum += value * value;
  }
  return scale * Math.sqrt(sum);
}

export function l2Norm(vector: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum);
}

/** Return an L2-normalized copy (`null` when the vector is all zeros). */
export function l2Normalize(vector: Float32Array): Float32Array | null {
  const norm = l2Norm(vector);
  if (norm <= 0) return null;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) out[i] = (vector[i] ?? 0) / norm;
  return out;
}

// ---------------------------------------------------------------------------
// Lexical tokenizer (ASCII words + CJK unigrams/bigrams)
// ---------------------------------------------------------------------------

const ASCII_TOKEN_RE = /[a-z0-9_]+/g;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

/** Deterministic token stream: ASCII words plus CJK unigrams and bigrams. */
export function tokenizeLexical(text: string): string[] {
  const tokens: string[] = [];
  const lowered = text.toLowerCase();
  for (const match of lowered.matchAll(ASCII_TOKEN_RE)) {
    if (match[0].length > 0) tokens.push(match[0]);
  }
  for (const match of lowered.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    for (let i = 0; i < run.length; i += 1) tokens.push(run.charAt(i));
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

/**
 * Searchable text for one record: the chunk body plus the textual metadata
 * facets (`location`, `mood`, `era`, …) so a lexical query like `屋顶 雨` still
 * reaches a chunk whose body only mentions the English `rooftop rain`.
 */
function lexicalDocumentText(record: VectorChunk): string {
  const metadata = record.metadata;
  const parts: string[] = [record.text];
  const scalars: readonly (string | undefined)[] = [
    metadata.scenarioId,
    metadata.storyType,
    metadata.era,
    metadata.region,
    metadata.location,
    metadata.mood,
    metadata.kind,
  ];
  for (const value of scalars) {
    if (value !== undefined && value !== '') parts.push(value);
  }
  const charLabels = metadata['charLabels'];
  if (typeof charLabels === 'string' && charLabels !== '') parts.push(charLabels);
  for (const list of [metadata.bgIds, metadata.bgmIds, metadata.effectTags]) {
    if (list !== undefined && list.length > 0) parts.push(list.join(' '));
  }
  return parts.join('\n');
}

interface Posting {
  readonly row: number;
  readonly tf: number;
}

interface LexicalIndex {
  readonly docCount: number;
  readonly avgDocLength: number;
  readonly docLengths: Float64Array;
  readonly docFreq: ReadonlyMap<string, number>;
  readonly postings: ReadonlyMap<string, readonly Posting[]>;
}

// ---------------------------------------------------------------------------
// Search types
// ---------------------------------------------------------------------------

export interface VectorSearchOptions {
  /** Number of hits to return (default `8`). */
  topK?: number;
  filter?: VectorFilter;
  /** Minimum cosine similarity for dense hits (default `0`). */
  minScore?: number;
  /** Dense / lexical fusion weights when both a vector and text are supplied. */
  denseWeight?: number;
  lexicalWeight?: number;
}

export interface VectorSearchQuery {
  vector?: Float32Array | readonly number[] | null;
  text?: string;
}

export interface VectorSearchHit {
  readonly record: VectorIndexRecord;
  readonly score: number;
  readonly denseScore: number;
  readonly lexicalScore: number;
  readonly source: 'dense' | 'lexical' | 'hybrid';
}

export interface AddVectorOptions {
  id?: string;
  metadata?: ChunkMetadata;
}

export interface VectorIndexHeader {
  readonly magic: string;
  readonly version: number;
  readonly quantType: number;
  readonly count: number;
  readonly dims: number;
}

// ---------------------------------------------------------------------------
// SQ8 index
// ---------------------------------------------------------------------------

const INITIAL_CAPACITY = 16;

export class Sq8VectorIndex {
  readonly dims: number;
  private readonly _records: VectorIndexRecord[] = [];
  private slab: Int8Array;
  private scales: Float32Array;
  private norms: Float32Array;
  private capacity: number;
  private _count = 0;
  private _embedded = 0;
  private lexicalCache: LexicalIndex | null = null;

  constructor(dims: number) {
    if (!Number.isInteger(dims) || dims <= 0) {
      throw new VectorIndexFormatError(`Invalid vector dimensions: ${dims}`);
    }
    this.dims = dims;
    this.capacity = INITIAL_CAPACITY;
    this.slab = new Int8Array(this.capacity * dims);
    this.scales = new Float32Array(this.capacity);
    this.norms = new Float32Array(this.capacity);
  }

  /** Number of indexed chunks (embedded or lexical-only). */
  get size(): number {
    return this._count;
  }

  /** Number of rows that actually carry a quantized vector. */
  get embeddedCount(): number {
    return this._embedded;
  }

  get records(): readonly VectorIndexRecord[] {
    return this._records;
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.capacity) return;
    let next = this.capacity;
    while (next < needed) next *= 2;
    const nextSlab = new Int8Array(next * this.dims);
    nextSlab.set(this.slab.subarray(0, this._count * this.dims));
    const nextScales = new Float32Array(next);
    nextScales.set(this.scales.subarray(0, this._count));
    const nextNorms = new Float32Array(next);
    nextNorms.set(this.norms.subarray(0, this._count));
    this.slab = nextSlab;
    this.scales = nextScales;
    this.norms = nextNorms;
    this.capacity = next;
  }

  /**
   * Append one chunk. `vector` may be omitted (`null`) to index a chunk
   * lexically only; its slab row keeps `scale = 0` until `setVector` is called.
   */
  add(chunk: VectorChunk, vector?: Float32Array | readonly number[] | null): number {
    if (vector !== undefined && vector !== null && vector.length !== this.dims) {
      throw new VectorDimensionError(this.dims, vector.length);
    }
    const row = this._count;
    this.ensureCapacity(row + 1);
    const record: VectorIndexRecord = {
      id: chunk.id,
      text: chunk.text,
      metadata: chunk.metadata,
      ordinal: row,
    };
    this._records.push(record);
    this._count = row + 1;
    this.lexicalCache = null;
    if (vector !== undefined && vector !== null) {
      this.writeRow(row, Float32Array.from(vector));
    }
    return row;
  }

  /** Convenience wrapper around `add` that also mints an id when omitted. */
  addText(text: string, vector?: Float32Array | null, options: AddVectorOptions = {}): number {
    const id = options.id ?? `row-${this._count}`;
    return this.add({ id, text, metadata: options.metadata ?? {} }, vector ?? null);
  }

  /** (Re)write the quantized vector for an existing row. */
  setVector(idOrRow: string | number, vector: Float32Array | readonly number[]): number {
    const row = this.resolveRow(idOrRow);
    if (vector.length !== this.dims) throw new VectorDimensionError(this.dims, vector.length);
    this.writeRow(row, Float32Array.from(vector));
    return row;
  }

  private writeRow(row: number, vector: Float32Array): void {
    const { scale, data } = quantizeSq8(vector);
    const wasEmbedded = (this.scales[row] ?? 0) > 0;
    const isEmbedded = scale > 0;
    this.slab.set(data, row * this.dims);
    this.scales[row] = scale;
    this.norms[row] = sq8RowNorm(data, scale);
    if (isEmbedded && !wasEmbedded) this._embedded += 1;
    else if (!isEmbedded && wasEmbedded) this._embedded -= 1;
  }

  private resolveRow(idOrRow: string | number): number {
    if (typeof idOrRow === 'number') {
      if (idOrRow < 0 || idOrRow >= this._count) {
        throw new RangeError(`Row ${idOrRow} is out of range (count=${this._count})`);
      }
      return idOrRow;
    }
    const found = this.records.findIndex((record) => record.id === idOrRow);
    if (found < 0) throw new RangeError(`Unknown chunk id: ${idOrRow}`);
    return found;
  }

  recordAt(row: number): VectorIndexRecord | undefined {
    return this._records[row];
  }

  findById(id: string): VectorIndexRecord | undefined {
    return this._records.find((record) => record.id === id);
  }

  scaleAt(row: number): number {
    return this.scales[row] ?? 0;
  }

  /** Zero-copy view of the quantized int8 row. */
  get(row: number): Int8Array {
    return this.slab.subarray(row * this.dims, (row + 1) * this.dims);
  }

  /** Dequantized float copy of one row. */
  getFloat32(row: number): Float32Array {
    return dequantizeSq8(this.get(row), this.scaleAt(row));
  }

  /** Raw dot product of `query` against the quantized row (un-normalized). */
  dot(query: Float32Array, row: number): number {
    const offset = row * this.dims;
    let sum = 0;
    for (let d = 0; d < this.dims; d += 1) sum += (query[d] ?? 0) * (this.slab[offset + d] ?? 0);
    return sum * this.scaleAt(row);
  }

  /** Approximate cosine similarity between `query` and one quantized row. */
  cosine(query: Float32Array, row: number): number {
    const scale = this.scaleAt(row);
    const norm = this.norms[row] ?? 0;
    const queryNorm = l2Norm(query);
    if (scale <= 0 || norm <= 0 || queryNorm <= 0) return 0;
    const offset = row * this.dims;
    let sum = 0;
    for (let d = 0; d < this.dims; d += 1) sum += (query[d] ?? 0) * (this.slab[offset + d] ?? 0);
    return (sum * scale) / (queryNorm * norm);
  }

  // -------------------------------------------------------------------------
  // Dense search
  // -------------------------------------------------------------------------

  /** Exhaustive cosine scan over the contiguous slab. */
  searchDense(
    queryVector: Float32Array | readonly number[],
    options: VectorSearchOptions = {},
  ): VectorSearchHit[] {
    const query = Float32Array.from(queryVector);
    if (query.length !== this.dims) throw new VectorDimensionError(this.dims, query.length);
    const topK = Math.max(1, options.topK ?? 8);
    const minScore = options.minScore ?? 0;
    const filter = options.filter;
    const queryNorm = l2Norm(query);
    if (queryNorm <= 0) return [];

    const hits: VectorSearchHit[] = [];
    for (let row = 0; row < this._count; row += 1) {
      const scale = this.scales[row] ?? 0;
      if (scale <= 0) continue;
      const record = this._records[row];
      if (record === undefined || !matchesVectorFilter(record.metadata, filter)) continue;
      const norm = this.norms[row] ?? 0;
      if (norm <= 0) continue;
      const offset = row * this.dims;
      let sum = 0;
      for (let d = 0; d < this.dims; d += 1) sum += (query[d] ?? 0) * (this.slab[offset + d] ?? 0);
      const score = (sum * scale) / (queryNorm * norm);
      if (score < minScore) continue;
      hits.push({ record, score, denseScore: score, lexicalScore: 0, source: 'dense' });
    }

    hits.sort((a, b) => b.score - a.score || a.record.ordinal - b.record.ordinal);
    return hits.slice(0, topK);
  }

  // -------------------------------------------------------------------------
  // Lexical fallback (BM25 + CJK bigrams)
  // -------------------------------------------------------------------------

  private buildLexicalIndex(): LexicalIndex {
    const docFreq = new Map<string, number>();
    const postings = new Map<string, Posting[]>();
    const docLengths = new Float64Array(this._count);
    let totalLength = 0;

    for (let row = 0; row < this._count; row += 1) {
      const record = this._records[row];
      if (record === undefined) continue;
      const tokens = tokenizeLexical(lexicalDocumentText(record));
      docLengths[row] = tokens.length;
      totalLength += tokens.length;
      const termFreq = new Map<string, number>();
      for (const token of tokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
      for (const [token, tf] of termFreq) {
        docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
        const list = postings.get(token);
        if (list === undefined) postings.set(token, [{ row, tf }]);
        else list.push({ row, tf });
      }
    }

    return {
      docCount: this._count,
      avgDocLength: this._count > 0 ? totalLength / this._count : 0,
      docLengths,
      docFreq,
      postings,
    };
  }

  private lexicalIndex(): LexicalIndex {
    if (this.lexicalCache === null) this.lexicalCache = this.buildLexicalIndex();
    return this.lexicalCache;
  }

  /** Raw BM25 score per row (zero-filled; unembedded rows are still scored). */
  private lexicalScores(queryText: string): Float64Array {
    const scores = new Float64Array(this._count);
    const index = this.lexicalIndex();
    if (index.docCount === 0 || index.avgDocLength <= 0) return scores;

    const queryTokens = Array.from(new Set(tokenizeLexical(queryText)));
    for (const token of queryTokens) {
      const list = index.postings.get(token);
      if (list === undefined) continue;
      const df = index.docFreq.get(token) ?? 0;
      const idf = Math.log(1 + (index.docCount - df + 0.5) / (df + 0.5));
      for (const posting of list) {
        const docLength = index.docLengths[posting.row] ?? 0;
        const denom =
          posting.tf + BM25_K1 * (1 - BM25_B + (BM25_B * docLength) / index.avgDocLength);
        scores[posting.row] =
          (scores[posting.row] ?? 0) + (idf * posting.tf * (BM25_K1 + 1)) / denom;
      }
    }
    return scores;
  }

  /** Deterministic BM25 + CJK-bigram lexical search (no embeddings required). */
  searchLexical(queryText: string, options: VectorSearchOptions = {}): VectorSearchHit[] {
    const topK = Math.max(1, options.topK ?? 8);
    const minScore = options.minScore ?? 0;
    const filter = options.filter;
    const scores = this.lexicalScores(queryText);
    const hits: VectorSearchHit[] = [];
    for (let row = 0; row < this._count; row += 1) {
      const score = scores[row] ?? 0;
      if (score <= 0 || score < minScore) continue;
      const record = this._records[row];
      if (record === undefined || !matchesVectorFilter(record.metadata, filter)) continue;
      hits.push({ record, score, denseScore: 0, lexicalScore: score, source: 'lexical' });
    }
    hits.sort((a, b) => b.score - a.score || a.record.ordinal - b.record.ordinal);
    return hits.slice(0, topK);
  }

  // -------------------------------------------------------------------------
  // Hybrid search (dense when available, lexical fallback otherwise)
  // -------------------------------------------------------------------------

  /**
   * Search with a query vector, query text, or both.
   *
   * - vector only → dense cosine scan
   * - text only, or no embedded rows → deterministic BM25 lexical fallback
   * - both → weighted fusion (`denseWeight` 0.65 / `lexicalWeight` 0.35) with
   *   the lexical score normalized against the best lexical hit
   */
  search(query: VectorSearchQuery, options: VectorSearchOptions = {}): VectorSearchHit[] {
    const topK = Math.max(1, options.topK ?? 8);
    const minScore = options.minScore ?? 0;
    const text = query.text?.trim() ?? '';
    const hasVector = query.vector !== undefined && query.vector !== null;
    const canDense = hasVector && this._embedded > 0;

    if (!canDense) {
      if (text.length === 0) return [];
      return this.searchLexical(text, { ...options, topK, minScore });
    }

    const denseHits = this.searchDense(query.vector as Float32Array | readonly number[], {
      ...options,
      topK: topK * 4,
      minScore,
    });

    if (text.length === 0) {
      if (denseHits.length > 0) return denseHits.slice(0, topK);
      return [];
    }

    const lexicalHits = this.searchLexical(text, { ...options, topK: topK * 4, minScore: 0 });
    if (lexicalHits.length === 0) return denseHits.slice(0, topK);

    const denseWeight = options.denseWeight ?? 0.65;
    const lexicalWeight = options.lexicalWeight ?? 0.35;
    const bestLexical = lexicalHits[0]?.score ?? 0;

    const fused = new Map<number, VectorSearchHit>();
    for (const hit of denseHits) {
      const lexicalScore = lexicalHits.find(
        (candidate) => candidate.record.ordinal === hit.record.ordinal,
      );
      const lexNorm =
        lexicalScore !== undefined && bestLexical > 0 ? lexicalScore.score / bestLexical : 0;
      fused.set(hit.record.ordinal, {
        record: hit.record,
        score: denseWeight * hit.denseScore + lexicalWeight * lexNorm,
        denseScore: hit.denseScore,
        lexicalScore: lexicalScore?.score ?? 0,
        source: 'hybrid',
      });
    }
    for (const hit of lexicalHits) {
      if (fused.has(hit.record.ordinal)) continue;
      fused.set(hit.record.ordinal, {
        record: hit.record,
        score: lexicalWeight * (bestLexical > 0 ? hit.score / bestLexical : 0),
        denseScore: 0,
        lexicalScore: hit.score,
        source: 'hybrid',
      });
    }

    return Array.from(fused.values())
      .filter((hit) => hit.score >= minScore)
      .sort((a, b) => b.score - a.score || a.record.ordinal - b.record.ordinal)
      .slice(0, topK);
  }

  // -------------------------------------------------------------------------
  // Binary save / load
  // -------------------------------------------------------------------------

  /** Serialize the index into the `'BDTH'` binary layout. */
  toBytes(options: { includeRecords?: boolean } = {}): Uint8Array {
    const includeRecords = options.includeRecords ?? true;
    const recordsJson = includeRecords ? encodeRecords(this._records) : null;
    const payloadBytes = this._count * this.dims;
    const total =
      VECTOR_HEADER_BYTES +
      this._count * 4 +
      payloadBytes +
      (recordsJson === null ? 0 : 4 + recordsJson.byteLength);

    const out = new Uint8Array(total);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = 0; i < 4; i += 1) out[i] = VECTOR_INDEX_MAGIC.charCodeAt(i);
    view.setUint16(4, VECTOR_INDEX_VERSION, true);
    view.setUint16(6, QUANT_SQ8_SYM, true);
    view.setUint32(8, this._count, true);
    view.setUint32(12, this.dims, true);

    let offset = VECTOR_HEADER_BYTES;
    for (let row = 0; row < this._count; row += 1) {
      view.setFloat32(offset, this.scales[row] ?? 0, true);
      offset += 4;
    }
    out.set(this.slab.subarray(0, payloadBytes), offset);
    offset += payloadBytes;
    if (recordsJson !== null) {
      view.setUint32(offset, recordsJson.byteLength, true);
      offset += 4;
      out.set(recordsJson, offset);
    }
    return out;
  }

  /** Parse a `'BDTH'` payload (records come from the trailing JSON or `records`). */
  static fromBytes(bytes: Uint8Array, records?: readonly VectorIndexRecord[]): Sq8VectorIndex {
    const header = readVectorIndexHeader(bytes);
    const count = header.count;
    const dims = header.dims;
    const scalesEnd = VECTOR_HEADER_BYTES + count * 4;
    const payloadEnd = scalesEnd + count * dims;
    if (payloadEnd > bytes.byteLength) {
      throw new VectorIndexFormatError(
        `Truncated SQ8 payload: need ${payloadEnd} bytes, received ${bytes.byteLength}`,
      );
    }

    const index = new Sq8VectorIndex(dims);
    index.ensureCapacity(count);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let row = 0; row < count; row += 1) {
      const scale = view.getFloat32(VECTOR_HEADER_BYTES + row * 4, true);
      if (!Number.isFinite(scale) || scale < 0) {
        throw new VectorIndexFormatError(`Invalid SQ8 row scale at row ${row}: ${scale}`);
      }
      index.scales[row] = scale;
    }
    index.slab.set(bytes.subarray(scalesEnd, payloadEnd), 0);
    index._count = count;
    index._embedded = 0;
    for (let row = 0; row < count; row += 1) {
      if ((index.scales[row] ?? 0) > 0) index._embedded += 1;
      index.norms[row] = sq8RowNorm(index.get(row), index.scales[row] ?? 0);
    }

    const embeddedRecords = readTrailingRecords(bytes, payloadEnd, count);
    const source = records ?? embeddedRecords;
    if (source !== undefined && source !== null && source.length !== count) {
      throw new VectorIndexFormatError(
        `Record count mismatch: expected ${count}, received ${source.length}`,
      );
    }
    for (let row = 0; row < count; row += 1) {
      const record = source?.[row];
      index._records.push({
        id: record?.id ?? `row-${row}`,
        text: record?.text ?? '',
        metadata: record?.metadata ?? {},
        ordinal: row,
      });
    }
    index.lexicalCache = null;
    return index;
  }

  /** Write the index atomically (`*.tmp` → rename). */
  async save(filePath: string): Promise<void> {
    await atomicWriteFile(filePath, this.toBytes());
  }

  /** Load an index written by `save`. */
  static async load(filePath: string): Promise<Sq8VectorIndex> {
    const bytes = new Uint8Array(await fs.readFile(filePath));
    return Sq8VectorIndex.fromBytes(bytes);
  }
}

// ---------------------------------------------------------------------------
// Header / trailing-JSON helpers
// ---------------------------------------------------------------------------

function encodeRecords(records: readonly VectorIndexRecord[]): Uint8Array {
  const plain = records.map((record) => ({
    id: record.id,
    text: record.text,
    metadata: record.metadata,
    ordinal: record.ordinal,
  }));
  return new TextEncoder().encode(JSON.stringify(plain));
}

function readTrailingRecords(
  bytes: Uint8Array,
  offset: number,
  expectedCount: number,
): readonly VectorIndexRecord[] | null {
  if (offset === bytes.byteLength) return null;
  if (offset + 4 > bytes.byteLength) {
    throw new VectorIndexFormatError('Truncated SQ8 record table header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(offset, true);
  const start = offset + 4;
  if (start + jsonLength > bytes.byteLength) {
    throw new VectorIndexFormatError(
      `Truncated record table: need ${start + jsonLength} bytes, received ${bytes.byteLength}`,
    );
  }
  const json = new TextDecoder().decode(bytes.subarray(start, start + jsonLength));
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new VectorIndexFormatError('Embedded record table is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== expectedCount) {
    throw new VectorIndexFormatError(
      `Embedded record table length mismatch: expected ${expectedCount} records`,
    );
  }
  return parsed.map((entry, row) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new VectorIndexFormatError(`Invalid record entry at row ${row}`);
    }
    const record = entry as Partial<VectorIndexRecord>;
    const meta = record.metadata;
    if (meta !== undefined && (typeof meta !== 'object' || meta === null || Array.isArray(meta))) {
      throw new VectorIndexFormatError(`Invalid record metadata at row ${row}`);
    }
    return {
      id: typeof record.id === 'string' ? record.id : `row-${row}`,
      text: typeof record.text === 'string' ? record.text : '',
      metadata: (meta ?? {}) as ChunkMetadata,
      // Row position is authoritative — never trust serialized ordinals.
      ordinal: row,
    };
  });
}

/** Parse and validate the 16-byte little-endian header. */
export function readVectorIndexHeader(bytes: Uint8Array): VectorIndexHeader {
  if (bytes.byteLength < VECTOR_HEADER_BYTES) {
    throw new VectorIndexFormatError(
      `SQ8 header too short: ${bytes.byteLength} < ${VECTOR_HEADER_BYTES} bytes`,
    );
  }
  const magic = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
  if (magic !== VECTOR_INDEX_MAGIC) {
    throw new VectorIndexFormatError(
      `Bad SQ8 magic ${JSON.stringify(magic)} (expected ${JSON.stringify(VECTOR_INDEX_MAGIC)})`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== VECTOR_INDEX_VERSION) {
    throw new VectorIndexFormatError(`Unsupported SQ8 version ${version}`);
  }
  const quantType = view.getUint16(6, true);
  if (quantType !== QUANT_SQ8_SYM) {
    throw new VectorIndexFormatError(`Unsupported SQ8 quant type ${quantType}`);
  }
  const count = view.getUint32(8, true);
  const dims = view.getUint32(12, true);
  if (dims === 0) throw new VectorIndexFormatError('SQ8 header declares dims = 0');
  return { magic, version, quantType, count, dims };
}

/** True when `bytes` starts with the `'BDTH'` magic. */
export function hasVectorIndexMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== VECTOR_INDEX_MAGIC.charCodeAt(i)) return false;
  }
  return true;
}
