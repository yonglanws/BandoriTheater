import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyBandoriEnv, DEFAULT_CONFIG } from '../../src/common/configSchema.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import { generateAgentBandoriStory } from '../../src/host/ai/agent.js';
import { createMockLlmClient, LlmClient } from '../../src/host/ai/llmClient.js';
import { loadDefaultPersonas } from '../../src/host/ai/personas.js';
import {
  directBandoriVoices,
  polishBandoriDialogue,
  reviewBandoriStory,
} from '../../src/host/ai/polish.js';
import type { FullAssetCatalog } from '../../src/host/ai/longStory.js';
import { generateSingleBandoriStory } from '../../src/host/ai/single.js';
import {
  BandoriRagRetriever,
  embedChunksIncrementally,
  EmbeddingClient,
  IncrementalSq8Cache,
  Sq8VectorIndex,
} from '../../src/host/rag/index.js';
import {
  computeVowelAwareEnvelope,
  sampleLipSyncEnvelope,
} from '../../src/renderer/live2d/lipSyncEnvelope.js';

let workDir = '';
beforeAll(async () => {
  workDir = await fs.mkdtemp(path.join(tmpdir(), 'bandori-parity-'));
});
afterAll(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

function sampleStory() {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: 'parity-story',
    title: 'Parity Test',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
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
        body: '……那个，我写了新词。',
        lipSyncMode: 1,
        motions: [{ characterId: 36, motionName: 'nnf02', expressionName: 'default' }],
      },
      {
        kind: 'say',
        id: 'say-2',
        speakerId: 36,
        displayName: '灯',
        body: '（不知道能不能传达出去……）',
        lipSyncMode: 2,
        motions: [{ characterId: 36, motionName: 'nnf02', expressionName: 'default' }],
      },
    ],
  });
}

function sampleCatalog(): FullAssetCatalog {
  return {
    backgrounds: [
      {
        bgId: 'bg00053',
        bundleKey: 'bg/scenario5',
        region: 'cn',
        locationGroup: 'livehouse',
        labelCn: 'RiNG 练习室',
        timeOfDay: 'indoor',
        indoor: true,
        moodTags: ['warm'],
        width: 1024,
        height: 1024,
        anamorphic: true,
        displayAspectRatio: 16 / 9,
      },
    ],
    bgm: [
      {
        id: '04_nobiri',
        kind: 'scenario',
        bundlePath: 'sound/scenario/bgm/04_nobiri',
        fileName: '04_Nobiri.mp3',
        region: 'cn',
        title: { jp: '04_nobiri', cn: '悠闲日常' },
        durationSec: 120,
        sampleRateHz: 32000,
        moodTags: ['calm', 'warm'],
        intensity: 2,
        loopPolicy: 'crossfade_loop',
        isSilenceSentinel: false,
      },
    ],
    se: [
      {
        id: 'se/common:door',
        seBundleName: 'se/common',
        seName: 'door',
        fileName: 'door.mp3',
        region: 'cn',
        category: 'door',
        descriptionCn: '门声',
        durationSec: 0.8,
        ambientLoopable: false,
      },
    ],
    outfits: [
      {
        bundleKey: '036_casual-2023',
        characterId: 36,
        region: 'cn',
        runtime: 'cubism2',
        names: { jp: '私服', cn: '常服' },
        category: 'casual',
        occasionTags: ['casual'],
        visualSummary: '',
        hasPhysics: true,
        mocFile: 'tomori_casual-2023.moc',
        modelManifestPath: 'cache/catalog/models/036_casual-2023.json',
      },
    ],
  };
}

describe('IncrementalSq8Cache', () => {
  it('reuses cached chunkHash vectors and only embeds unseen chunks', async () => {
    const cacheDir = path.join(workDir, 'inc-rag');
    const embeddedBatches: string[][] = [];
    const embedder = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'qwen3-embedding-8b',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        embeddedBatches.push(body.input);
        return new Response(
          JSON.stringify({
            data: body.input.map((t, i) => ({
              index: i,
              embedding: t.includes('A') ? [1, 0, 0] : [0, 1, 0],
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const first = await embedChunksIncrementally({
      chunks: [
        { id: 'c1', text: 'chunk A', metadata: {} },
        { id: 'c2', text: 'chunk B', metadata: {} },
      ],
      embeddingClient: embedder,
      cacheDir,
    });
    expect(first.stats.embedded).toBe(2);
    expect(first.stats.reused).toBe(0);
    expect(embeddedBatches[0]?.length).toBe(2);

    const second = await embedChunksIncrementally({
      chunks: [
        { id: 'c1', text: 'chunk A', metadata: {} },
        { id: 'c2', text: 'chunk B', metadata: {} },
        { id: 'c3', text: 'chunk C', metadata: {} },
      ],
      embeddingClient: embedder,
      cacheDir,
    });
    expect(second.stats.reused).toBe(2);
    expect(second.stats.embedded).toBe(1);
    expect(embeddedBatches[1]).toEqual(['chunk C']);

    const wrongModel = await IncrementalSq8Cache.load(cacheDir, 'other-model', 3);
    expect(wrongModel).toBeNull();
  });
});

describe('stageModels and config parsing', () => {
  it('parses BANDORI_LLM_STAGE_MODELS JSON and resolves object/string/wildcard overrides', () => {
    const cfg = applyBandoriEnv(DEFAULT_CONFIG, {
      BANDORI_LLM_STAGE_MODELS: JSON.stringify({
        dialogue: {
          model: 'gemini-4-helium',
          fallbackModels: ['backup-1'],
          temperature: 0.8,
          maxTokens: 4096,
        },
        'tts-translate': 'kimi-k3.2-flash',
        '*': 'default-wild',
      }),
      BANDORI_AI_ENABLE_POLISH: '0',
    });
    expect(cfg.ai.enablePolish).toBe(false);
    const client = new LlmClient({
      model: 'base-model',
      fallbackModels: ['global-fb'],
      stageModels: cfg.ai.stageModels,
    });
    expect(client.chainFor('dialogue')).toEqual(['gemini-4-helium', 'backup-1', 'global-fb']);
    expect(client.chainFor('tts-translate')).toEqual(['kimi-k3.2-flash', 'global-fb']);
    expect(client.chainFor('unknown-stage')).toEqual(['default-wild', 'global-fb']);
  });
});

describe('dialogue polish, voice direction, and director review', () => {
  const personas = loadDefaultPersonas();

  it('polishes lines while keeping ids and monologues intact', async () => {
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        lines: [
          { id: 'l1', text: '……新词，写好了。' },
          { id: 'l2', text: '破掉的独白没有括号' }, // must be rejected
        ],
      }),
    );
    const res = await polishBandoriDialogue({
      dialogue: [
        {
          id: 'l1',
          sceneId: 's1',
          speakerId: 36,
          displayName: '灯',
          text: '我们都会越来越好的。',
          monologue: false,
          reaction: false,
        },
        {
          id: 'l2',
          sceneId: 's1',
          speakerId: 36,
          displayName: '灯',
          text: '（真的没问题吗……）',
          monologue: true,
          reaction: false,
        },
      ],
      language: 'cn',
      era: 'modern_s3',
      castIds: [36],
      personas,
      llm,
    });
    expect(res.changedCount).toBe(1);
    expect(res.dialogue[0]?.text).toBe('……新词，写好了。');
    expect(res.dialogue[1]?.text).toBe('（真的没问题吗……）');
  });

  it('attaches voice captions without breaking lipSyncMode=2 and applies director patches', async () => {
    const story = sampleStory();
    const voiceLlm = createMockLlmClient(() =>
      JSON.stringify({ directions: [{ id: 'say-1', ttsCaption: '少し囁くように、戸惑いながら' }] }),
    );
    const voiced = await directBandoriVoices({ story, personas, llm: voiceLlm });
    expect(voiced.directedCount).toBe(1);
    const s1 = voiced.story.beats.find((b) => b.id === 'say-1');
    const s2 = voiced.story.beats.find((b) => b.id === 'say-2');
    expect(s1?.kind === 'say' ? s1.voice?.ttsCaption : '').toBe('少し囁くように、戸惑いながら');
    expect(s2?.kind === 'say' ? s2.lipSyncMode : 0).toBe(2);

    const revLlm = createMockLlmClient(() =>
      JSON.stringify({
        note: 'break repeated nnf02',
        patches: [{ id: 'say-2', characterId: 36, motionName: 'nnf03', closeWindow: true }],
      }),
    );
    const rev = await reviewBandoriStory({ story: voiced.story, personas, llm: revLlm });
    expect(rev.appliedPatches).toBe(1);
    const patched = rev.story.beats.find((b) => b.id === 'say-2');
    expect(patched?.kind === 'say' ? patched.motions[0]?.motionName : '').toBe('nnf03');
    expect(patched?.kind === 'say' ? patched.closeWindow : false).toBe(true);
  });
});

describe('agent and single AI pipelines', () => {
  const personas = loadDefaultPersonas();

  it('runs multi-step agent loop with corpus lookup, camera strip, review, and finalize', async () => {
    const index = new Sq8VectorIndex(1);
    index.add(
      {
        id: 'canon-1',
        text: '[band:MyGO!!!!!] 高松灯在 RiNG 练习。',
        metadata: {
          sourceKind: 'canon_story',
          kind: 'scene',
          scenarioId: 'mygo-1',
          bandIds: [45],
          characterIds: [36],
        },
      },
      null,
    );
    const retriever = new BandoriRagRetriever({ index });
    const rawStory = sampleStory();
    let turn = 0;
    const llm = createMockLlmClient((ctx) => {
      if (ctx.request.stage === 'director-review') {
        return JSON.stringify({ note: 'ok', patches: [] });
      }
      turn += 1;
      if (turn === 1)
        return JSON.stringify({ tool: 'lookup_character', args: { query: '高松灯' } });
      if (turn === 2)
        return JSON.stringify({
          tool: 'search_official_corpus',
          args: { mode: 'search', query: '高松灯 RiNG' },
        });
      if (turn === 3) {
        return JSON.stringify({
          tool: 'save_story_draft',
          args: {
            story: {
              ...rawStory,
              beats: [
                { kind: 'camera', id: 'bad-cam', preset: 'zoom_in', durationSec: 0.5 },
                ...rawStory.beats,
              ],
            },
          },
        });
      }
      if (turn === 4)
        return JSON.stringify({ tool: 'validate_story_draft', args: { repair: true } });
      if (turn === 5) return JSON.stringify({ tool: 'submit_director_review', args: {} });
      return JSON.stringify({ tool: 'finalize_story_draft', args: {} });
    });

    const res = await generateAgentBandoriStory({
      prompt: '高松灯在 RiNG 写词',
      llm,
      catalog: sampleCatalog(),
      personas,
      ragRetriever: retriever,
      bandIds: [45],
    });
    expect(res.steps).toBe(6);
    expect(res.story.beats.length).toBeGreaterThanOrEqual(3);
    expect(res.story.beats.every((b) => b.kind !== 'camera')).toBe(true);
    expect(res.story.beats.some((b) => b.kind === 'say' && b.body.includes('新词'))).toBe(true);
    expect(res.trace[1]?.summary).toContain('hits');
  });

  it('runs single-pass generator and strips camera beats', async () => {
    const rawStory = sampleStory();
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        ...rawStory,
        beats: [
          { kind: 'camera', id: 'cam-x', preset: 'pan_left', durationSec: 0.4 },
          ...rawStory.beats,
        ],
      }),
    );
    const res = await generateSingleBandoriStory({
      prompt: '高松灯写词',
      llm,
      catalog: sampleCatalog(),
      personas,
      bandIds: [45],
    });
    expect(res.story.beats.length).toBeGreaterThanOrEqual(3);
    expect(res.story.beats.every((b) => b.kind !== 'camera')).toBe(true);
    expect(res.story.beats.some((b) => b.kind === 'say' && b.body.includes('新词'))).toBe(true);
  });
});

describe('computeVowelAwareEnvelope (waveform lip-sync)', () => {
  it('opens wider for low-ZCR vowels than high-ZCR sibilants and locks lipSyncMode=2 closed', () => {
    const sr = 16_000;
    const len = 1_600;
    const vowel = new Float32Array(len);
    const sibilant = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      vowel[i] = 0.5 * Math.sin((2 * Math.PI * 300 * i) / sr);
      sibilant[i] = 0.5 * Math.sin((2 * Math.PI * 5_500 * i) / sr);
    }
    const vEnv = computeVowelAwareEnvelope(vowel, sr, { fps: 30 });
    const sEnv = computeVowelAwareEnvelope(sibilant, sr, { fps: 30 });
    const maxV = Math.max(...vEnv.rms);
    const maxS = Math.max(...sEnv.rms);
    expect(maxV).toBeGreaterThan(maxS * 1.4);
    expect(sampleLipSyncEnvelope(vEnv, 0.05, 1)).toBeGreaterThan(0);
    expect(sampleLipSyncEnvelope(vEnv, 0.05, 2)).toBe(0);
    expect(sampleLipSyncEnvelope(vEnv, 0.05, 0)).toBe(0);
  });
});
