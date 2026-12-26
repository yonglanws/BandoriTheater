/**
 * `src/host/rag/` barrel — `'BDTH'` SQ8 vector index, incremental hash cache,
 * corpus chunkers, OpenAI-compatible embedding/rerank clients, and adaptive
 * hybrid retriever.
 */
export * from './buildOptions.js';
export * from './corpusIngester.js';
export * from './embeddingClient.js';
export * from './incrementalCache.js';
export * from './rerankClient.js';
export * from './retriever.js';
export * from './storyCorpus.js';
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
