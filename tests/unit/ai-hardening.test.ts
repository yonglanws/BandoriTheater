import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { getCharacterProfile } from '../../src/common/bandori/characters.js';
import {
  parseStoryScript,
  STORY_SCRIPT_FORMAT,
  type StoryBeat,
  type StoryScript,
} from '../../src/common/storySchema.js';
import { generateAgentBandoriStory } from '../../src/host/ai/agent.js';
import {
  createMockLlmClient,
  extractJsonPayload,
  LlmAbortError,
  LlmClient,
} from '../../src/host/ai/llmClient.js';
import { generateLongBandoriStory, type FullAssetCatalog } from '../../src/host/ai/longStory.js';
import { loadDefaultPersonas } from '../../src/host/ai/personas.js';
import { polishBandoriDialogue, reviewBandoriStory } from '../../src/host/ai/polish.js';
import { VOICE_HONORIFIC_RULES } from '../../src/host/ai/prompts.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import { generateSingleBandoriStory } from '../../src/host/ai/single.js';
import { attachJapaneseTtsDirection } from '../../src/host/ai/ttsText.js';
import { BandoriRagRetriever, Sq8VectorIndex } from '../../src/host/rag/index.js';

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return impl as unknown as typeof fetch;
}

function openAiJson(payload: unknown, model = 'm'): Response {
  return new Response(
    JSON.stringify({
      model,
      choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function outfitFor(cid: number): FullAssetCatalog['outfits'][number] {
  const bundleKey = `${String(cid).padStart(3, '0')}_casual-2023`;
  return {
    bundleKey,
    characterId: cid,
    region: 'cn',
    runtime: 'cubism2',
    names: { jp: '私服', cn: '常服' },
    category: 'casual',
    occasionTags: ['casual'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: `${cid}.moc`,
    modelManifestPath: `cache/catalog/models/${bundleKey}.json`,
  };
}

function manifestFor(
  bundleKey: string,
  cid: number,
  motions = ['idle01', 'nnf02'],
): NonNullable<FullAssetCatalog['models']>[string] {
  return {
    bundleKey,
    characterId: cid,
    region: 'cn',
    runtime: 'cubism2' as const,
    mocFile: `${cid}.moc`,
    textures: [],
    motions,
    motionOverrides: [],
    expressions: ['default'],
    idleExpressionName: 'default',
    synthesizedModelJsonPath: `live2d/chara/${bundleKey}/model.synthesized.json`,
  };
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
        moodTags: ['calm'],
        intensity: 2,
        loopPolicy: 'crossfade_loop',
        isSilenceSentinel: false,
      },
    ],
    se: [],
    outfits: [1, 2, 3, 4, 5, 36, 37, 39].map(outfitFor),
  };
}

function sampleStory(): StoryScript {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: 'ai-hardening-story',
    title: '测试剧本',
    language: 'cn',
    meta: {
      bandIds: [45],
      era: 'modern_s3',
      source: 'ai',
      allowEnsembleWide: false,
      prompt: '墨提斯与高松灯在RiNG对话',
    },
    appearCharacters: [
      { characterId: 36, costumeType: '036_casual-2023', displayName: '灯' },
      { characterId: 338, costumeType: '338_casual-2023', displayName: '若叶睦' },
    ],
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

function planPayload(
  sceneCount = 1,
  cast: Array<{ characterId: number; costumeType: string }> = [
    { characterId: 36, costumeType: '036_casual-2023' },
  ],
) {
  return {
    title: '测试剧集',
    logline: '排练室对话',
    understanding: {
      plotBeats: ['练习'],
      backstory: [],
      knowledgeBoundaries: [],
      pairwiseAddress: [],
      quotedLines: [],
      avoidList: [],
    },
    cast,
    scenes: Array.from({ length: sceneCount }, (_, i) => ({
      title: `场景${i + 1}`,
      mood: 'warm',
      locationHint: 'RiNG',
      telop: 'RiNG',
      bgId: 'bg00053',
      bgm: '04_nobiri',
      characterIds: [cast[0]!.characterId],
      lineBudget: 5,
      summary: '',
    })),
  };
}

function dialogueLines(count: number, speakerId = 36) {
  return Array.from({ length: count }, (_, i) => ({
    speakerId,
    sceneId: `scene-${(i % 8) + 1}`,
    text: `第${i + 1}句关于排练和歌词的想法。`,
    monologue: false,
  }));
}

function longOptionsMock(
  overrides: {
    plan?: unknown;
    dialogue?: unknown;
    expand?: unknown;
    storyboard?: unknown;
    onStage?: (
      stage: string | undefined,
      request: { messages: readonly { content: string }[] },
    ) => string | void;
  } = {},
) {
  return createMockLlmClient(({ request }) => {
    const custom = overrides.onStage?.(request.stage, request);
    if (typeof custom === 'string') return custom;
    if (request.stage === 'plan') return JSON.stringify(overrides.plan ?? planPayload());
    if (request.stage === 'dialogue') {
      return JSON.stringify(overrides.dialogue ?? { lines: dialogueLines(16) });
    }
    if (request.stage === 'dialogue-expand') {
      return JSON.stringify(overrides.expand ?? { lines: dialogueLines(16) });
    }
    if (request.stage === 'storyboard') {
      return JSON.stringify(overrides.storyboard ?? { cues: [] });
    }
    if (request.stage === 'dialogue-polish') return JSON.stringify({ lines: [] });
    if (request.stage === 'director-review') return JSON.stringify({ note: 'ok', patches: [] });
    if (request.stage === 'voice-direction') return JSON.stringify({ directions: [] });
    return JSON.stringify({ lines: [] });
  });
}

describe('LlmClient transport, abort listeners, and JSON extraction', () => {
  it('classifies response-body stalls and external aborts during body download', async () => {
    const models: string[] = [];
    const client = new LlmClient(
      {
        baseUrl: 'http://llm.local/v1',
        model: 'm1',
        fallbackModels: ['m2'],
        timeoutMs: 30,
        maxRetries: 0,
      },
      {
        fetch: mockFetch(async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string };
          models.push(body.model);
          if (body.model === 'm1') {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  init?.signal?.addEventListener(
                    'abort',
                    () => controller.error(new DOMException('aborted', 'AbortError')),
                    { once: true },
                  );
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return openAiJson({ ok: true }, 'm2');
        }),
      },
    );

    const res = await client.complete({
      messages: [{ role: 'user', content: 'hi' }],
      json: true,
    });
    expect(res.model).toBe('m2');
    expect(models).toEqual(['m1', 'm2']);

    // External abort during body download must surface LlmAbortError and never fall back.
    const external = new AbortController();
    const abortModels: string[] = [];
    const externalClient = new LlmClient(
      { baseUrl: 'http://llm.local/v1', model: 'm1', fallbackModels: ['m2'], maxRetries: 0 },
      {
        fetch: mockFetch(async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string };
          abortModels.push(body.model);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                setTimeout(() => external.abort(), 5);
                init?.signal?.addEventListener(
                  'abort',
                  () => controller.error(new DOMException('aborted', 'AbortError')),
                  { once: true },
                );
              },
            }),
            { status: 200 },
          );
        }),
      },
    );
    await expect(
      externalClient.complete({
        messages: [{ role: 'user', content: 'hi' }],
        signal: external.signal,
      }),
    ).rejects.toBeInstanceOf(LlmAbortError);
    expect(abortModels).toEqual(['m1']);
  });

  it('removes external abort listeners after every completed HTTP call and abortAll', async () => {
    const client = new LlmClient(
      { baseUrl: 'http://llm.local/v1', model: 'm', maxRetries: 0 },
      { fetch: mockFetch(async () => openAiJson({ ok: 1 })) },
    );
    const external = new AbortController();
    const baseline = getEventListeners(external.signal, 'abort').length;
    for (let i = 0; i < 20; i += 1) {
      await client.complete({
        messages: [{ role: 'user', content: 'hi' }],
        signal: external.signal,
      });
    }
    expect(getEventListeners(external.signal, 'abort')).toHaveLength(baseline);

    const slowClient = new LlmClient(
      { baseUrl: 'http://llm.local/v1', model: 'm', maxRetries: 0, timeoutMs: 10_000 },
      {
        fetch: mockFetch(
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('aborted', 'AbortError')),
                { once: true },
              );
            }),
        ),
      },
    );
    const inFlight = slowClient.complete({
      messages: [{ role: 'user', content: 'hi' }],
      signal: external.signal,
    });
    const inflightResult = inFlight.catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    slowClient.abortAll();
    expect(await inflightResult).toBeInstanceOf(LlmAbortError);
    expect(getEventListeners(external.signal, 'abort')).toHaveLength(baseline);
  });

  it('rejects pre-aborted or mid-mock-aborted signals instead of returning mock output', async () => {
    const pre = new AbortController();
    pre.abort();
    const mock = createMockLlmClient(() => JSON.stringify({ ok: true }));
    await expect(
      mock.complete({ messages: [{ role: 'user', content: 'hi' }], signal: pre.signal }),
    ).rejects.toBeInstanceOf(LlmAbortError);

    const mid = new AbortController();
    const midMock = createMockLlmClient(() => {
      mid.abort();
      return JSON.stringify({ ok: true });
    });
    await expect(
      midMock.complete({ messages: [{ role: 'user', content: 'hi' }], signal: mid.signal }),
    ).rejects.toBeInstanceOf(LlmAbortError);
  });

  it('skips Gemini thought parts and picks the final JSON block rather than earlier examples', async () => {
    const gemini = new LlmClient(
      {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-test',
        provider: 'gemini',
        maxRetries: 0,
      },
      {
        fetch: mockFetch(
          async () =>
            new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        { thought: true, text: '思考草稿：{"wrong": 1}' },
                        { text: '{"right": 2}' },
                      ],
                    },
                    finishReason: 'STOP',
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        ),
      },
    );
    const parsed = await gemini.completeJson<{ right?: number; wrong?: number }>({
      messages: [{ role: 'user', content: 'json' }],
    });
    expect(parsed.data).toEqual({ right: 2 });
    expect(parsed.response.content).not.toContain('思考草稿');

    const mixed =
      'Example format: ```json\n{"wrong": 10}\n``` and inline {"alsoWrong": 11}; final answer:\n{"right": 42}';
    expect(JSON.parse(extractJsonPayload(mixed))).toEqual({ right: 42 });
  });
});

describe('LongStory failure boundaries, cancellation, budgets, and post-TTS lint', () => {
  it('normalizes malformed storyboard cue fields instead of crashing mergeLongStory', async () => {
    const llm = longOptionsMock({
      storyboard: {
        cues: [
          { line: 'l1', fx: 5, emotion: { bad: true }, motions: {} },
          { line: 'l2', motions: [null, { motionName: 123, expressionName: {} }] },
          { line: 'l3', se: 42, waitBeforeSec: 'soon' },
          null,
        ],
      },
    });
    const res = await generateLongBandoriStory({
      prompt: '高松灯在RiNG练习',
      llm,
      catalog: sampleCatalog(),
      targetLines: 16,
      translateTts: false,
    });
    expect(res.story.beats.filter((b) => b.kind === 'say')).toHaveLength(16);
    expect(res.warnings.length).toBeGreaterThanOrEqual(0);
  });

  it('retries empty dialogue via expansion and rejects a story that still has zero lines', async () => {
    const recoveredLlm = longOptionsMock({ dialogue: {}, expand: { lines: dialogueLines(16) } });
    const recovered = await generateLongBandoriStory({
      prompt: '高松灯在RiNG练习',
      llm: recoveredLlm,
      catalog: sampleCatalog(),
      targetLines: 16,
      translateTts: false,
    });
    expect(recovered.story.beats.filter((b) => b.kind === 'say')).toHaveLength(16);

    const emptyLlm = longOptionsMock({
      dialogue: { lines: [] },
      expand: { error: 'upstream busy' },
    });
    await expect(
      generateLongBandoriStory({
        prompt: '高松灯在RiNG练习',
        llm: emptyLlm,
        catalog: sampleCatalog(),
        targetLines: 16,
        translateTts: false,
      }),
    ).rejects.toThrow(/dialogue|lines|台词|empty|zero/i);
  });

  it('propagates a mid-storyboard abort and never runs downstream TTS translation', async () => {
    const controller = new AbortController();
    const stages: string[] = [];
    const llm = createMockLlmClient(({ request }) => {
      const stage = request.stage ?? '';
      stages.push(stage);
      if (stage === 'plan') return JSON.stringify(planPayload());
      if (stage === 'dialogue') return JSON.stringify({ lines: dialogueLines(16) });
      if (stage === 'storyboard') {
        controller.abort(new LlmAbortError('user cancelled'));
        throw new LlmAbortError('user cancelled');
      }
      if (stage === 'tts-translate') {
        return JSON.stringify({ lines: [] });
      }
      return '{}';
    });

    await expect(
      generateLongBandoriStory({
        prompt: '高松灯在RiNG练习',
        llm,
        catalog: sampleCatalog(),
        targetLines: 16,
        translateTts: true,
        enableDirectorReview: true,
        enableVoiceDirection: true,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(LlmAbortError);
    expect(stages).not.toContain('director-review');
    expect(stages).not.toContain('voice-direction');
    expect(stages).not.toContain('tts-translate');
  });

  it('reconciles scene budgets exactly to targetLines even when many scenes hit floors', async () => {
    const cast = [{ characterId: 36, costumeType: '036_casual-2023' }];
    const llm = longOptionsMock({
      plan: planPayload(8, cast),
      dialogue: { lines: dialogueLines(16) },
    });
    const res = await generateLongBandoriStory({
      prompt: '高松灯在RiNG练习',
      llm,
      catalog: sampleCatalog(),
      maxScenes: 8,
      targetLines: 16,
      translateTts: false,
    });
    const budgets = res.plan.scenes.map((s) => s.lineBudget);
    expect(budgets.reduce((a, b) => a + b, 0)).toBe(16);
  });

  it('binds speaker displayName to speakerId and recomputes lint after TTS voice overrides', async () => {
    const rule = VOICE_HONORIFIC_RULES.find((r) =>
      r.drifted.some((d) => !r.allowed.some((a) => `${d}、どうしよう。`.includes(a))),
    );
    expect(rule).toBeDefined();
    const speakerId = rule!.speakerId;
    const costumeType = `${String(speakerId).padStart(3, '0')}_casual-2023`;
    const manifest = manifestFor(costumeType, speakerId);
    const baseCatalog = sampleCatalog();
    const catalogWithModel: FullAssetCatalog = {
      ...baseCatalog,
      outfits: [...baseCatalog.outfits, outfitFor(speakerId)],
      models: { [costumeType]: manifest },
    };

    const cast = [{ characterId: speakerId, costumeType }];
    const lines = dialogueLines(16, speakerId).map((l) => ({ ...l, displayName: '错误的灯名牌' }));
    const drift = rule!.drifted.find(
      (d) => !rule!.allowed.some((a) => `${d}、どうしよう。`.includes(a)),
    )!;

    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') return JSON.stringify(planPayload(1, cast));
      if (request.stage === 'dialogue') return JSON.stringify({ lines });
      if (request.stage === 'storyboard') return JSON.stringify({ cues: [] });
      if (request.stage === 'tts-translate') {
        return JSON.stringify({
          lines: lines.map((_, i) => ({
            beatId: `l${i + 1}`,
            jpText: i === 0 ? `${drift}、どうしよう。` : '……そうだね。',
            emotion: '平静',
          })),
        });
      }
      return JSON.stringify({ lines: [] });
    });

    const result = await generateLongBandoriStory({
      prompt: '排练对话',
      llm,
      catalog: catalogWithModel,
      targetLines: 16,
      translateTts: true,
    });

    const sayBeats = result.story.beats.filter(
      (b): b is Extract<StoryBeat, { kind: 'say' }> => b.kind === 'say',
    );
    const canonical = getCharacterProfile(speakerId)!.name.cn.trim().split(/\s+/).pop();
    expect(sayBeats[0]?.displayName).toBe(canonical);
    expect(result.lint.diagnostics.some((d) => d.ruleId === 'VOICE_HONORIFICS')).toBe(true);
  });
});

describe('TTS batching abort and bounds', () => {
  it('propagates abort between TTS batches and stops issuing further LLM calls', async () => {
    const controller = new AbortController();
    const story = parseStoryScript({
      ...sampleStory(),
      beats: Array.from({ length: 12 }, (_, i) => ({
        kind: 'say',
        id: `s${i}`,
        speakerId: 36,
        displayName: '灯',
        body: `中文台词第${i}句，需要翻译。`,
        lipSyncMode: 1,
        motions: [],
      })),
    });
    let calls = 0;
    const llm = createMockLlmClient(({ request }) => {
      void request;
      calls += 1;
      if (calls === 1) controller.abort(new LlmAbortError('stop TTS'));
      throw new LlmAbortError('stop TTS');
    });
    await expect(
      attachJapaneseTtsDirection({ llm, story, batchSize: 2, signal: controller.signal }),
    ).rejects.toBeInstanceOf(LlmAbortError);
    expect(calls).toBe(1);
  });

  it('normalizes fractional or sub-1 batchSize to at least 1', async () => {
    const story = parseStoryScript({
      ...sampleStory(),
      language: 'jp',
      beats: Array.from({ length: 4 }, (_, i) => ({
        kind: 'say',
        id: `jp${i}`,
        speakerId: 36,
        displayName: '灯',
        body: '……そうだね。',
        lipSyncMode: 1,
        motions: [],
      })),
    });
    let calls = 0;
    const llm = createMockLlmClient(() => {
      calls += 1;
      return JSON.stringify({ lines: [] });
    });
    const res = await attachJapaneseTtsDirection({ llm, story, batchSize: 0.5 });
    expect(res.translated).toBe(4);
    expect(calls).toBe(4); // 4 single-line batches; JP pass-through needs no rescue
  });
});

describe('Polish, revise, agent, and single pipeline invariants', () => {
  it('preserves quoted spans and monologue status in both directions during polish', async () => {
    const base = [
      {
        id: 'l1',
        sceneId: 'scene-1',
        speakerId: 36,
        displayName: '灯',
        text: '我必须说「绝不放弃」给你听',
        monologue: false,
        reaction: false,
      },
      {
        id: 'l2',
        sceneId: 'scene-1',
        speakerId: 36,
        displayName: '灯',
        text: '今天排练还算顺利',
        monologue: false,
        reaction: false,
      },
      {
        id: 'l3',
        sceneId: 'scene-1',
        speakerId: 36,
        displayName: '灯',
        text: '（心里有点紧张）',
        monologue: true,
        reaction: false,
      },
    ];
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        lines: [
          { id: 'l1', text: '我们换种方式努力吧' },
          { id: 'l2', text: '（今天排练还算顺利）' },
          { id: 'l3', text: '心里一点也不紧张了' },
        ],
      }),
    );
    const res = await polishBandoriDialogue({
      dialogue: base,
      language: 'cn',
      era: 'modern_s3',
      castIds: [36],
      quotedLines: ['绝不放弃'],
      llm,
    });
    expect(res.changedCount).toBe(0);
    expect(res.dialogue).toEqual(base);
  });

  it('revise preserves omitted and malformed existing beats while applying valid edits', async () => {
    const story = sampleStory();
    const say1 = story.beats[1] as Extract<StoryBeat, { kind: 'say' }>;
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        title: '修改后的标题',
        beats: [
          { ...say1, body: '改好的第一句台词' },
          { kind: 'say', id: 'say-2', speakerId: 36, body: 'x', durationSec: -1 },
        ],
      }),
    );
    const res = await reviseBandoriStory({ story, instruction: '只改第一句台词', llm });
    const ids = res.story.beats.map((b) => b.id);
    expect(ids).toEqual(expect.arrayContaining(['lay-1', 'say-1', 'say-2']));
    expect(ids).toHaveLength(3);
    expect(res.story.title).toBe('修改后的标题');
    const updated = res.story.beats.find((b) => b.id === 'say-1');
    expect(updated?.kind === 'say' && updated.body).toBe('改好的第一句台词');
  });

  it('agent blocks premature finalize/done when lint still has errors and survives a malformed turn', async () => {
    const crowdedCast = [36, 37, 39].map((id) => ({
      characterId: id,
      costumeType: `0${id}_casual-2023`,
      displayName: `角色${id}`,
    }));
    const invalidDraft = {
      ...sampleStory(),
      appearCharacters: crowdedCast,
      // 3 actors onstage with zero offsets -> STAGE_CROWDING errors NOT auto-repaired.
      beats: [
        ...[3, 4, 7].map((slot, i) => ({
          kind: 'layout',
          id: `crowd-lay-${i}`,
          layoutType: 2,
          characterId: crowdedCast[i]!.characterId,
          costumeType: crowdedCast[i]!.costumeType,
          sideFrom: slot,
          sideTo: slot,
        })),
        {
          kind: 'say',
          id: 'crowd-say',
          speakerId: 36,
          displayName: '灯',
          body: '三个人同时在场说话测试。',
          lipSyncMode: 1,
          motions: [{ characterId: 36, motionName: 'nnf02', expressionName: 'default' }],
        },
      ],
    };
    const validDraft = sampleStory();
    let turn = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage !== 'agent') return '{}';
      turn += 1;
      if (turn === 1) return 'not valid JSON at all';
      if (turn === 2)
        return JSON.stringify({ tool: 'save_story_draft', args: { story: invalidDraft } });
      if (turn === 3) return JSON.stringify({ tool: 'finalize_story_draft', args: {} });
      if (turn === 4) return JSON.stringify({ done: true, story: invalidDraft });
      if (turn === 5)
        return JSON.stringify({ tool: 'save_story_draft', args: { story: validDraft } });
      return JSON.stringify({ tool: 'finalize_story_draft', args: {} });
    });

    const res = await generateAgentBandoriStory({
      prompt: '高松灯在RiNG排练',
      llm,
      catalog: sampleCatalog(),
      maxSteps: 10,
    });
    expect(turn).toBe(6);
    expect(res.trace[0]?.ok).toBe(false);
    expect(res.lint.ok).toBe(true);
  });

  it('agent rejects drafts with zero say beats, sanitizes numeric tool args, and supports search→expand', async () => {
    const index = new Sq8VectorIndex(1);
    for (let i = 0; i < 4; i += 1) {
      index.add({
        id: `doc-${i}`,
        text: `高松灯在RiNG排练写词的第${i}段官方剧情记录。`,
        metadata: { scenarioId: 'sc-1', region: 'cn', kind: 'scene', sourceKind: 'canon_story' },
      });
    }
    const retriever = new BandoriRagRetriever({ index });
    let expandCount = -1;
    let lookupCount = -1;
    let turn = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage !== 'agent') return '{}';
      turn += 1;
      const lastTool = [...request.messages]
        .reverse()
        .find((m) => m.content.startsWith('TOOL_RESULT('));
      if (turn === 1) {
        return JSON.stringify({
          tool: 'save_story_draft',
          args: {
            story: { ...sampleStory(), beats: [{ kind: 'wait', id: 'w-only', durationSec: 1 }] },
          },
        });
      }
      if (turn === 2) {
        return JSON.stringify({ tool: 'lookup_character', args: { query: '灯', limit: 'five' } });
      }
      if (turn === 3) {
        const rows = JSON.parse(
          String(lastTool?.content).replace(/^TOOL_RESULT\([^)]*\):\s*/, ''),
        ) as unknown[];
        lookupCount = Array.isArray(rows) ? rows.length : 0;
        return JSON.stringify({
          tool: 'search_official_corpus',
          args: { mode: 'search', query: '高松灯 排练', topK: 'abc' },
        });
      }
      if (turn === 4) {
        const payload = JSON.parse(
          String(lastTool?.content).replace(/^TOOL_RESULT\([^)]*\):\s*/, ''),
        ) as { items?: Array<{ scenarioId: string; ordinal: number }> };
        const first = payload.items?.[0];
        expect(first, String(lastTool?.content).slice(0, 400)).toBeDefined();
        return JSON.stringify({
          tool: 'search_official_corpus',
          args: {
            mode: 'expand',
            scenarioId: first!.scenarioId,
            ordinal: first!.ordinal,
          },
        });
      }
      if (turn === 5) {
        const records = JSON.parse(
          String(lastTool?.content).replace(/^TOOL_RESULT\([^)]*\):\s*/, ''),
        ) as Array<{ id: string }>;
        expandCount = Array.isArray(records) ? records.length : 0;
        return JSON.stringify({ tool: 'save_story_draft', args: { story: sampleStory() } });
      }
      return JSON.stringify({ tool: 'finalize_story_draft', args: {} });
    });

    const res = await generateAgentBandoriStory({
      prompt: '高松灯在RiNG排练',
      llm,
      catalog: sampleCatalog(),
      ragRetriever: retriever,
      maxSteps: 8,
    });
    expect(res.trace[0]?.ok).toBe(false);
    expect(lookupCount).toBeGreaterThan(0);
    expect(expandCount).toBeGreaterThan(0);
    expect(res.lint.ok).toBe(true);
  });

  it('agent director review rejects offstage and hallucinated motions using manifest allowlists', async () => {
    const base = sampleStory();
    const twoSay: StoryScript = {
      ...base,
      beats: [
        base.beats[0]!,
        base.beats[1]!,
        {
          kind: 'say',
          id: 'say-3',
          speakerId: 36,
          displayName: '灯',
          body: '第二句台词也有动作。',
          lipSyncMode: 1,
          closeWindow: false,
          hideWindowOnStart: false,
          offscreen: false,
          motions: [
            {
              characterId: 36,
              motionName: 'nnf02',
              expressionName: 'default',
              timingSyncValue: 0,
            },
          ],
        },
      ],
    };
    const manifest = manifestFor('036_casual-2023', 36, ['idle01', 'nnf02']);
    const catalog: FullAssetCatalog = {
      ...sampleCatalog(),
      models: { [manifest.bundleKey]: manifest },
    };
    let agentTurn = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'director-review') {
        return JSON.stringify({
          note: 'review',
          patches: [
            { id: 'say-1', characterId: 37, motionName: 'fake_offstage_clip' },
            { id: 'say-3', characterId: 36, motionName: 'fake_onstage_clip' },
          ],
        });
      }
      if (request.stage !== 'agent') return '{}';
      agentTurn += 1;
      if (agentTurn === 1)
        return JSON.stringify({ tool: 'save_story_draft', args: { story: twoSay } });
      if (agentTurn === 2) return JSON.stringify({ tool: 'submit_director_review', args: {} });
      return JSON.stringify({ tool: 'finalize_story_draft', args: {} });
    });

    const res = await generateAgentBandoriStory({
      prompt: '高松灯排练',
      llm,
      catalog,
      maxSteps: 5,
    });
    for (const beat of res.story.beats) {
      if (beat.kind !== 'say') continue;
      for (const m of beat.motions) {
        expect(m.motionName).not.toContain('fake_');
        expect(m.characterId).toBe(36);
      }
    }
  });

  it('single derives band/cast from prompt mentions without 3-member truncation and survives bad metadata', async () => {
    let seenUser = '';
    const llm = createMockLlmClient(({ request }) => {
      seenUser = request.messages[1]?.content ?? '';
      return JSON.stringify({
        title: '香澄与有咲',
        appearCharacters: [{ characterId: 'bad-id', costumeType: 123 }],
        initial: { bgId: 999 },
        beats: [
          { kind: 'camera', id: 'cam-bad', preset: 'zoom_in', durationSec: 0.5 },
          {
            kind: 'say',
            id: 'say-1',
            speakerId: 1,
            displayName: '灯',
            body: '今天也要闪闪发光地排练！',
            lipSyncMode: 1,
            motions: [{ characterId: 1, motionName: 'idle01', expressionName: 'default' }],
          },
        ],
      });
    });
    const res = await generateSingleBandoriStory({
      prompt: '户山香澄和有咲在仓库排练',
      llm,
      catalog: sampleCatalog(),
      targetDurationSec: 120,
    });
    expect(seenUser).toContain('120');
    for (const cid of [1, 2, 3, 4, 5]) {
      expect(seenUser).toContain(`"id":${cid}`);
    }
    const say = res.story.beats.find((b) => b.kind === 'say');
    expect(say?.kind).toBe('say');
    if (say?.kind === 'say') {
      expect(say.displayName).not.toBe('灯');
      expect(say.speakerId).toBe(1);
    }
  });

  it('single rejects a draft with zero valid non-camera say beats instead of emitting a dummy wait', async () => {
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        title: '空',
        beats: [{ kind: 'camera', id: 'c1', preset: 'zoom_in', durationSec: 1 }],
      }),
    );
    await expect(
      generateSingleBandoriStory({
        prompt: '户山香澄排练',
        llm,
        catalog: sampleCatalog(),
      }),
    ).rejects.toThrow(/say|beat|台词|valid|single/i);
  });

  it('reviewBandoriStory with persona contextText selects requested persona variants', async () => {
    const personas = loadDefaultPersonas();
    let systemPrompt = '';
    const llm = createMockLlmClient(({ request }) => {
      systemPrompt = request.messages[0]?.content ?? '';
      return JSON.stringify({ note: 'ok', patches: [] });
    });
    const story = { ...sampleStory(), meta: { ...sampleStory().meta, prompt: '' } };
    await reviewBandoriStory({
      story,
      personas,
      llm,
      contextText: '墨提斯登场',
    });
    const actingSection = systemPrompt.split('Curve-verified expressions:')[0] ?? '';
    expect(actingSection).toContain('- 墨提斯(338)');
    expect(actingSection).not.toContain('- 若叶睦(338)');
  });

  it('reviewBandoriStory skips fallback-branch patches for offstage targets without allowlists', async () => {
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        note: 'ok',
        patches: [{ id: 'say-1', characterId: 37, motionName: 'hallucinated_motion_xyz' }],
      }),
    );
    const res = await reviewBandoriStory({ story: sampleStory(), llm });
    const say = res.story.beats.find((b) => b.id === 'say-1');
    expect(say?.kind).toBe('say');
    if (say?.kind === 'say') {
      expect(say.motions.every((m) => m.characterId !== 37)).toBe(true);
      expect(say.motions.every((m) => m.motionName !== 'hallucinated_motion_xyz')).toBe(true);
    }
  });

  it('longStory prompt and merge agree that floating emotion icons are disabled', async () => {
    let storyboardPrompt = '';
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') return JSON.stringify(planPayload());
      if (request.stage === 'dialogue') return JSON.stringify({ lines: dialogueLines(16) });
      if (request.stage === 'storyboard') {
        storyboardPrompt = request.messages.map((m) => m.content).join('\n');
        return JSON.stringify({
          cues: [{ line: 'l1', emotion: 'sweat', motions: [] }],
        });
      }
      return '{}';
    });
    const res = await generateLongBandoriStory({
      prompt: '轻松搞笑的日常排练',
      llm,
      catalog: sampleCatalog(),
      targetLines: 16,
      translateTts: false,
    });
    expect(storyboardPrompt).not.toMatch(/0–2 tasteful accents/);
    expect(res.story.beats.every((b) => b.kind !== 'emotionIcon')).toBe(true);
  });

  it('longStory with partial non-abort expansion failure keeps non-empty draft', async () => {
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') return JSON.stringify(planPayload());
      if (request.stage === 'dialogue') return JSON.stringify({ lines: dialogueLines(4) }); // below 72% triggers expand
      if (request.stage === 'dialogue-expand') throw new Error('gateway timeout');
      if (request.stage === 'storyboard') return JSON.stringify({ cues: [] });
      return '{}';
    });
    const res = await generateLongBandoriStory({
      prompt: '高松灯排练',
      llm,
      catalog: sampleCatalog(),
      targetLines: 16,
      translateTts: false,
    });
    expect(res.story.beats.filter((b) => b.kind === 'say')).toHaveLength(4);
    expect(res.warnings.some((w) => w.includes('expansion'))).toBe(true);
  });
});
