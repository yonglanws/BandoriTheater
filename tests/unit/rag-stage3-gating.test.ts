/**
 * Wave 2 P1-3 RAG Stage-3 relative/elbow cut, bge-safe rerank floor and
 * per-story diversity cap tests (clean-room B implementation).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { RagConfigSchema } from '../../src/common/configSchema.js';
import type { RerankClient } from '../../src/host/rag/rerankClient.js';
import { BandoriRagRetriever, RAG_STAGE3_DEFAULTS } from '../../src/host/rag/retriever.js';
import { Sq8VectorIndex, VECTOR_INDEX_MAGIC } from '../../src/host/rag/vectorIndex.js';

interface ChunkSpec {
  readonly id: string;
  readonly text: string;
  readonly scenarioId?: string;
  readonly sourceKind?: string;
  readonly kind?: string;
  readonly characterIds?: readonly number[];
  readonly charLabels?: string;
}

function makeIndex(chunks: readonly ChunkSpec[]): Sq8VectorIndex {
  const index = new Sq8VectorIndex(1); // dims=1 keeps dense channel off (lexical Stage 1)
  for (const chunk of chunks) {
    index.add(
      {
        id: chunk.id,
        text: chunk.text,
        metadata: {
          ...(chunk.scenarioId !== undefined ? { scenarioId: chunk.scenarioId } : {}),
          sourceKind: chunk.sourceKind ?? 'canon_story',
          kind: chunk.kind ?? 'scene',
          ...(chunk.characterIds !== undefined ? { characterIds: chunk.characterIds } : {}),
          ...(chunk.charLabels !== undefined ? { charLabels: chunk.charLabels } : {}),
          region: 'cn',
          bandIds: [45],
        },
      },
      null,
    );
  }
  return index;
}

function markerReranker(
  pairs: readonly { readonly marker: string; readonly score: number }[],
  fallback = 0.2,
): RerankClient {
  return {
    available: true,
    model: 'bge-reranker-v2-m3',
    rerank: async ({ documents }: { documents: readonly string[] }) => ({
      model: 'bge-reranker-v2-m3',
      latencyMs: 1,
      results: documents.map((doc, i) => {
        const hit = pairs.find((p) => doc.includes(p.marker));
        const score = hit !== undefined ? hit.score : fallback;
        return { index: i, rawScore: score, score };
      }),
    }),
  } as unknown as RerankClient;
}

describe('P1-3 config schema and defaults', () => {
  it('keeps RagConfigSchema defaults YAML-compatible while allowing optional overrides', () => {
    expect(RAG_STAGE3_DEFAULTS.rerankMinScore).toBe(0.12);
    expect(RAG_STAGE3_DEFAULTS.relativeDropRatio).toBe(0.75);
    expect(RAG_STAGE3_DEFAULTS.maxPerStory).toBe(2);
    const defaults = RagConfigSchema.parse({});
    expect('rerankMinScore' in defaults).toBe(false);
    expect('relativeDropRatio' in defaults).toBe(false);
    expect('maxPerStory' in defaults).toBe(false);
    const custom = RagConfigSchema.parse({
      rerankMinScore: 0.2,
      relativeDropRatio: 0.8,
      maxPerStory: 3,
    });
    expect(custom.rerankMinScore).toBe(0.2);
    expect(custom.relativeDropRatio).toBe(0.8);
    expect(custom.maxPerStory).toBe(3);
  });

  it('preserves BDTH vector magic and verifies P1-1/P1-2 are already present in B', () => {
    expect(VECTOR_INDEX_MAGIC).toBe('BDTH');
    const retrieverSrc = readFileSync(
      path.resolve(__dirname, '../../src/host/rag/retriever.ts'),
      'utf8',
    );
    expect(retrieverSrc).toContain("rerankMode = 'fallback'");
    expect(retrieverSrc).toContain('Rerank response coverage mismatch');
    const cacheSrc = readFileSync(
      path.resolve(__dirname, '../../src/host/rag/incrementalCache.ts'),
      'utf8',
    );
    expect(cacheSrc).toContain(
      'atomicWriteFile(binPath, this.slab.toBytes({ includeRecords: true }))',
    );
    expect(cacheSrc).toContain('fs.rm(path.join(cacheDir, EMBED_CACHE_INDEX)');
  });
});

describe('P1-3 lexical fallback weak/zero-hit gating', () => {
  it('returns far fewer than maxChunks for weak overlap and empty sections for zero hits (rerank fallback)', async () => {
    const chunks: ChunkSpec[] = [];
    // 3 strong matches sharing most query bigrams
    for (let i = 0; i < 3; i += 1) {
      chunks.push({
        id: `strong-${i}`,
        text: `天文台流星雨观测记录第${i}篇：夏夜星群与望远镜校准笔记${'独特点缀甲乙丙'.slice(0, 2)}${i === 0 ? '阿尔法' : i === 1 ? '贝塔伽' : '欧米伽'}`,
        scenarioId: `story-strong-${i}`,
      });
    }
    // 18 weak chunks sharing only a single incidental bigram ("记录") with many variants of other text
    for (let i = 0; i < 18; i += 1) {
      chunks.push({
        id: `weak-${i}`,
        text: `日常杂货采购清单编号${i}（${'黄瓜番茄土豆洋葱胡萝卜青椒茄子'.slice(i % 12, (i % 12) + 5)}）已记录归档`,
        scenarioId: `story-weak-${i}`,
      });
    }
    const index = makeIndex(chunks);
    const failingReranker = {
      available: true,
      model: 'bge-reranker-v2-m3',
      rerank: async () => {
        throw new Error('rerank backend offline');
      },
    } as unknown as RerankClient;
    const retriever = new BandoriRagRetriever({
      index,
      rerankClient: failingReranker,
      candidatePool: 32,
    });

    const weakRes = await retriever.retrieve({
      prompt: '天文台流星雨观测记录',
      stage: 'script',
      maxChunks: 8,
      expandContext: false,
    });
    expect(weakRes.rerankMode).toBe('fallback');
    expect(weakRes.selectedCount).toBeGreaterThanOrEqual(1);
    expect(weakRes.selectedCount).toBeLessThan(8);

    const zeroRes = await retriever.retrieve({
      prompt: '量子色动力学规范场论胶子',
      stage: 'script',
      maxChunks: 8,
      expandContext: false,
    });
    expect(zeroRes.rerankMode).toBe('disabled');
    expect(zeroRes.selectedCount).toBe(0);
    expect(zeroRes.items).toEqual([]);
    expect(zeroRes.sections.canonPlot).toEqual([]);
    expect(zeroRes.sections.dialogueVoice).toEqual([]);
    expect(zeroRes.sections.worldviewLore).toEqual([]);
    expect(zeroRes.sections.directingPrecedents).toEqual([]);
  });
});

describe('P1-3 bge-scale rerank floor and relative/elbow cuts', () => {
  // Distinct bodies (well below Jaccard 0.78 dedup) all sharing the query anchor "高松灯".
  const bgeChunks: readonly ChunkSpec[] = [
    { id: 'bge-0', text: '高松灯的星象笔记写满了夏季大三角与观测日期', scenarioId: 'ep-bge-0' },
    { id: 'bge-1', text: '高松灯练习吉他调弦时轻轻哼起新曲子的旋律', scenarioId: 'ep-bge-1' },
    { id: 'bge-2', text: '高松灯把夏日萤火标本夹进诗集扉页留作纪念', scenarioId: 'ep-bge-2' },
    { id: 'bge-3', text: '高松灯听着站台钟声回忆第一次登台那晚', scenarioId: 'ep-bge-3' },
    { id: 'bge-4', text: '高松灯在海边寄出一张贴着贝壳贴纸的明信片', scenarioId: 'ep-bge-4' },
    { id: 'bge-5', text: '高松灯深夜在便利店吃关东煮暖手看玻璃上的雾气', scenarioId: 'ep-bge-5' },
  ];
  const bgeMarkers = [
    { marker: '星象笔记', score: 0.35 },
    { marker: '吉他调弦', score: 0.33 },
    { marker: '萤火标本', score: 0.31 },
    { marker: '站台钟声', score: 0.29 },
    { marker: '明信片', score: 0.26 },
    { marker: '关东煮', score: 0.22 },
  ];

  it('keeps bge 0.22~0.35 distribution non-zero under default 0.12 floor and recalls all when relative cuts relaxed', async () => {
    const index = makeIndex(bgeChunks);
    const reranker = markerReranker(bgeMarkers);
    const defaultRetriever = new BandoriRagRetriever({ index, rerankClient: reranker });
    const defRes = await defaultRetriever.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(defRes.rerankMode).toBe('reranked');
    expect(defRes.candidateCount).toBe(6); // all 6 share query bigrams and enter pool
    expect(defRes.selectedCount).toBeGreaterThanOrEqual(3);

    const floorOnly = new BandoriRagRetriever({
      index,
      rerankClient: reranker,
      relativeDropRatio: 0,
      elbowDropDelta: 0,
    });
    const allRes = await floorOnly.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(allRes.selectedCount).toBe(6); // every 0.22..0.35 score >= default 0.12 floor
    expect(allRes.items.every((it) => (it.rerankScore ?? 0) >= 0.12)).toBe(true);
  });

  it('blocks bge scores with a high configured floor and cuts weak tails when relativeDropRatio is raised', async () => {
    const index = makeIndex(bgeChunks);
    const highFloor = new BandoriRagRetriever({
      index,
      rerankClient: markerReranker(bgeMarkers),
      rerankMinScore: 0.45,
    });
    const highRes = await highFloor.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(highRes.rerankMode).toBe('reranked');
    expect(highRes.selectedCount).toBe(0);

    // Strict relative cut with minPerKind=0 blocks weak tail; relaxed control keeps all 3.
    const top3Chunks = bgeChunks.slice(0, 3);
    const top3Index = makeIndex(top3Chunks);
    const top3Markers = bgeMarkers
      .slice(0, 3)
      .map((m, i) => ({ ...m, score: [0.8, 0.4, 0.39][i]! }));
    const strictRel = new BandoriRagRetriever({
      index: top3Index,
      rerankClient: markerReranker(top3Markers),
      minPerKind: 0,
      relativeDropRatio: 0.75,
      elbowDropDelta: 0.08,
    });
    const strictRes = await strictRel.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(strictRes.items.map((i) => i.rerankScore)).toEqual([0.8]);

    const relaxedRel = new BandoriRagRetriever({
      index: top3Index,
      rerankClient: markerReranker(top3Markers),
      minPerKind: 0,
      relativeDropRatio: 0,
      elbowDropDelta: 0,
    });
    const relaxedRes = await relaxedRel.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(relaxedRes.selectedCount).toBe(3);

    // Elbow delta: adjacent pool candidate drop >= elbowDropDelta skips that candidate (not break).
    const elbowMarkers = bgeMarkers
      .slice(0, 3)
      .map((m, i) => ({ ...m, score: [0.6, 0.48, 0.47][i]! }));
    const elbowOnly = new BandoriRagRetriever({
      index: top3Index,
      rerankClient: markerReranker(elbowMarkers),
      minPerKind: 1,
      relativeDropRatio: 0,
      elbowDropDelta: 0.1,
    });
    const elbowRes = await elbowOnly.retrieve({
      prompt: '高松灯 星象',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    const scores = elbowRes.items.map((i) => i.rerankScore ?? 0);
    expect(scores).toHaveLength(2); // one middle candidate after the elbow was skipped, tail still filled
    expect(scores[0]).toBe(0.6);
    expect(scores[1]!).toBeGreaterThan(0.45);
    expect(scores[1]!).toBeLessThan(0.49);
    expect(relaxedRes.selectedCount).toBe(3); // no-elbow control on overlapping prefix keeps all 3
  });

  it('never mixes affinity into relative gate base score', async () => {
    const chunks: ChunkSpec[] = [
      {
        id: 'plain-top',
        text: '天文观测笔记之一：星轨与望远镜参数校准详细记录',
        scenarioId: 's1',
        characterIds: [99], // character 99 not requested -> low affinity
      },
      {
        id: 'aff-weak-0',
        text: '天文社团茶话会的草莓蛋糕与红茶配方闲聊片段',
        scenarioId: 's-aff-0',
        characterIds: [36, 37], // wanted chars -> affinity bonus
      },
      {
        id: 'aff-weak-1',
        text: '天文同好午休时分享手冲咖啡和肉桂卷香气日常',
        scenarioId: 's-aff-1',
        characterIds: [36, 37],
      },
      {
        id: 'aff-weak-2',
        text: '天文社办公室窗台上柠檬汽水和薄荷饼干摆盘照',
        scenarioId: 's-aff-2',
        characterIds: [36, 37],
      },
    ];
    const index = makeIndex(chunks);
    const reranker = markerReranker([{ marker: '星轨', score: 0.6 }], 0.22);
    const retriever = new BandoriRagRetriever({ index, rerankClient: reranker });
    const res = await retriever.retrieve({
      prompt: '天文观测笔记 星轨',
      stage: 'script',
      characterIds: [36, 37],
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(res.candidateCount).toBe(4); // all 4 in pool (control non-vacuity)
    expect(res.items.some((it) => it.id === 'plain-top')).toBe(true);
    // affinity-weak items (0.22 < 0.6*0.75 = 0.45) are skipped despite affinity bonus.
    expect(res.items.some((it) => it.id.startsWith('aff-weak'))).toBe(false);

    // Without relative gate all 4 are recallable (proves exclusion above came from base-score gate).
    const ungated = new BandoriRagRetriever({
      index,
      rerankClient: reranker,
      relativeDropRatio: 0,
      elbowDropDelta: 0,
      minPerKind: 0,
    });
    const ungatedRes = await ungated.retrieve({
      prompt: '天文观测笔记 星轨',
      stage: 'script',
      characterIds: [36, 37],
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(ungatedRes.selectedCount).toBe(4);
  });
});

describe('P1-3 per-story diversity cap and persona bucketing', () => {
  it('caps one scenarioId at maxPerStory (default 2) while allowing other episodes to fill', async () => {
    // All 9 share prefix "天文台日志" (query tokens) and distinct bodies, in distinct scenarios.
    const bodies = [
      '狮子座流星雨初现时的光度变化与爆发时刻推算',
      '赤道仪极轴微调步骤与北极星偏移量校正心得',
      '月掩星时刻测算误差来源分析与秒表校准方法',
      '暗适应红光手电亮度档位选择与夜间护眼常识',
      '星图罗盘方位角对照表绘制与磁偏角修正记录',
      '野外观测防寒羽绒服与镜头除露水加热带使用',
      '傍晚云层厚度目测分级与流星雨观测概率评估',
      '双筒望远镜倍率选择对疏散星团观测效果比较',
      '新月前后月相亮度和深空天体曝光时间对应表',
    ];
    const chunks: ChunkSpec[] = bodies.map((body, i) => ({
      id: `div-${i}`,
      text: `天文台日志第${i}篇：${body}`,
      scenarioId: i < 6 ? 'ep-main' : `ep-other-${i - 5}`,
    }));
    const index = makeIndex(chunks);
    // Flat rerank scores so relative/elbow cuts do not interfere with maxPerStory assertion.
    const flatReranker: RerankClient = {
      available: true,
      model: 'bge-reranker-v2-m3',
      rerank: async ({ documents }: { documents: readonly string[] }) => ({
        model: 'bge-reranker-v2-m3',
        latencyMs: 1,
        results: documents.map((_doc, i) => ({ index: i, rawScore: 0.35, score: 0.35 })),
      }),
    } as unknown as RerankClient;
    const retriever = new BandoriRagRetriever({
      index,
      rerankClient: flatReranker,
      candidatePool: 32,
    });
    const res = await retriever.retrieve({
      prompt: '天文台日志',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(res.candidateCount).toBe(9);
    const fromMain = res.items.filter((it) => it.scenarioId === 'ep-main');
    expect(fromMain.length).toBe(2);
    expect(res.selectedCount).toBe(5); // 2 from ep-main + 1 from each of 3 other episodes
    expect(new Set(res.items.map((it) => it.scenarioId)).size).toBe(4);

    // Custom maxPerStory = 1 also honored.
    const retriever1 = new BandoriRagRetriever({
      index,
      rerankClient: flatReranker,
      maxPerStory: 1,
    });
    const res1 = await retriever1.retrieve({
      prompt: '天文台日志',
      stage: 'script',
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    expect(res1.items.filter((it) => it.scenarioId === 'ep-main')).toHaveLength(1);
    expect(res1.selectedCount).toBe(4);
  });

  it('buckets missing/persona scenarioIds by persona id instead of collapsing all personas together', async () => {
    const chunks: ChunkSpec[] = [
      {
        id: 'p-tomori-a',
        text: '高松灯喜欢收集路边的石头并把心情写进笔记本第一页',
        scenarioId: '',
        sourceKind: 'worldview_lore',
        kind: 'persona',
        characterIds: [36],
        charLabels: '高松灯',
      },
      {
        id: 'p-tomori-b',
        text: '高松灯在RiNG咖啡厅角落安静读诗集的习惯细节描写',
        scenarioId: '',
        sourceKind: 'worldview_lore',
        kind: 'persona',
        characterIds: [36],
        charLabels: '高松灯',
      },
      {
        id: 'p-anon-a',
        text: '千早爱音挑选粉色吉他拨片与演出服的审美偏好说明',
        scenarioId: '',
        sourceKind: 'worldview_lore',
        kind: 'persona',
        characterIds: [37],
        charLabels: '千早爱音',
      },
      {
        id: 'p-anon-b',
        text: '千早爱音练习吉他指法时容易紧张出汗的幕后小故事',
        scenarioId: '',
        sourceKind: 'worldview_lore',
        kind: 'persona',
        characterIds: [37],
        charLabels: '千早爱音',
      },
    ];
    const index = makeIndex(chunks);
    const flatReranker: RerankClient = {
      available: true,
      model: 'bge-reranker-v2-m3',
      rerank: async ({ documents }: { documents: readonly string[] }) => ({
        model: 'bge-reranker-v2-m3',
        latencyMs: 1,
        results: documents.map((_d, i) => ({ index: i, rawScore: 0.33, score: 0.33 })),
      }),
    } as unknown as RerankClient;
    const retriever = new BandoriRagRetriever({ index, rerankClient: flatReranker });
    const res = await retriever.retrieve({
      prompt: '高松灯 千早爱音 习惯',
      stage: 'plan',
      characterIds: [36, 37],
      maxChunks: 16,
      maxCharBudget: 50_000,
      expandContext: false,
    });
    const ids = res.items.map((it) => it.id).sort();
    expect(ids).toEqual(['p-anon-a', 'p-anon-b', 'p-tomori-a', 'p-tomori-b']);
  });
});
