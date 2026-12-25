/**
 * `src/host/rag/` barrel — `'BDTH'` SQ8 vector index + GBP corpus ingestion.
 *
 * - `vectorIndex`      contiguous `Int8Array` slab + `Float32Array` scales,
 *                      cosine search with metadata filters, deterministic
 *                      BM25 + CJK-bigram lexical fallback, binary save/load
 * - `corpusIngester`   minimal GBP scenario JSON parser → scene / banter chunks
 *                      with band, character, location, era and mood metadata
 */
export * from './corpusIngester.js';
export * from './vectorIndex.js';

import type { CorpusChunk } from './corpusIngester.js';
import type { Sq8VectorIndex } from './vectorIndex.js';

/**
 * Append corpus chunks to an index.
 *
 * `vectors[row]` is the optional embedding for `chunks[row]`; missing entries
 * stay lexical-only (`scale = 0`) until `setVector` is called.
 */
export function indexCorpusChunks(
  index: Sq8VectorIndex,
  chunks: readonly CorpusChunk[],
  vectors?: readonly (Float32Array | null | undefined)[],
): number[] {
  return chunks.map((chunk, i) => index.add(chunk, vectors?.[i] ?? null));
}
