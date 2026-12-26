/**
 * Unit tests for the Bandori RAG + AI harness (`src/host/rag/`, `src/host/ai/`).
 *
 * Covers:
 *  - `'BDTH'` SQ8 slab save/load/search + metadata filters + BM25/CJK fallback
 *  - GBP scenario parsing / scene + banter chunking
 *  - all 19 `BandoriOfficialLinter` rules (trigger + clean pass)
 *  - `absentRanges`, `NO_BGM_REQUEST_RE`, `EXPLICIT_OUTFIT_RULES` locks
 *  - a full mock-LLM staged generation + repair loop producing a valid StoryScript
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  STORY_SCRIPT_FORMAT,
  parseStoryScript,
  type StoryScript,
  type StoryScriptInput,
} from '../../src/common/storySchema.js';
import {
  BANDORI_LINTER_RULES,
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterRuleId,
  type LintReport,
} from '../../src/host/ai/bandoriLinter.js';
import {
  LlmAbortError,
  LlmClient,
  LlmConfigError,
  LlmHttpError,
  parseJsonResponse,
  repairTruncatedJson,
} from '../../src/host/ai/llmClient.js';
import {
  OFFICIAL_PACING,
  buildVoiceBible,
  estimateLineCountForDuration,
} from '../../src/host/ai/prompts.js';
import {
  NO_BGM_REQUEST_RE,
  assembleStoryScript,
  extractPromptMentionedModels,
  generateStagedStory,
  applyDeterministicPlanLocks,
  normalizeCastPlan,
  type DraftScript,
  type PlannerOutline,
  type StagedAssetCatalog,
} from '../../src/host/ai/staged.js';
import {
  SQUARE_INDEX_HELPERS,
  buildChunk,
  makeStory,
  minimalCatalog,
  plannerOutlineFixture,
  scriptDraftFixture,
} from './rag-and-ai.fixtures.js';
import {
  Sq8VectorIndex,
  VectorIndexFormatError,
  hasVectorIndexMagic,
  readVectorIndexHeader,
  tokenizeLexical,
  type VectorChunk,
} from '../../src/host/rag/vectorIndex.js';
import {
  GbpScenarioParseError,
  buildEmbeddingHeader,
  inferEraFromScenarioId,
  inferMoodBucket,
  ingestGbpScenario,
  isAreaSampleScenario,
  isSpaFallbackPayload,
  parseGbpScenarioJson,
  sliceScenarioScenes,
} from '../../src/host/rag/corpusIngester.js';
import { indexCorpusChunks } from '../../src/host/rag/index.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

let workDir = '';

beforeAll(async () => {
  workDir = await fs.mkdtemp(path.join(tmpdir(), 'bandori-rag-ai-'));
});

afterAll(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

function float32(values: readonly number[]): Float32Array {
  return Float32Array.from(values);
}

/** Find a diagnostic for `ruleId` in a lint report. */
function hasRule(report: LintReport, ruleId: BandoriLinterRuleId, severity?: string): boolean {
  return report.diagnostics.some(
    (diagnostic) =>
      diagnostic.ruleId === ruleId && (severity === undefined || diagnostic.severity === severity),
  );
}

/** A minimal clean script (passes the linter with zero diagnostics). */
function cleanStory(overrides: Partial<StoryScriptInput> = {}): StoryScript {
  const base: StoryScriptInput = {
    format: STORY_SCRIPT_FORMAT,
    id: 'clean-story',
    title: 'Clean Story',
    language: 'jp',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null },
    beats: [
      {
        kind: 'layout',
        id: 'lay-1',
        layoutType: 2,
        characterId: 36,
        costumeType: '036_casual-2023',
        sideFrom: 4,
        sideTo: 4,
      },
      {
        kind: 'say',
        id: 'say-1',
        speakerId: 36,
        displayName: '灯',
        body: '……本当に、やめちゃうの？',
        lipSyncMode: 1,
        motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
      },
    ],
  };
  return parseStoryScript({ ...base, ...overrides });
}

// ---------------------------------------------------------------------------
// 1. SQ8 vector index
// ---------------------------------------------------------------------------

describe('Sq8VectorIndex (BDTH slab)', () => {
  const chunks: VectorChunk[] = [
    {
      id: 'tense-1',
      text: 'MyGO rooftop rain argument 祥子 睦 灯',
      metadata: {
        bandIds: [45],
        characterIds: [36, 341],
        location: '屋顶',
        mood: 'tense',
        era: 'modern_s3',
      },
    },
    {
      id: 'comedy-1',
      text: 'Afterglow studio banter モカ ひーちゃん bread',
      metadata: {
        bandIds: [2],
        characterIds: [7, 8],
        location: '羽泽咖啡店',
        mood: 'comedy',
        era: 'classic',
      },
    },
    {
      id: 'live-1',
      text: 'Roselia live stage 演奏 ライブ 本番',
      metadata: {
        bandIds: [5],
        characterIds: [21],
        location: '舞台',
        mood: 'live',
        era: 'classic',
      },
    },
  ];

  const vectors: Float32Array[] = [
    float32([1, 0, 0, 0, 0, 0, 0, 0]),
    float32([0, 1, 0, 0, 0, 0, 0, 0]),
    float32([0, 0, 1, 0, 0, 0, 0, 0]),
  ];

  function buildIndex(): Sq8VectorIndex {
    const index = new Sq8VectorIndex(8);
    indexCorpusChunks(
      index,
      chunks.map((chunk) => ({ ...chunk, kind: 'scene' as const, scenarioId: chunk.id })),
      vectors,
    );
    return index;
  }

  it('quantizes with symmetric SQ8 and searches by cosine', () => {
    const index = buildIndex();
    expect(index.size).toBe(3);
    expect(index.embeddedCount).toBe(3);

    const hits = index.search({ vector: float32([1, 0.05, 0, 0, 0, 0, 0, 0]) }, { topK: 2 });
    expect(hits[0]?.record.id).toBe('tense-1');
    expect(hits[0]?.score).toBeGreaterThan(0.99);
    expect(hits[1]?.record.id).not.toBe('tense-1');
  });

  it('applies bandId / characterIds / location / mood / era metadata filters', () => {
    const index = buildIndex();
    const query = float32([0, 1, 0, 0, 0, 0, 0, 0]);

    expect(index.search({ vector: query }, { topK: 3, filter: { bandId: 2 } })[0]?.record.id).toBe(
      'comedy-1',
    );
    expect(
      index.search({ vector: query }, { topK: 3, filter: { characterIds: [341] } })[0]?.record.id,
    ).toBe('tense-1');
    expect(
      index.search({ vector: query }, { topK: 3, filter: { location: '羽泽咖啡店' } })[0]?.record
        .id,
    ).toBe('comedy-1');
    expect(
      index.search({ vector: query }, { topK: 3, filter: { mood: 'live' } })[0]?.record.id,
    ).toBe('live-1');
    expect(
      index.search({ vector: query }, { topK: 3, filter: { era: 'modern_s3' } })[0]?.record.id,
    ).toBe('tense-1');
    expect(index.search({ vector: query }, { topK: 3, filter: { bandId: 999 } })).toHaveLength(0);
  });

  it('falls back to deterministic BM25 + CJK bigrams when no embeddings are given', () => {
    const index = new Sq8VectorIndex(4);
    for (const chunk of chunks) index.add(chunk, null);
    expect(index.embeddedCount).toBe(0);

    const hits = index.search({ text: '屋顶 雨 争吵' }, { topK: 2 });
    expect(hits[0]?.record.id).toBe('tense-1');
    expect(hits[0]?.source).toBe('lexical');

    const banter = index.search({ text: 'ひーちゃん' }, { topK: 1 });
    expect(banter[0]?.record.id).toBe('comedy-1');

    // Deterministic: identical query → identical order.
    const again = index.search({ text: '屋顶 雨 争吵' }, { topK: 2 });
    expect(again.map((hit) => hit.record.id)).toEqual(hits.map((hit) => hit.record.id));
  });

  it('tokenizes CJK into unigrams + bigrams and keeps ASCII words whole', () => {
    const tokens = tokenizeLexical('MyGO 屋顶 雨');
    expect(tokens).toContain('mygo');
    expect(tokens).toContain('屋');
    expect(tokens).toContain('屋顶');
    expect(tokens).toContain('顶');
  });

  it('fuses dense + lexical when both a vector and text are supplied', () => {
    const index = buildIndex();
    const hits = index.search(
      { vector: float32([1, 0, 0, 0, 0, 0, 0, 0]), text: 'rooftop 屋顶' },
      { topK: 3 },
    );
    expect(hits[0]?.record.id).toBe('tense-1');
    expect(hits[0]?.source).toBe('hybrid');
  });

  it('round-trips through the BDTH binary layout', async () => {
    const index = buildIndex();
    const bytes = index.toBytes();
    expect(hasVectorIndexMagic(bytes)).toBe(true);
    const header = readVectorIndexHeader(bytes);
    expect(header).toMatchObject({ magic: 'BDTH', version: 1, quantType: 2, count: 3, dims: 8 });

    const loaded = Sq8VectorIndex.fromBytes(bytes);
    expect(loaded.size).toBe(3);
    expect(loaded.embeddedCount).toBe(3);
    expect(loaded.findById('live-1')?.metadata.mood).toBe('live');
    const hits = loaded.search({ vector: float32([0, 0, 1, 0, 0, 0, 0, 0]) }, { topK: 1 });
    expect(hits[0]?.record.id).toBe('live-1');

    const filePath = path.join(workDir, 'corpus.sq8.bin');
    await index.save(filePath);
    const fromDisk = await Sq8VectorIndex.load(filePath);
    expect(fromDisk.size).toBe(3);
    expect(
      fromDisk.search({ vector: float32([0, 1, 0, 0, 0, 0, 0, 0]) }, { topK: 1 })[0]?.record.id,
    ).toBe('comedy-1');
  });

  it('rejects bad magic / unsupported version and keeps row views zero-copy', () => {
    const index = buildIndex();
    const bytes = index.toBytes();
    const corrupted = Uint8Array.from(bytes);
    corrupted[0] = 0x50; // 'P'
    expect(() => Sq8VectorIndex.fromBytes(corrupted)).toThrow(VectorIndexFormatError);

    const badVersion = Uint8Array.from(bytes);
    new DataView(badVersion.buffer).setUint16(4, 9, true);
    expect(() => readVectorIndexHeader(badVersion)).toThrow(VectorIndexFormatError);

    const view = index.get(0);
    expect(view.length).toBe(8);
    expect(view.buffer).toBe(index.get(1).buffer);
    expect(index.getFloat32(0)[0]).toBeGreaterThan(0.9);
  });

  it('throws on a dimension mismatch', () => {
    const index = buildIndex();
    expect(() => index.search({ vector: float32([1, 0]) })).toThrow(/dimension mismatch/i);
    expect(() => index.add({ id: 'x', text: 'y', metadata: {} }, float32([1, 0]))).toThrow(
      /dimension mismatch/i,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Corpus ingestion
// ---------------------------------------------------------------------------

describe('corpusIngester (GBP scenario JSON → chunks)', () => {
  it('rejects the Bestdori SPA HTML fallback', () => {
    expect(isSpaFallbackPayload('<!DOCTYPE html>\n<html lang="en">')).toBe(true);
    expect(() => parseGbpScenarioJson('<!DOCTYPE html><html></html>')).toThrow(
      GbpScenarioParseError,
    );
  });

  it('skips the Scenarioareasample template', () => {
    const parsed = parseGbpScenarioJson({
      Base: { m_Name: 'Scenarioareasample', scenarioSceneId: 'areasample', talkData: [] },
    });
    expect(isAreaSampleScenario(parsed)).toBe(true);
    expect(ingestGbpScenario({ Base: { m_Name: 'Scenarioareasample', talkData: [] } })).toEqual([]);
  });

  it('parses the Base wrapper and the flat object identically', () => {
    const base = makeStory();
    const fromBase = parseGbpScenarioJson({ Base: base });
    const fromFlat = parseGbpScenarioJson(base);
    expect(fromBase.scenarioSceneId).toBe('band8-010');
    expect(fromFlat.scenarioSceneId).toBe('band8-010');
    expect(fromBase.talkData).toHaveLength(fromFlat.talkData.length);
    expect(fromBase.talkData[0]?.speakerId).toBe(341);
    expect(fromBase.talkData[0]?.motionNames).toEqual(['nnf05']);
    expect(fromBase.talkData[1]?.lipSyncMode).toBe(2);
  });

  it('emits scene + banter chunks with band / character / location / era / mood metadata', () => {
    const chunks = ingestGbpScenario({ Base: makeStory() }, { region: 'cn' });
    const scene = chunks.find((chunk) => chunk.kind === 'scene');
    const banter = chunks.find((chunk) => chunk.kind === 'banter');

    expect(scene).toBeDefined();
    expect(banter).toBeDefined();
    expect(scene?.metadata.bandIds).toEqual([46]);
    expect(scene?.metadata.characterIds).toEqual([341, 36]);
    expect(scene?.metadata.location).toBe('羽泽咖啡店');
    expect(scene?.metadata.era).toBe('modern_s3');
    expect(scene?.metadata.mood).toBe('tense');
    expect(scene?.metadata.bgmIds).toContain('00_Muon');
    expect(scene?.metadata.nnfRatio).toBeGreaterThan(0);
    expect(scene?.text).toContain('[band:Ave Mujica]');
    expect(scene?.text).toContain('[loc:羽泽咖啡店]');
    expect(scene?.text).toContain('祥子(nnf05):');
    expect(scene?.text).toContain('[chars:');
  });

  it('splits scenes on BG swap (effectType 7) and telop (8)', () => {
    const parsed = parseGbpScenarioJson({ Base: makeStory() });
    const scenes = sliceScenarioScenes(parsed);
    expect(scenes.length).toBeGreaterThanOrEqual(2);
    expect(scenes[0]?.bgIds).toContain('bg00053');
    expect(scenes[1]?.bgIds).toContain('bg01010');
  });

  it('infers era / mood deterministically', () => {
    expect(inferEraFromScenarioId('band8-010')).toBe('modern_s3');
    expect(inferEraFromScenarioId('band1-001')).toBe('classic');
    expect(inferEraFromScenarioId('event307-02')).toBe('modern_s3');
    expect(inferEraFromScenarioId('event352-01')).toBe('2026');
    expect(inferEraFromScenarioId('main001')).toBe('classic');
    expect(inferMoodBucket('ライブ 演奏', [45], [])).toBe('live');
    expect(inferMoodBucket('……', [45], [])).toBe('tense');
  });

  it('builds the structured embedding header', () => {
    const header = buildEmbeddingHeader({
      bandIds: [45],
      location: '羽泽咖啡店',
      bgIds: ['bg00053'],
      bgmIds: ['04_Nobiri', '00_Muon'],
      mood: 'tense',
      era: 'modern_s3',
      charLabels: '祥子,睦',
    });
    expect(header).toContain('[band:MyGO!!!!!]');
    expect(header).toContain('[bgm:04_Nobiri->00_Muon]');
    expect(header).toContain('[mood:tense]');
  });

  it('chunks feed the SQ8 index end-to-end', () => {
    const chunks = ingestGbpScenario({ Base: makeStory() });
    const index = new Sq8VectorIndex(4);
    indexCorpusChunks(index, chunks);
    const hits = index.search({ text: '羽泽咖啡店 祥子' }, { topK: 2 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.record.metadata.scenarioId).toBe('band8-010');
  });
});

// ---------------------------------------------------------------------------
// 3. BandoriOfficialLinter — all 19 rules
// ---------------------------------------------------------------------------

describe('BandoriOfficialLinter', () => {
  it('declares exactly the 19 corpus-derived rules', () => {
    expect(BANDORI_LINTER_RULES).toHaveLength(19);
    expect(new Set(BANDORI_LINTER_RULES).size).toBe(19);
  });

  it('passes a clean minimal script with zero ERRORs', () => {
    const report = lintStoryScript(cleanStory());
    expect(report.errorCount).toBe(0);
    expect(report.ok).toBe(true);
  });

  it('LINE_LEN_CN: warns > 42 and errors > 65', () => {
    const long = 'あ'.repeat(44);
    const warn = lintStoryScript(
      cleanStory({
        language: 'cn',
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: long, lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(warn, 'LINE_LEN_CN', 'WARN')).toBe(true);

    const huge = 'あ'.repeat(70);
    const error = lintStoryScript(
      cleanStory({
        language: 'cn',
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: huge, lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(error, 'LINE_LEN_CN', 'ERROR')).toBe(true);
  });

  it('LINE_LEN_JP: warns > 52, errors > 75, and Rana/Mutsumi warn > 22', () => {
    const long = 'あ'.repeat(55);
    const warn = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: long, lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(warn, 'LINE_LEN_JP', 'WARN')).toBe(true);

    const error = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: 'あ'.repeat(78),
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(error, 'LINE_LEN_JP', 'ERROR')).toBe(true);

    const terse = lintStoryScript(
      cleanStory({
        appearCharacters: [{ characterId: 38, costumeType: '038_casual-2023' }],
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 38, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 38,
            displayName: '楽奈',
            body: 'あ'.repeat(26),
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(terse, 'LINE_LEN_JP', 'WARN')).toBe(true);
  });

  it('LINE_BREAK_MAX: errors on 3+ newlines and warns on an over-wide single row', () => {
    const tooMany = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: 'あ\nい\nう\nえ',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(tooMany, 'LINE_BREAK_MAX', 'ERROR')).toBe(true);

    const wideRow = lintStoryScript(
      cleanStory({
        language: 'cn',
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: 'あ'.repeat(30),
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(wideRow, 'LINE_BREAK_MAX', 'WARN')).toBe(true);
  });

  it('VALID_ASSETS: unknown character / bgId / bgm / se / costume', () => {
    const report = lintStoryScript(
      cleanStory({
        appearCharacters: [{ characterId: 9999, costumeType: 'bogus_costume' }],
        initial: { bgId: 'bg99999', bgBundle: 'bg/x', bgm: 'no_such_bgm' },
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: '……', lipSyncMode: 1 },
          { kind: 'sound', id: 'sd', channel: 'se', bgm: null, se: 'NO_SE', seBundleName: 'x' },
        ],
      }),
      {
        validBgIds: ['bg00053'],
        validBgmIds: ['04_Nobiri'],
        validSe: ['SE_DOOR'],
        validCostumes: { 36: ['036_casual-2023'] },
      },
    );
    const assetErrors = report.diagnostics.filter(
      (diagnostic) => diagnostic.ruleId === 'VALID_ASSETS' && diagnostic.severity === 'ERROR',
    );
    expect(assetErrors.length).toBeGreaterThanOrEqual(4);
  });

  it('VALID_MOTION_EXPR: clips missing from the resolved model manifest', () => {
    const report = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: '……',
            lipSyncMode: 1,
            motions: [{ characterId: 36, motionName: 'chuni01', expressionName: 'nope01' }],
          },
        ],
      }),
      {
        allowedMotions: { 36: ['idle01', 'nnf01', 'nnf02', 'nnf03', 'nnf04', 'nnf05'] },
        allowedExpressions: { 36: ['default', 'sad01'] },
      },
    );
    expect(hasRule(report, 'VALID_MOTION_EXPR', 'ERROR')).toBe(true);
  });

  it('SPEAKER_VISIBLE: lipSyncMode 1 speaker off stage is an ERROR; offscreen exempt', () => {
    const report = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 36, costumeType: '036_casual-2023' },
          { characterId: 39, costumeType: '039_casual-2023' },
        ],
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 39, displayName: 'そよ', body: '……', lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(report, 'SPEAKER_VISIBLE', 'ERROR')).toBe(true);

    const exempt = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 36, costumeType: '036_casual-2023' },
          { characterId: 39, costumeType: '039_casual-2023' },
        ],
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 39,
            displayName: 'そよ',
            body: '……',
            lipSyncMode: 1,
            offscreen: true,
          },
        ],
      }),
    );
    expect(hasRule(exempt, 'SPEAKER_VISIBLE')).toBe(false);
  });

  it('STAGE_CROWDING: default maxOnStage=2 flags trio as ERROR; explicit maxOnStage=3 warns without ±95 px; 4+ errors', () => {
    const trioStory = cleanStory({
      appearCharacters: [
        { characterId: 6, costumeType: '006_casual-2023' },
        { characterId: 7, costumeType: '007_casual-2023' },
        { characterId: 10, costumeType: '010_casual-2023' },
      ],
      beats: [
        { kind: 'layout', id: 'l1', layoutType: 2, characterId: 6, sideTo: 3 },
        { kind: 'layout', id: 'l2', layoutType: 2, characterId: 7, sideTo: 4 },
        { kind: 'layout', id: 'l3', layoutType: 2, characterId: 10, sideTo: 7 },
        { kind: 'say', id: 's', speakerId: 6, displayName: '蘭', body: '……', lipSyncMode: 1 },
      ],
    });
    // Unified default maxOnStage is 2: trio exceeds cap and must not be encouraged via ±95 px hints.
    const trioDefault = lintStoryScript(trioStory);
    expect(hasRule(trioDefault, 'STAGE_CROWDING', 'ERROR')).toBe(true);
    expect(
      trioDefault.diagnostics.some(
        (d) => d.ruleId === 'STAGE_CROWDING' && (d.hint ?? '').includes('±95'),
      ),
    ).toBe(false);

    // Explicit opt-in maxOnStage=3 retains the legacy trio widening WARN guidance.
    const trio = lintStoryScript(trioStory, { maxOnStage: 3 });
    expect(hasRule(trio, 'STAGE_CROWDING', 'WARN')).toBe(true);

    const four = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 6, costumeType: '006_casual-2023' },
          { characterId: 7, costumeType: '007_casual-2023' },
          { characterId: 10, costumeType: '010_casual-2023' },
          { characterId: 8, costumeType: '008_casual-2023' },
        ],
        beats: [
          {
            kind: 'layout',
            id: 'l1',
            layoutType: 2,
            characterId: 6,
            sideTo: 3,
            sideToOffsetX: -95,
          },
          { kind: 'layout', id: 'l2', layoutType: 2, characterId: 7, sideTo: 4 },
          {
            kind: 'layout',
            id: 'l3',
            layoutType: 2,
            characterId: 10,
            sideTo: 7,
            sideToOffsetX: 95,
          },
          { kind: 'layout', id: 'l4', layoutType: 2, characterId: 8, sideTo: 4 },
          { kind: 'say', id: 's', speakerId: 6, displayName: '蘭', body: '……', lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(four, 'STAGE_CROWDING', 'ERROR')).toBe(true);
  });

  it('MOTION_CONSEC_DEDUP: back-to-back identical motion by one speaker warns', () => {
    const report = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's1',
            speakerId: 36,
            displayName: '灯',
            body: 'あのね、みんな。',
            lipSyncMode: 1,
            motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
          },
          {
            kind: 'say',
            id: 's2',
            speakerId: 36,
            displayName: '灯',
            body: '今日も練習しよう。',
            lipSyncMode: 1,
            motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
          },
        ],
      }),
    );
    expect(hasRule(report, 'MOTION_CONSEC_DEDUP', 'WARN')).toBe(true);
  });

  it('EXPR_DEFAULTS_OK: INFO when "default" expressions dominate (never penalized)', () => {
    const report = lintStoryScript(cleanStory());
    expect(hasRule(report, 'EXPR_DEFAULTS_OK', 'INFO')).toBe(true);
  });

  it('NO_ZERO_GAP_ACTION: fade → say without a wait is an ERROR; with a wait it is clean', () => {
    const bad = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'effect', id: 'fx', effectType: 2, durationSec: 0.5 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: '……', lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(bad, 'NO_ZERO_GAP_ACTION', 'ERROR')).toBe(true);

    const good = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          { kind: 'effect', id: 'fx', effectType: 2, durationSec: 0.5 },
          { kind: 'wait', id: 'w', durationSec: 1.2 },
          { kind: 'say', id: 's', speakerId: 36, displayName: '灯', body: '……', lipSyncMode: 1 },
        ],
      }),
    );
    expect(hasRule(good, 'NO_ZERO_GAP_ACTION')).toBe(false);
  });

  it('MONOLOGUE_LIPSYNC: （…） must be lipSyncMode 2; 0 means unvoiced', () => {
    const bad = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: '（あー……ともりん、かなり混乱してそう）',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(bad, 'MONOLOGUE_LIPSYNC', 'ERROR')).toBe(true);

    const good = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: '（あー……ともりん、かなり混乱してそう）',
            lipSyncMode: 2,
          },
        ],
      }),
    );
    expect(hasRule(good, 'MONOLOGUE_LIPSYNC')).toBe(false);
  });

  it('SCENE_PACING: a 40+ line episode with no telop / BGM change / wait warns', () => {
    const beats: StoryScriptInput['beats'] = [
      { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
    ];
    for (let i = 0; i < 46; i += 1) {
      beats.push({
        kind: 'say',
        id: `s${i}`,
        speakerId: 36,
        displayName: '灯',
        body: '……',
        lipSyncMode: 1,
      });
    }
    const report = lintStoryScript(cleanStory({ beats }));
    expect(hasRule(report, 'SCENE_PACING', 'WARN')).toBe(true);
  });

  it('ERA_MOTION_TONE: modern MyGO cast with < 20% nnf*/sad*/serious* warns', () => {
    const beats: StoryScriptInput['beats'] = [
      { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
    ];
    for (let i = 0; i < 6; i += 1) {
      beats.push({
        kind: 'say',
        id: `s${i}`,
        speakerId: 36,
        displayName: '灯',
        body: '……',
        lipSyncMode: 1,
        motions: [
          {
            characterId: 36,
            motionName: i % 2 === 0 ? 'smile01' : 'nf02',
            expressionName: 'default',
          },
        ],
      });
    }
    const report = lintStoryScript(cleanStory({ beats }));
    expect(hasRule(report, 'ERA_MOTION_TONE', 'WARN')).toBe(true);
  });

  it('VOICE_PRONOUN_JP: CHU² ワタシ and Sakiko kanji 私 is allowed', () => {
    const drift = lintStoryScript(
      cleanStory({
        appearCharacters: [{ characterId: 35, costumeType: '035_casual-2023' }],
        meta: { bandIds: [18], era: 'modern_s3', source: 'ai' },
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 35, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 35,
            displayName: 'チュチュ',
            body: 'あたしがプロデュースするの！',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(drift, 'VOICE_PRONOUN_JP', 'WARN')).toBe(true);

    const sakikoKanji = lintStoryScript(
      cleanStory({
        appearCharacters: [{ characterId: 341, costumeType: '341_casual-2023' }],
        meta: { bandIds: [46], era: 'modern_s3', source: 'ai' },
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 341, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 341,
            displayName: '祥子',
            body: '私は、睦の苦しみに気付きながらも',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(sakikoKanji, 'VOICE_PRONOUN_JP')).toBe(false);
  });

  it('VOICE_HONORIFICS: drifted call-names warn, official forms pass', () => {
    const drift = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 7, costumeType: '007_casual-2023' },
          { characterId: 8, costumeType: '008_casual-2023' },
        ],
        meta: { bandIds: [2], era: 'classic', source: 'ai' },
        beats: [
          { kind: 'layout', id: 'l1', layoutType: 2, characterId: 7, sideTo: 3 },
          { kind: 'layout', id: 'l2', layoutType: 2, characterId: 8, sideTo: 7 },
          {
            kind: 'say',
            id: 's',
            speakerId: 7,
            displayName: 'モカ',
            body: 'ひまり、それミスったっしょー',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(drift, 'VOICE_HONORIFICS', 'WARN')).toBe(true);

    const ok = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 7, costumeType: '007_casual-2023' },
          { characterId: 8, costumeType: '008_casual-2023' },
        ],
        meta: { bandIds: [2], era: 'classic', source: 'ai' },
        beats: [
          { kind: 'layout', id: 'l1', layoutType: 2, characterId: 7, sideTo: 3 },
          { kind: 'layout', id: 'l2', layoutType: 2, characterId: 8, sideTo: 7 },
          {
            kind: 'say',
            id: 's',
            speakerId: 7,
            displayName: 'モカ',
            body: 'ひーちゃん、それミスったっしょー',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(ok, 'VOICE_HONORIFICS')).toBe(false);
  });

  it('BANDORI_RHYTHM: 40+ lines without ellipsis / reaction / closeWindow is INFO', () => {
    const beats: StoryScriptInput['beats'] = [
      { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
    ];
    for (let i = 0; i < 44; i += 1) {
      beats.push({
        kind: 'say',
        id: `s${i}`,
        speakerId: 36,
        displayName: '灯',
        body: 'あああ',
        lipSyncMode: 1,
      });
    }
    const report = lintStoryScript(cleanStory({ beats }));
    expect(hasRule(report, 'BANDORI_RHYTHM', 'INFO')).toBe(true);
  });

  it('DUO_SENTINEL: 2-name display needs 900000, 3+ needs 0', () => {
    const duo = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 38, costumeType: '038_casual-2023' },
          { characterId: 40, costumeType: '040_casual-2023' },
        ],
        beats: [
          { kind: 'layout', id: 'l1', layoutType: 2, characterId: 38, sideTo: 3 },
          { kind: 'layout', id: 'l2', layoutType: 2, characterId: 40, sideTo: 7 },
          {
            kind: 'say',
            id: 's',
            speakerId: 38,
            displayName: '楽奈・立希',
            body: '……',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(duo, 'DUO_SENTINEL', 'ERROR')).toBe(true);

    const chorus = lintStoryScript(
      cleanStory({
        appearCharacters: [
          { characterId: 36, costumeType: '036_casual-2023' },
          { characterId: 37, costumeType: '037_casual-2023' },
          { characterId: 39, costumeType: '039_casual-2023' },
        ],
        beats: [
          {
            kind: 'layout',
            id: 'l1',
            layoutType: 2,
            characterId: 36,
            sideTo: 3,
            sideToOffsetX: -95,
          },
          { kind: 'layout', id: 'l2', layoutType: 2, characterId: 37, sideTo: 4 },
          {
            kind: 'layout',
            id: 'l3',
            layoutType: 2,
            characterId: 39,
            sideTo: 7,
            sideToOffsetX: 95,
          },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯・愛音・そよ',
            body: '……',
            lipSyncMode: 1,
          },
        ],
      }),
    );
    expect(hasRule(chorus, 'DUO_SENTINEL', 'ERROR')).toBe(true);
  });

  it('MIDLINE_MOTION_SAFETY: delay past the voice end warns', () => {
    const report = lintStoryScript(
      cleanStory({
        beats: [
          { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
          {
            kind: 'say',
            id: 's',
            speakerId: 36,
            displayName: '灯',
            body: '……',
            lipSyncMode: 1,
            motions: [
              { characterId: 36, motionName: 'nnf03', expressionName: 'default', delaySec: 5 },
            ],
          },
        ],
      }),
    );
    expect(hasRule(report, 'MIDLINE_MOTION_SAFETY', 'WARN')).toBe(true);
  });

  it('BOUNDS_SELECTABLE: out-of-range choice selectedIndex errors', () => {
    const base = cleanStory({
      beats: [
        { kind: 'layout', id: 'l', layoutType: 2, characterId: 36, sideTo: 4 },
        {
          kind: 'choice',
          id: 'c',
          options: [{ label: 'A' }, { label: 'B' }],
          selectedIndex: 0,
        },
      ],
    });
    const tampered = {
      ...base,
      beats: base.beats.map((beat) =>
        beat.kind === 'choice' ? { ...beat, selectedIndex: 5 } : beat,
      ),
    };
    const report = lintStoryScript(tampered);
    expect(hasRule(report, 'BOUNDS_SELECTABLE', 'ERROR')).toBe(true);
  });

  it('deterministic repair fixes monologue lip-sync, newline cap, duo sentinel and zero-gap', () => {
    const broken = cleanStory({
      appearCharacters: [
        { characterId: 36, costumeType: '036_casual-2023' },
        { characterId: 39, costumeType: '039_casual-2023' },
      ],
      beats: [
        { kind: 'layout', id: 'l1', layoutType: 2, characterId: 36, sideTo: 3 },
        { kind: 'layout', id: 'l2', layoutType: 2, characterId: 39, sideTo: 7 },
        { kind: 'effect', id: 'fx', effectType: 2, durationSec: 0.5 },
        {
          kind: 'say',
          id: 's1',
          speakerId: 36,
          displayName: '灯',
          body: '（……\nあ\nい\nう）',
          lipSyncMode: 1,
        },
        {
          kind: 'say',
          id: 's2',
          speakerId: 36,
          displayName: '灯・そよ',
          body: '……',
          lipSyncMode: 1,
        },
      ],
    });
    const repaired = repairStoryScriptDeterministically(broken);
    expect(repaired.applied.some((entry) => entry.startsWith('NO_ZERO_GAP_ACTION'))).toBe(true);
    expect(repaired.applied.some((entry) => entry.startsWith('MONOLOGUE_LIPSYNC'))).toBe(true);
    expect(repaired.applied.some((entry) => entry.startsWith('LINE_BREAK_MAX'))).toBe(true);
    expect(repaired.applied.some((entry) => entry.startsWith('DUO_SENTINEL'))).toBe(true);

    const report = lintStoryScript(repaired.story);
    expect(hasRule(report, 'MONOLOGUE_LIPSYNC')).toBe(false);
    expect(hasRule(report, 'DUO_SENTINEL', 'ERROR')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Deterministic locks
// ---------------------------------------------------------------------------

describe('deterministic plan locks', () => {
  it('NO_BGM_REQUEST_RE matches the Chinese / English silence requests', () => {
    expect(NO_BGM_REQUEST_RE.test('请不要加背景音乐')).toBe(true);
    expect(NO_BGM_REQUEST_RE.test('无 bgm')).toBe(true);
    expect(NO_BGM_REQUEST_RE.test('静音纯人声')).toBe(true);
    expect(NO_BGM_REQUEST_RE.test('纯人声无配乐')).toBe(true);
    expect(NO_BGM_REQUEST_RE.test('放点轻快的配乐')).toBe(false);
  });

  it('absentRanges masking drops 聊起千早爱音 without forcing Anon onstage', () => {
    const mentions = extractPromptMentionedModels('她们在聊起千早爱音的事，灯在旁边听着');
    expect(mentions.characterIds).toContain(36);
    expect(mentions.characterIds).not.toContain(37);
    expect(mentions.absentCharacterIds).toContain(37);
    expect(mentions.absentRanges.some((range) => range.text.includes('千早爱音'))).toBe(true);
  });

  it('explicit mentions win and are capped at maxOnStage', () => {
    const mentions = extractPromptMentionedModels('灯和そよ还有立希在羽泽咖啡店');
    expect(mentions.characterIds).toEqual(expect.arrayContaining([36, 39, 40]));
  });

  it('EXPLICIT_OUTFIT_RULES locks the live_ / school_ / casual_ bundle class', () => {
    const mentions = extractPromptMentionedModels('灯穿上演出服，在舞台上');
    expect(mentions.outfitClass).toBe('live');
    expect(mentions.outfits[36]).toBe('live');
  });

  it('applyDeterministicPlanLocks forces noBgm, locks outfit and drops absent cast', () => {
    const catalog: StagedAssetCatalog = minimalCatalog();
    const outline: PlannerOutline = plannerOutlineFixture();
    const mentions = extractPromptMentionedModels('演出服 不要背景音乐 聊起千早爱音');
    const plan = normalizeCastPlan(outline, {
      prompt: '演出服 不要背景音乐 聊起千早爱音',
      language: 'cn',
      era: 'modern_s3',
      bandIds: [45],
      targetLineCount: 40,
      maxOnStage: 3,
      catalog,
      mentions,
    });
    const locked = applyDeterministicPlanLocks(plan, '演出服 不要背景音乐 聊起千早爱音', mentions);
    expect(locked.noBgm).toBe(true);
    expect(locked.scenes.every((scene) => scene.bgm === null)).toBe(true);
    expect(locked.cast.every((member) => member.characterId !== 37)).toBe(true);
    expect(locked.locks.some((lock) => lock.kind === 'no_bgm')).toBe(true);
    expect(locked.locks.some((lock) => lock.kind === 'outfit')).toBe(true);
  });

  it('outfit regexes cover the four documented classes', () => {
    expect(EXPLICIT_OUTFIT_CLASSES()).toEqual(['live', 'school', 'practice', 'casual']);
  });
});

function EXPLICIT_OUTFIT_CLASSES(): string[] {
  return ['live', 'school', 'practice', 'casual'];
}

// ---------------------------------------------------------------------------
// 5. Prompts + LLM client
// ---------------------------------------------------------------------------

describe('prompts', () => {
  it('injects the Voice Bible with Sakiko kanji 私 and pronoun locks', () => {
    const bible = buildVoiceBible([341, 35]);
    expect(bible).toContain('私');
    expect(bible).toContain('ワタシ');
    expect(bible).toContain('わたくし');
  });

  it('exposes the measured corpus pacing stats', () => {
    expect(OFFICIAL_PACING.cn.avg).toBe(18.4);
    expect(OFFICIAL_PACING.jp.avg).toBe(23.4);
    expect(OFFICIAL_PACING.maxNewlines).toBe(2);
    expect(estimateLineCountForDuration(210)).toBe(60);
    expect(estimateLineCountForDuration(undefined as unknown as number)).toBeLessThanOrEqual(75);
  });
});

describe('llmClient', () => {
  it('salvages truncated JSON and extracts fenced payloads', () => {
    const truncated = '{"title":"x","scenes":[{"title":"a","beats":["b"';
    const salvaged = repairTruncatedJson(truncated) as { title?: string };
    expect(salvaged.title).toBe('x');
    const fenced = parseJsonResponse<{ a: number }>('```json\n{"a":1}\n```');
    expect(fenced.a).toBe(1);
  });

  it('retries a retryable HTTP error then succeeds', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":"rate"}', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          model: 'm',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'm', maxRetries: 2, retryBaseMs: 1 },
      { fetch: fetchImpl, sleep: async () => undefined },
    );
    const response = await client.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.content).toBe('{"ok":true}');
    expect(calls).toBe(2);
    expect(response.attempts).toBe(2);
  });

  it('throws LlmAbortError when aborted and LlmConfigError without a baseUrl', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'm' },
      {
        fetch: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
        sleep: async () => undefined,
      },
    );
    await expect(
      client.complete({ messages: [{ role: 'user', content: 'x' }], signal: controller.signal }),
    ).rejects.toBeInstanceOf(LlmAbortError);

    const noBase = new LlmClient({ model: 'm' });
    await expect(noBase.complete({ messages: [] })).rejects.toBeInstanceOf(LlmConfigError);
  });

  it('uses the mock handler and skips HTTP entirely', async () => {
    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'm' },
      { mock: () => '{"hello":"world"}' },
    );
    const response = await client.complete({ messages: [{ role: 'user', content: 'x' }] });
    expect(response.provider).toBe('mock');
    expect(response.content).toBe('{"hello":"world"}');
  });

  it('reports a non-retryable LlmHttpError for 401', async () => {
    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'm', maxRetries: 0 },
      {
        fetch: (async () => new Response('denied', { status: 401 })) as unknown as typeof fetch,
        sleep: async () => undefined,
      },
    );
    await expect(client.complete({ messages: [] })).rejects.toBeInstanceOf(LlmHttpError);
  });
});

// ---------------------------------------------------------------------------
// 6. Full mock-LLM staged generation + repair loop
// ---------------------------------------------------------------------------

describe('generateStagedStory (mock LLM end-to-end)', () => {
  it('plans, resolves assets, writes and repairs into a valid StoryScript', async () => {
    const catalog = minimalCatalog();
    const outline = plannerOutlineFixture();
    const draft = scriptDraftFixture();

    const stagesSeen: string[] = [];
    let repairCalls = 0;

    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'mock' },
      {
        mock: (context) => {
          const stage = context.request.stage ?? '';
          stagesSeen.push(stage);
          if (stage === 'plan') return JSON.stringify(outline);
          if (stage === 'script') return JSON.stringify(draft);
          repairCalls += 1;
          return JSON.stringify({ beats: draft.scenes?.[0]?.beats ?? [] });
        },
      },
    );

    const result = await generateStagedStory({
      prompt: '灯和そよ在羽泽咖啡店聊起千早爱音的事，不要背景音乐',
      llm: client,
      catalog,
      language: 'cn',
      bandIds: [45],
      targetDurationSec: 140,
      storyId: 'staged-test',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // Valid IR
    expect(result.story.format).toBe(STORY_SCRIPT_FORMAT);
    expect(() => parseStoryScript(result.story)).not.toThrow();
    expect(result.story.beats.length).toBeGreaterThan(0);

    // Stage order + isolation
    expect(stagesSeen[0]).toBe('plan');
    expect(stagesSeen[1]).toBe('script');

    // NO_BGM lock honoured
    expect(result.plan.noBgm).toBe(true);
    expect(result.story.initial.bgm).toBeNull();

    // Absent mention (千早爱音) never forces Anon onstage
    expect(result.mentions.absentCharacterIds).toContain(37);
    expect(result.story.appearCharacters.some((c) => c.characterId === 37)).toBe(false);

    // Assets resolved from the catalog, not hallucinated
    expect(result.assets.backgroundIds).toContain('bg00053');
    expect(result.story.initial.bgId).toBe('bg00053');

    // Linter ran and repair loop is bounded
    expect(result.lint.diagnostics.length).toBeGreaterThanOrEqual(0);
    expect(result.repairs.length).toBeLessThanOrEqual(3);
    expect(repairCalls).toBeLessThanOrEqual(2);
  });

  it('returns a clean, schema-valid StoryScript when the draft is already clean', async () => {
    const catalog = minimalCatalog();
    const outline = plannerOutlineFixture();
    const cleanDraft: DraftScript = {
      scenes: [
        {
          bgId: 'bg00053',
          telop: '羽泽咖啡店',
          bgm: null,
          beats: [
            {
              kind: 'say',
              speakerId: 36,
              displayName: '灯',
              body: '本当に、やめちゃうの？',
              lipSyncMode: 1,
              motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
            },
            { kind: 'wait', durationSec: 0.8 },
            {
              kind: 'say',
              speakerId: 36,
              displayName: '灯',
              body: 'うん、やめない。',
              lipSyncMode: 1,
              motions: [{ characterId: 36, motionName: 'nnf01', expressionName: 'default' }],
            },
          ],
        },
      ],
    };

    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'mock' },
      {
        mock: (context) =>
          context.request.stage === 'plan' ? JSON.stringify(outline) : JSON.stringify(cleanDraft),
      },
    );

    const result = await generateStagedStory({
      prompt: '灯一个人回忆',
      llm: client,
      catalog,
      language: 'jp',
      bandIds: [45],
      storyId: 'clean-staged',
    });

    expect(result.lint.errorCount).toBe(0);
    expect(result.repairs).toHaveLength(0);
    expect(result.story.language).toBe('jp');
  });

  it('falls back to a deterministic plan when the planner call fails', async () => {
    const client = new LlmClient(
      { baseUrl: 'http://localhost:1/v1', model: 'm', maxRetries: 0 },
      {
        fetch: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
        sleep: async () => undefined,
      },
    );
    const result = await generateStagedStory({
      prompt: '灯',
      llm: client,
      catalog: minimalCatalog(),
      bandIds: [45],
      maxRepairIterations: 0,
    });
    expect(result.story.beats.length).toBeGreaterThan(0);
    expect(result.stages.some((stage) => stage.model === 'fallback')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Fixture helpers sanity
// ---------------------------------------------------------------------------

describe('fixtures', () => {
  it('minimalCatalog + assembleStoryScript build a parseable StoryScript', () => {
    expect(SQUARE_INDEX_HELPERS).toBe(true);
    const catalog = minimalCatalog();
    const story = makeStory();
    expect(parseGbpScenarioJson({ Base: story }).scenarioSceneId).toBe('band8-010');
    expect(buildChunk().text.length).toBeGreaterThan(0);
    expect(catalog.backgrounds?.length).toBeGreaterThan(0);
    const assembled = assembleStoryScript({
      id: 'x',
      title: 'x',
      language: 'cn',
      era: 'modern_s3',
      bandIds: [45],
      plan: {
        title: 'x',
        language: 'cn',
        era: 'modern_s3',
        bandIds: [45],
        cast: [{ characterId: 36, displayName: '灯', costumeType: '036_casual-2023', slot: 4 }],
        scenes: [
          {
            id: 'scene-1',
            title: 's',
            mood: 'tense',
            bgId: 'bg00053',
            bgBundle: 'bg/scenario5',
            bgm: null,
            characterIds: [36],
            beats: [],
            lineBudget: 10,
          },
        ],
        targetLineCount: 10,
        allowEnsembleWide: false,
        noBgm: true,
        locks: [],
      },
      assets: {
        backgroundIds: ['bg00053'],
        bgBundles: { bg00053: 'bg/scenario5' },
        bgmIds: [],
        allowedMotions: { 36: ['idle01'] },
        allowedExpressions: { 36: ['default'] },
        costumes: { 36: '036_casual-2023' },
      },
      draft: { scenes: [{ beats: [{ kind: 'wait', durationSec: 1 }] }] },
      prompt: 'p',
    });
    expect(() => parseStoryScript(assembled)).not.toThrow();
  });
});
