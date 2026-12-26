/**
 * Adaptive 3-stage hybrid retriever for BandoriTheater (`'BDTH'` domain).
 *
 * - Stage 1: Multi-query expansion (plot / voice / worldview / cross-lingual
 *   CN↔JP entity bridge) → BM25 + CJK exact phrase + cast/band affinity +
 *   dense SQ8 cosine scan (when embedded vectors & embedder exist), fused via
 *   Reciprocal Rank Fusion (`RRF k = 60`) → top `candidatePool` (default 32).
 * - Stage 2: Optional cross-encoder rerank (`qwen3-reranker-8b`) with calibrated
 *   score fusion and graceful fallback to Stage 1 ordering.
 * - Stage 3: Adaptive facet separation (`canonPlot`, `dialogueVoice`,
 *   `worldviewLore`, `directingPrecedents`), optional `±1` adjacent-chunk
 *   context expansion, and Jaccard overlap deduplication.
 *
 * Also implements `search(query, opts)` compatible with `ExemplarSource`.
 */
import type { EmbeddingClient } from './embeddingClient.js';
import type { RerankClient } from './rerankClient.js';
import {
  extractCanonicalEntityTokens,
  resolveBandIdsFromHint,
  resolveCharacterIdsFromHint,
  type RagSourceKind,
} from './storyCorpus.js';
import type {
  ChunkMetadata,
  Sq8VectorIndex,
  VectorFilter,
  VectorIndexRecord,
  VectorSearchHit,
  VectorSearchOptions,
  VectorSearchQuery,
} from './vectorIndex.js';

const RRF_K = 60;
const STAGE1_CHANNEL_TOP_K = 64;
const JACCARD_DEDUP_THRESHOLD = 0.78;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff]+/gu;
const ASCII_TOKEN_RE = /[a-z0-9_]{2,}/gi;
const CJK_PHRASE_RE = /[\u3040-\u30ff\u3400-\u9fff]{2,6}/gu;

export type RagRetrievalStage = 'plan' | 'dialogue' | 'directing' | 'script';
export type RagMode = 'hybrid' | 'lexical_fallback' | 'disabled';
export type RerankMode = 'reranked' | 'fallback' | 'disabled';

export interface RagExcerpt {
  readonly id: string;
  readonly ordinal: number;
  readonly sourceKind: RagSourceKind;
  readonly scenarioId: string;
  readonly kind: string;
  readonly text: string;
  readonly metadata: ChunkMetadata;
  readonly score: number;
  readonly denseScore: number;
  readonly lexicalScore: number;
  readonly affinityScore: number;
  readonly rerankScore?: number;
}

export interface RagSections {
  readonly canonPlot: RagExcerpt[];
  readonly dialogueVoice: RagExcerpt[];
  readonly worldviewLore: RagExcerpt[];
  readonly directingPrecedents: RagExcerpt[];
}

export interface RagRetrieveRequest {
  readonly prompt: string;
  readonly stage: RagRetrievalStage;
  readonly characterIds?: readonly number[];
  readonly bandIds?: readonly number[];
  readonly location?: string;
  readonly mood?: string;
  readonly maxChunks?: number;
  readonly maxCharBudget?: number;
  readonly expandContext?: boolean;
  readonly signal?: AbortSignal;
}

export interface RagRetrieveResult {
  readonly mode: RagMode;
  readonly rerankMode: RerankMode;
  readonly rerankModel?: string;
  readonly rerankLatencyMs?: number;
  readonly queries: string[];
  readonly candidateCount: number;
  readonly selectedCount: number;
  readonly expandedCount: number;
  readonly totalChars: number;
  readonly sections: RagSections;
  readonly items: RagExcerpt[];
}

export interface StoryListSummary {
  readonly scenarioId: string;
  readonly sourceKind: RagSourceKind;
  readonly storyType: string;
  readonly bandIds: number[];
  readonly characterIds: number[];
  readonly location: string;
  readonly chunkCount: number;
}

/**
 * Stage-3 selection defaults. `rerankMinScore` (0.12) is calibrated for
 * `bge-reranker-v2-m3` sigmoid probabilities (typically 0.22–0.35 for relevant
 * hits) and is NEVER applied to lexical fallback scores.
 */
export const RAG_STAGE3_DEFAULTS = {
  rerankMinScore: 0.12,
  relativeDropRatio: 0.75,
  elbowDropDelta: 0.08,
  minPerKind: 1,
  maxPerStory: 2,
} as const;

export interface BandoriRagRetrieverOptions {
  readonly index: Sq8VectorIndex;
  readonly embeddingClient?: EmbeddingClient;
  readonly rerankClient?: RerankClient;
  readonly candidatePool?: number;
  readonly rerankMinScore?: number;
  readonly relativeDropRatio?: number;
  readonly elbowDropDelta?: number;
  readonly minPerKind?: number;
  readonly maxPerStory?: number;
  readonly logger?: {
    warn?: (message: string) => void;
    info?: (message: string) => void;
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function inferSourceKind(metadata: ChunkMetadata): RagSourceKind {
  const sk = metadata['sourceKind'];
  if (
    sk === 'canon_story' ||
    sk === 'dialogue_voice' ||
    sk === 'worldview_lore' ||
    sk === 'directing_precedent'
  ) {
    return sk;
  }
  const kind = metadata.kind;
  if (kind === 'banter' || kind === 'dialogue_archive') return 'dialogue_voice';
  if (kind === 'persona' || kind === 'lore') return 'worldview_lore';
  if (kind === 'directing') return 'directing_precedent';
  return 'canon_story';
}

export function tokenizeHybrid(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  const ascii = lower.match(ASCII_TOKEN_RE);
  if (ascii !== null) {
    for (const tok of ascii) tokens.push(tok);
  }
  const cjkRuns = lower.match(CJK_RUN_RE);
  if (cjkRuns !== null) {
    for (const run of cjkRuns) {
      if (run.length === 1) tokens.push(run);
      else {
        for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
      }
    }
  }
  for (const tok of extractCanonicalEntityTokens(lower).tokens) tokens.push(tok);
  return tokens;
}

function jaccardSimilarity(a: string, b: string): number {
  const setA = new Set(tokenizeHybrid(a));
  const setB = new Set(tokenizeHybrid(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

interface HybridLexicalIndex {
  readonly docCount: number;
  readonly avgdl: number;
  readonly docLengths: Float32Array;
  readonly postings: ReadonlyMap<string, readonly { readonly idx: number; readonly tf: number }[]>;
  readonly idf: ReadonlyMap<string, number>;
}

function buildHybridLexicalIndex(records: readonly VectorIndexRecord[]): HybridLexicalIndex {
  const n = records.length;
  const docLengths = new Float32Array(n);
  const postings = new Map<string, { idx: number; tf: number }[]>();
  let totalLen = 0;

  for (let i = 0; i < n; i += 1) {
    const rec = records[i];
    if (rec === undefined) continue;
    const extra = [
      rec.metadata.location ?? '',
      rec.metadata.mood ?? '',
      typeof rec.metadata['charLabels'] === 'string' ? rec.metadata['charLabels'] : '',
      typeof rec.metadata['section'] === 'string' ? rec.metadata['section'] : '',
    ]
      .filter(Boolean)
      .join(' ');
    const tokens = tokenizeHybrid(extra !== '' ? `${rec.text}\n${extra}` : rec.text);
    docLengths[i] = tokens.length;
    totalLen += tokens.length;
    const tfMap = new Map<string, number>();
    for (const tok of tokens) tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
    for (const [tok, tf] of tfMap) {
      let list = postings.get(tok);
      if (list === undefined) {
        list = [];
        postings.set(tok, list);
      }
      list.push({ idx: i, tf });
    }
  }

  const idf = new Map<string, number>();
  for (const [tok, list] of postings) {
    const df = list.length;
    idf.set(tok, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  }

  return { docCount: n, avgdl: n > 0 ? totalLen / n : 1, docLengths, postings, idf };
}

function scoreBm25Hybrid(
  index: HybridLexicalIndex,
  queries: readonly string[],
  records: readonly VectorIndexRecord[],
): Float32Array {
  const scores = new Float32Array(records.length);
  if (records.length === 0 || queries.length === 0) return scores;
  const uniqueTokens = [...new Set(queries.flatMap((q) => tokenizeHybrid(q)))];
  if (uniqueTokens.length === 0) return scores;

  const k1 = 1.2;
  const b = 0.75;
  const avgdl = Math.max(1, index.avgdl);
  const hits = new Uint16Array(records.length);

  for (const tok of uniqueTokens) {
    const list = index.postings.get(tok);
    if (list === undefined) continue;
    const termIdf = index.idf.get(tok) ?? 0;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (entry === undefined) continue;
      const dl = index.docLengths[entry.idx] ?? 1;
      const denom = entry.tf + k1 * (1 - b + (b * dl) / avgdl);
      scores[entry.idx] = (scores[entry.idx] ?? 0) + termIdf * ((entry.tf * (k1 + 1)) / denom);
      hits[entry.idx] = (hits[entry.idx] ?? 0) + 1;
    }
  }

  const phrases = [
    ...new Set(queries.flatMap((q) => q.match(CJK_PHRASE_RE) ?? []).filter((p) => p.length >= 2)),
  ].slice(0, 12);

  for (let i = 0; i < records.length; i += 1) {
    const hitCount = hits[i] ?? 0;
    if (hitCount === 0) continue;
    const raw = (scores[i] ?? 0) + (hitCount / uniqueTokens.length) * 1.4;
    let norm = raw / (raw + 2.8);
    const body = records[i]?.text ?? '';
    if (phrases.length > 0) {
      let phraseHits = 0;
      for (const p of phrases) {
        if (body.includes(p)) phraseHits += 1;
      }
      if (phraseHits > 0) norm = Math.min(1, norm + Math.min(0.16, phraseHits * 0.045));
    }
    scores[i] = norm;
  }
  return scores;
}

function buildQueries(req: RagRetrieveRequest): string[] {
  const out: string[] = [];
  const add = (q: string | undefined): void => {
    const clean = (q ?? '').trim();
    if (clean !== '' && !out.includes(clean)) out.push(clean);
  };
  add(req.prompt);
  if (req.location || req.mood) {
    add([req.location, req.mood, req.prompt].filter(Boolean).join(' '));
  }
  const extracted = extractCanonicalEntityTokens(
    [req.prompt, req.location ?? ''].filter(Boolean).join(' '),
  );
  if (extracted.bridgeTerms.length > 0) {
    add([...extracted.bridgeTerms.slice(0, 8), req.mood].filter(Boolean).join(' '));
  }
  return out.slice(0, 4);
}

function affinityScore(
  rec: VectorIndexRecord,
  wantedChars: ReadonlySet<number>,
  wantedBands: ReadonlySet<number>,
  stage: RagRetrievalStage,
): number {
  let score = 0;
  const recChars = rec.metadata.characterIds ?? [];
  const recBands = rec.metadata.bandIds ?? [];
  let charHits = 0;
  for (const id of wantedChars) {
    if (recChars.includes(id)) charHits += 1;
  }
  if (charHits >= 2) score += 0.14;
  else if (charHits === 1) score += 0.06;

  if (wantedBands.size > 0 && recBands.some((b) => wantedBands.has(b))) {
    score += 0.05;
  }

  const sk = inferSourceKind(rec.metadata);
  if (stage === 'plan' && (sk === 'worldview_lore' || sk === 'canon_story')) score += 0.06;
  else if (stage === 'dialogue' && sk === 'dialogue_voice') score += 0.07;
  else if (stage === 'directing' && sk === 'directing_precedent') score += 0.1;
  else if (stage === 'script' && (sk === 'canon_story' || sk === 'dialogue_voice')) score += 0.05;
  return clamp(score, 0, 0.24);
}

function stageQuotas(
  stage: RagRetrievalStage,
  maxChunks: number,
  maxChars: number,
): readonly { readonly kind: RagSourceKind; readonly slots: number; readonly charCap: number }[] {
  if (stage === 'plan') {
    return [
      {
        kind: 'canon_story',
        slots: Math.max(1, Math.ceil(maxChunks * 0.45)),
        charCap: Math.round(maxChars * 0.45),
      },
      {
        kind: 'worldview_lore',
        slots: Math.max(1, Math.ceil(maxChunks * 0.45)),
        charCap: Math.round(maxChars * 0.45),
      },
      {
        kind: 'dialogue_voice',
        slots: Math.max(1, Math.ceil(maxChunks * 0.25)),
        charCap: Math.round(maxChars * 0.25),
      },
    ];
  }
  if (stage === 'dialogue') {
    return [
      {
        kind: 'dialogue_voice',
        slots: Math.max(2, Math.ceil(maxChunks * 0.55)),
        charCap: Math.round(maxChars * 0.55),
      },
      {
        kind: 'canon_story',
        slots: Math.max(1, Math.ceil(maxChunks * 0.3)),
        charCap: Math.round(maxChars * 0.3),
      },
      {
        kind: 'worldview_lore',
        slots: Math.max(1, Math.ceil(maxChunks * 0.25)),
        charCap: Math.round(maxChars * 0.25),
      },
    ];
  }
  if (stage === 'directing') {
    return [
      {
        kind: 'directing_precedent',
        slots: Math.max(2, Math.ceil(maxChunks * 0.55)),
        charCap: Math.round(maxChars * 0.55),
      },
      {
        kind: 'canon_story',
        slots: Math.max(1, Math.ceil(maxChunks * 0.3)),
        charCap: Math.round(maxChars * 0.3),
      },
      {
        kind: 'worldview_lore',
        slots: Math.max(1, Math.ceil(maxChunks * 0.2)),
        charCap: Math.round(maxChars * 0.2),
      },
    ];
  }
  return [
    {
      kind: 'canon_story',
      slots: Math.max(2, Math.ceil(maxChunks * 0.45)),
      charCap: Math.round(maxChars * 0.45),
    },
    {
      kind: 'dialogue_voice',
      slots: Math.max(1, Math.ceil(maxChunks * 0.35)),
      charCap: Math.round(maxChars * 0.35),
    },
    {
      kind: 'worldview_lore',
      slots: Math.max(1, Math.ceil(maxChunks * 0.25)),
      charCap: Math.round(maxChars * 0.25),
    },
    {
      kind: 'directing_precedent',
      slots: Math.max(1, Math.ceil(maxChunks * 0.2)),
      charCap: Math.round(maxChars * 0.2),
    },
  ];
}

export class BandoriRagRetriever {
  readonly index: Sq8VectorIndex;
  readonly embeddingClient: EmbeddingClient | undefined;
  readonly rerankClient: RerankClient | undefined;
  readonly candidatePool: number;
  private readonly logger: BandoriRagRetrieverOptions['logger'];
  private readonly stage3: {
    readonly rerankMinScore: number;
    readonly relativeDropRatio: number;
    readonly elbowDropDelta: number;
    readonly minPerKind: number;
    readonly maxPerStory: number;
  };
  private cachedRecordCount = -1;
  private lexicalIndex: HybridLexicalIndex | null = null;
  private scenarioMap = new Map<string, VectorIndexRecord[]>();

  constructor(options: BandoriRagRetrieverOptions) {
    this.index = options.index;
    this.embeddingClient = options.embeddingClient;
    this.rerankClient = options.rerankClient;
    this.candidatePool = Math.max(8, Math.min(128, Math.round(options.candidatePool ?? 32)));
    this.logger = options.logger;
    const finiteOr = (v: number | undefined, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    this.stage3 = {
      rerankMinScore: clamp(
        finiteOr(options.rerankMinScore, RAG_STAGE3_DEFAULTS.rerankMinScore),
        0,
        1,
      ),
      relativeDropRatio: clamp(
        finiteOr(options.relativeDropRatio, RAG_STAGE3_DEFAULTS.relativeDropRatio),
        0,
        1,
      ),
      elbowDropDelta: clamp(
        finiteOr(options.elbowDropDelta, RAG_STAGE3_DEFAULTS.elbowDropDelta),
        0,
        1,
      ),
      minPerKind: Math.max(
        0,
        Math.floor(finiteOr(options.minPerKind, RAG_STAGE3_DEFAULTS.minPerKind)),
      ),
      maxPerStory: Math.max(
        1,
        Math.floor(finiteOr(options.maxPerStory, RAG_STAGE3_DEFAULTS.maxPerStory)),
      ),
    };
  }

  get canDense(): boolean {
    if (this.index.dims <= 1 || this.index.embeddedCount <= 0 || !this.embeddingClient?.available) {
      return false;
    }
    for (const record of this.index.records) {
      const tagged = record.metadata['embeddingModel'];
      if (typeof tagged === 'string' && tagged !== '') {
        return tagged === this.embeddingClient.model;
      }
    }
    return true;
  }

  get canRerank(): boolean {
    return this.rerankClient?.available ?? false;
  }

  private ensureAuxiliaryIndexes(): HybridLexicalIndex {
    if (this.lexicalIndex !== null && this.cachedRecordCount === this.index.size) {
      return this.lexicalIndex;
    }
    const records = this.index.records;
    this.lexicalIndex = buildHybridLexicalIndex(records);
    this.scenarioMap = new Map();
    for (const rec of records) {
      const sid = rec.metadata.scenarioId ?? '';
      if (sid === '') continue;
      const groupKey = `${String(rec.metadata.region ?? '')}\u0000${sid}`;
      let list = this.scenarioMap.get(groupKey);
      if (list === undefined) {
        list = [];
        this.scenarioMap.set(groupKey, list);
      }
      list.push(rec);
    }
    this.cachedRecordCount = this.index.size;
    return this.lexicalIndex;
  }

  /**
   * Synchronous `ExemplarSource`-compatible search (lexical BM25 + entity tokens).
   */
  search(query: VectorSearchQuery, options: VectorSearchOptions = {}): VectorSearchHit[] {
    if (query.vector !== undefined && query.vector !== null && this.index.embeddedCount > 0) {
      return this.index.search(query, options);
    }
    const text = (query.text ?? '').trim();
    if (text === '' || this.index.size === 0) return [];
    const lex = this.ensureAuxiliaryIndexes();
    const scores = scoreBm25Hybrid(lex, [text], this.index.records);
    const topK = Math.max(1, options.topK ?? 8);
    const minScore = options.minScore ?? 0;
    const filter = options.filter;

    const hits: VectorSearchHit[] = [];
    for (let i = 0; i < this.index.records.length; i += 1) {
      const rec = this.index.records[i];
      const sc = scores[i] ?? 0;
      if (rec === undefined || sc <= 0 || sc < minScore) continue;
      if (filter !== undefined && !matchesFilterLite(rec.metadata, filter)) continue;
      hits.push({ record: rec, score: sc, denseScore: 0, lexicalScore: sc, source: 'lexical' });
    }
    hits.sort((a, b) => b.score - a.score || a.record.ordinal - b.record.ordinal);
    return hits.slice(0, topK);
  }

  /** Full adaptive 3-stage retrieval returning facet-separated sections. */
  async retrieve(req: RagRetrieveRequest): Promise<RagRetrieveResult> {
    if (req.signal?.aborted) throw req.signal.reason ?? new Error('RAG retrieval aborted');
    if (this.index.size === 0 || req.prompt.trim() === '') {
      return {
        mode: 'disabled',
        rerankMode: 'disabled',
        queries: [],
        candidateCount: 0,
        selectedCount: 0,
        expandedCount: 0,
        totalChars: 0,
        sections: { canonPlot: [], dialogueVoice: [], worldviewLore: [], directingPrecedents: [] },
        items: [],
      };
    }

    const lex = this.ensureAuxiliaryIndexes();
    const queries = buildQueries(req);
    const wantedChars = new Set<number>([
      ...(req.characterIds ?? []),
      ...resolveCharacterIdsFromHint(req.prompt),
    ]);
    const wantedBands = new Set<number>([
      ...(req.bandIds ?? []),
      ...resolveBandIdsFromHint(req.prompt),
    ]);

    const lexicalScores = scoreBm25Hybrid(lex, queries, this.index.records);
    const lexicalRank = rankTopIndices(lexicalScores, STAGE1_CHANNEL_TOP_K);

    // Optional dense recall channel (skipped cleanly when dims=1 or unconfigured)
    let mode: RagMode = 'lexical_fallback';
    const denseScoreMap = new Map<number, number>();
    const denseRank: number[] = [];
    if (this.canDense && this.embeddingClient !== undefined) {
      try {
        const embedRes = await this.embeddingClient.embed(queries.slice(0, 2), {
          isQuery: true,
          ...(req.signal === undefined ? {} : { signal: req.signal }),
        });
        if (req.signal?.aborted) throw req.signal.reason ?? new Error('RAG retrieval aborted');
        const validVec = embedRes.vectors.find((v) => v.length === this.index.dims);
        if (validVec !== undefined) {
          const hits = this.index.searchDense(validVec, {
            topK: STAGE1_CHANNEL_TOP_K,
            minScore: 0.05,
          });
          for (const h of hits) {
            denseScoreMap.set(h.record.ordinal, h.denseScore);
            denseRank.push(h.record.ordinal);
          }
          if (denseRank.length > 0) mode = 'hybrid';
        }
      } catch (error) {
        if (req.signal?.aborted) throw req.signal.reason ?? error;
        this.logger?.warn?.(
          `[rag] dense embedding fallback to lexical: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // RRF fusion across lexical + dense channels + cast/band affinity channel
    const rrf = new Map<number, number>();
    const bumpRrf = (ord: number, rank: number, weight = 1): void => {
      rrf.set(ord, (rrf.get(ord) ?? 0) + weight / (RRF_K + rank + 1));
    };
    lexicalRank.forEach((ord, r) => bumpRrf(ord, r, 1.0));
    denseRank.forEach((ord, r) => bumpRrf(ord, r, 1.25));

    // Seed affinity-matching records if neither channel touched them yet (small candidate top-up)
    const poolRows = new Set<number>(rrf.keys());
    const scoredCandidates: {
      record: VectorIndexRecord;
      rrfScore: number;
      lexicalScore: number;
      denseScore: number;
      affinity: number;
      combined: number;
      rerankScore?: number;
    }[] = [];

    for (const ord of poolRows) {
      const rec = this.index.records[ord];
      if (rec === undefined) continue;
      const lexS = lexicalScores[ord] ?? 0;
      const denseS = denseScoreMap.get(ord) ?? 0;
      const aff = affinityScore(rec, wantedChars, wantedBands, req.stage);
      const rrfS = rrf.get(ord) ?? 0;
      const combined = rrfS * 35 + lexS * 0.45 + denseS * 0.45 + aff;
      scoredCandidates.push({
        record: rec,
        rrfScore: rrfS,
        lexicalScore: lexS,
        denseScore: denseS,
        affinity: aff,
        combined,
      });
    }

    scoredCandidates.sort((a, b) => b.combined - a.combined || a.record.ordinal - b.record.ordinal);
    const pool = scoredCandidates.slice(0, this.candidatePool);

    // Stage 2: optional cross-encoder rerank
    let rerankMode: RerankMode = 'disabled';
    let rerankModel: string | undefined;
    let rerankLatencyMs: number | undefined;
    if (this.canRerank && this.rerankClient !== undefined && pool.length > 1) {
      try {
        const rr = await this.rerankClient.rerank({
          query: req.prompt,
          documents: pool.map((c) => c.record.text.slice(0, 1200)),
          topN: pool.length,
          ...(req.signal === undefined ? {} : { signal: req.signal }),
        });
        if (req.signal?.aborted) throw req.signal.reason ?? new Error('RAG retrieval aborted');
        if (!Array.isArray(rr.results) || rr.results.length !== pool.length) {
          throw new Error('Rerank response coverage mismatch');
        }
        const scoreByIndex = new Map<number, number>();
        for (const row of rr.results) {
          if (
            row === null ||
            typeof row !== 'object' ||
            !Number.isInteger(row.index) ||
            row.index < 0 ||
            row.index >= pool.length ||
            scoreByIndex.has(row.index) ||
            !Number.isFinite(row.score)
          ) {
            throw new Error('Rerank response contains invalid or duplicate indices');
          }
          scoreByIndex.set(row.index, row.score);
        }
        for (let i = 0; i < pool.length; i += 1) {
          const item = pool[i]!;
          const score = scoreByIndex.get(i) ?? 0;
          item.rerankScore = score;
          item.combined = score * 0.68 + clamp(item.combined, 0, 1.5) * 0.22 + item.affinity * 0.5;
        }
        rerankModel = rr.model;
        rerankLatencyMs = rr.latencyMs;
        rerankMode = 'reranked';
        pool.sort((a, b) => b.combined - a.combined || a.record.ordinal - b.record.ordinal);
      } catch (error) {
        if (req.signal?.aborted) throw req.signal.reason ?? error;
        rerankMode = 'fallback';
        this.logger?.warn?.(
          `[rag] rerank fallback to stage-1 order: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Stage 3: facet selection with overlap dedup & character budget
    const maxChunks =
      req.maxChunks !== undefined && Number.isFinite(req.maxChunks)
        ? Math.max(1, Math.min(64, Math.floor(req.maxChunks)))
        : 8;
    const maxCharBudget =
      req.maxCharBudget !== undefined && Number.isFinite(req.maxCharBudget)
        ? Math.max(200, Math.min(200_000, Math.floor(req.maxCharBudget)))
        : 4200;
    const quotas = stageQuotas(req.stage, maxChunks, maxCharBudget);
    const sections: RagSections = {
      canonPlot: [],
      dialogueVoice: [],
      worldviewLore: [],
      directingPrecedents: [],
    };
    const bucketFor = (sk: RagSourceKind): RagExcerpt[] => {
      if (sk === 'dialogue_voice') return sections.dialogueVoice;
      if (sk === 'worldview_lore') return sections.worldviewLore;
      if (sk === 'directing_precedent') return sections.directingPrecedents;
      return sections.canonPlot;
    };

    const selected: RagExcerpt[] = [];
    const usedCharsByKind = new Map<RagSourceKind, number>();
    const selectedCountByKind = new Map<RagSourceKind, number>();
    const selectedCountByStory = new Map<string, number>();
    let totalChars = 0;

    // Base relevance excludes affinity bonuses so familiar characters cannot sneak
    // irrelevant passages past relative/elbow cuts.
    const rerankScoringActive = rerankMode === 'reranked';
    const baseRelevanceOf = (c: (typeof pool)[number]): number => {
      if (
        rerankScoringActive &&
        typeof c.rerankScore === 'number' &&
        Number.isFinite(c.rerankScore)
      ) {
        return clamp(c.rerankScore, 0, 1);
      }
      return clamp(Math.max(c.lexicalScore, c.denseScore), 0, 1);
    };
    const passesRerankFloor = (c: (typeof pool)[number]): boolean => {
      if (!rerankScoringActive) return true; // never apply rerank floor to lexical fallback
      return (
        typeof c.rerankScore === 'number' &&
        Number.isFinite(c.rerankScore) &&
        c.rerankScore >= this.stage3.rerankMinScore
      );
    };

    // Group top base relevance and previous-group-neighbor base relevance per sourceKind.
    const groupTopByKind = new Map<RagSourceKind, number>();
    const prevBaseByOrdinal = new Map<number, number>();
    const lastBaseInGroup = new Map<RagSourceKind, number>();
    for (const c of pool) {
      if (!passesRerankFloor(c)) continue;
      const sk = inferSourceKind(c.record.metadata);
      const base = baseRelevanceOf(c);
      if (base > (groupTopByKind.get(sk) ?? 0)) groupTopByKind.set(sk, base);
      prevBaseByOrdinal.set(c.record.ordinal, lastBaseInGroup.get(sk) ?? base);
      lastBaseInGroup.set(sk, base);
    }

    const diversityKeyOf = (c: (typeof pool)[number]): string => {
      const sid = (c.record.metadata.scenarioId ?? '').trim();
      if (sid !== '' && !sid.startsWith('persona:')) return `story:${sid}`;
      // Persona / missing-scenario chunks are bucketed by persona identity, not collapsed
      // into a single shared story bucket.
      const cid = c.record.metadata.characterIds?.[0];
      const label = c.record.metadata['charLabels'];
      const personaPart =
        cid !== undefined
          ? `cid:${cid}`
          : typeof label === 'string' && label !== ''
            ? `label:${label}`
            : sid !== ''
              ? `sid:${sid}`
              : `id:${c.record.id}`;
      return `persona:${personaPart}`;
    };

    for (const c of pool) {
      if (selected.length >= maxChunks || totalChars >= maxCharBudget) break;
      if (!passesRerankFloor(c)) continue;
      const sk = inferSourceKind(c.record.metadata);
      const quota = quotas.find((q) => q.kind === sk);
      if (quota === undefined) continue;
      const bucket = bucketFor(sk);
      const usedKind = usedCharsByKind.get(sk) ?? 0;
      if (bucket.length >= quota.slots || usedKind >= quota.charCap) continue;

      const base = baseRelevanceOf(c);
      if (base <= 0) continue;

      const diversityKey = diversityKeyOf(c);
      if ((selectedCountByStory.get(diversityKey) ?? 0) >= this.stage3.maxPerStory) continue;

      const selectedInKind = selectedCountByKind.get(sk) ?? 0;
      if (selectedInKind >= this.stage3.minPerKind) {
        const groupTop = groupTopByKind.get(sk) ?? base;
        const prevBase = prevBaseByOrdinal.get(c.record.ordinal) ?? base;
        if (
          base < groupTop * this.stage3.relativeDropRatio ||
          (this.stage3.elbowDropDelta > 0 && prevBase - base >= this.stage3.elbowDropDelta)
        ) {
          continue;
        }
      }

      if (
        selected.some((s) => jaccardSimilarity(s.text, c.record.text) >= JACCARD_DEDUP_THRESHOLD)
      ) {
        continue;
      }

      const excerpt: RagExcerpt = {
        id: c.record.id,
        ordinal: c.record.ordinal,
        sourceKind: sk,
        scenarioId: c.record.metadata.scenarioId ?? '',
        kind: c.record.metadata.kind ?? '',
        text: c.record.text,
        metadata: c.record.metadata,
        score: Math.round(c.combined * 1000) / 1000,
        denseScore: Math.round(c.denseScore * 1000) / 1000,
        lexicalScore: Math.round(c.lexicalScore * 1000) / 1000,
        affinityScore: Math.round(c.affinity * 1000) / 1000,
        ...(c.rerankScore === undefined
          ? {}
          : { rerankScore: Math.round(c.rerankScore * 1000) / 1000 }),
      };
      bucket.push(excerpt);
      selected.push(excerpt);
      usedCharsByKind.set(sk, usedKind + excerpt.text.length);
      selectedCountByKind.set(sk, selectedInKind + 1);
      selectedCountByStory.set(diversityKey, (selectedCountByStory.get(diversityKey) ?? 0) + 1);
      totalChars += excerpt.text.length;
    }

    // Optional ±1 adjacent-chunk context expansion on the top canon/dialogue item
    let expandedCount = 0;
    if (req.expandContext !== false && totalChars < maxCharBudget * 0.9 && selected.length > 0) {
      const top = selected.find(
        (s) => s.sourceKind === 'canon_story' || s.sourceKind === 'dialogue_voice',
      );
      if (top !== undefined && top.scenarioId !== '') {
        const siblings = this.expandScenario(top.scenarioId, top.ordinal, 1);
        for (const sib of siblings) {
          if (sib.ordinal === top.ordinal) continue;
          if (totalChars + sib.text.length > maxCharBudget) break;
          if (selected.some((s) => s.ordinal === sib.ordinal)) continue;
          const sibExcerpt: RagExcerpt = {
            id: sib.id,
            ordinal: sib.ordinal,
            sourceKind: inferSourceKind(sib.metadata),
            scenarioId: sib.metadata.scenarioId ?? '',
            kind: sib.metadata.kind ?? '',
            text: sib.text,
            metadata: sib.metadata,
            score: top.score * 0.85,
            denseScore: 0,
            lexicalScore: 0,
            affinityScore: 0,
          };
          bucketFor(sibExcerpt.sourceKind).push(sibExcerpt);
          selected.push(sibExcerpt);
          totalChars += sibExcerpt.text.length;
          expandedCount += 1;
        }
      }
    }

    return {
      mode,
      rerankMode,
      ...(rerankModel === undefined ? {} : { rerankModel }),
      ...(rerankLatencyMs === undefined ? {} : { rerankLatencyMs }),
      queries,
      candidateCount: pool.length,
      selectedCount: selected.length,
      expandedCount,
      totalChars,
      sections,
      items: selected,
    };
  }

  /** Return neighboring chunks inside the same region and `scenarioId`. */
  expandScenario(scenarioId: string, aroundOrdinal: number, radius = 1): VectorIndexRecord[] {
    this.ensureAuxiliaryIndexes();
    const safeRadius =
      Number.isFinite(radius) && radius >= 0 ? Math.min(50, Math.floor(radius)) : 1;
    const anchor = this.index.records[aroundOrdinal];
    let list: VectorIndexRecord[] | undefined;
    if (anchor !== undefined && (anchor.metadata.scenarioId ?? '') === scenarioId) {
      const key = `${String(anchor.metadata.region ?? '')}\u0000${scenarioId}`;
      list = this.scenarioMap.get(key);
    } else {
      for (const candidate of this.scenarioMap.values()) {
        if ((candidate[0]?.metadata.scenarioId ?? '') === scenarioId) {
          list = candidate;
          break;
        }
      }
    }
    if (list === undefined || list.length === 0) return [];
    const pos = list.findIndex((r) => r.ordinal === aroundOrdinal);
    if (pos < 0) return list.slice(0, Math.min(list.length, safeRadius * 2 + 1));
    const start = Math.max(0, pos - safeRadius);
    const end = Math.min(list.length, pos + safeRadius + 1);
    return list.slice(start, end);
  }

  /** Summarize indexed scenarios/lore documents for inspection or debugging. */
  listStories(
    filter: { sourceKind?: RagSourceKind; bandId?: number; query?: string; limit?: number } = {},
  ): StoryListSummary[] {
    this.ensureAuxiliaryIndexes();
    const out: StoryListSummary[] = [];
    const q = (filter.query ?? '').trim().toLowerCase();
    for (const recs of this.scenarioMap.values()) {
      const first = recs[0];
      if (first === undefined) continue;
      const scenarioId = first.metadata.scenarioId ?? '';
      const sk = inferSourceKind(first.metadata);
      if (filter.sourceKind !== undefined && sk !== filter.sourceKind) continue;
      const bandIds = [...(first.metadata.bandIds ?? [])];
      if (filter.bandId !== undefined && !bandIds.includes(filter.bandId)) continue;
      if (
        q !== '' &&
        !scenarioId.toLowerCase().includes(q) &&
        !first.text.toLowerCase().includes(q)
      ) {
        continue;
      }
      out.push({
        scenarioId,
        sourceKind: sk,
        storyType: first.metadata.storyType ?? '',
        bandIds,
        characterIds: [...(first.metadata.characterIds ?? [])],
        location: first.metadata.location ?? '',
        chunkCount: recs.length,
      });
    }
    const limit =
      filter.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(0, Math.floor(filter.limit))
        : 50;
    return out.slice(0, limit);
  }
}

function rankTopIndices(scores: Float32Array, limit: number): number[] {
  const rows: { idx: number; score: number }[] = [];
  for (let i = 0; i < scores.length; i += 1) {
    const s = scores[i] ?? 0;
    if (s > 0) rows.push({ idx: i, score: s });
  }
  rows.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return rows.slice(0, limit).map((r) => r.idx);
}

function matchesFilterLite(metadata: ChunkMetadata, filter: VectorFilter): boolean {
  if (filter.bandId !== undefined && !(metadata.bandIds ?? []).includes(filter.bandId)) {
    return false;
  }
  if (
    filter.bandIds !== undefined &&
    filter.bandIds.length > 0 &&
    !filter.bandIds.some((id) => (metadata.bandIds ?? []).includes(id))
  ) {
    return false;
  }
  if (
    filter.characterId !== undefined &&
    !(metadata.characterIds ?? []).includes(filter.characterId)
  ) {
    return false;
  }
  if (
    filter.characterIds !== undefined &&
    filter.characterIds.length > 0 &&
    !filter.characterIds.some((id) => (metadata.characterIds ?? []).includes(id))
  ) {
    return false;
  }
  return true;
}

/** Format facet-separated RAG results into prompt sections. */
export function formatRagSectionsForPrompt(
  sections: RagSections,
  opts: { maxCharsPerSection?: number } = {},
): string {
  const cap = opts.maxCharsPerSection ?? 1400;
  const renderList = (title: string, items: readonly RagExcerpt[]): string => {
    if (items.length === 0) return '';
    const parts: string[] = [];
    let used = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item === undefined) continue;
      const body = item.text.slice(0, Math.min(750, Math.max(180, cap - used)));
      if (body.length === 0 || used >= cap) break;
      parts.push(`### ${title} ${i + 1}\n${body}`);
      used += body.length;
    }
    return parts.join('\n\n');
  };

  return [
    renderList('Canon Plot Reference', sections.canonPlot),
    renderList('Official Dialogue Voice', sections.dialogueVoice),
    renderList('Character & Band Lore', sections.worldviewLore),
    renderList('Official Directing Precedent', sections.directingPrecedents),
  ]
    .filter(Boolean)
    .join('\n\n');
}
