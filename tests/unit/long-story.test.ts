/**
 * Unit tests for the upgraded long-story AI harness, two-tier catalog
 * selection, Japanese TTS pairing, and asset-pipeline fixes.
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  BackgroundCatalogEntry,
  BgmCatalogEntry,
  ModelManifestEntry,
  OutfitCatalogEntry,
  SeCatalogEntry,
} from '../../src/common/assetSchema.js';
import { findCharacterByName } from '../../src/common/bandori/characters.js';
import {
  formatAnnotatedMotions,
  nearestCanonical,
  selectPromptBackgrounds,
  selectPromptBgm,
  selectPromptOutfits,
  selectPromptSe,
} from '../../src/host/ai/catalogSelection.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { generateLongBandoriStory } from '../../src/host/ai/longStory.js';
import {
  clampTtsSpeed,
  inferEmotionFromBeat,
  isJapaneseSpeechText,
  sanitizeTtsCaption,
} from '../../src/host/ai/ttsText.js';
import { BestdoriClient } from '../../src/host/assets/bestdoriClient.js';
import { AssetCache } from '../../src/host/assets/assetCache.js';
import { buildCatalog } from '../../src/host/assets/catalogBuilder.js';
import { loadDefaultCatalogSemantics } from '../../src/host/assets/semanticsLoader.js';
import { CameraController } from '../../src/renderer/camera/cameraController.js';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MOCK_BGS: BackgroundCatalogEntry[] = [
  {
    bgId: 'bg01000',
    bundleKey: 'bg/scenario100',
    region: 'cn',
    locationGroup: 'livehouse',
    labelCn: 'RiNG 练习室',
    timeOfDay: 'indoor',
    indoor: true,
    moodTags: ['energetic'],
    width: 1024,
    height: 1024,
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  },
  {
    bgId: 'bg00065',
    bundleKey: 'bg/scenario6',
    region: 'cn',
    locationGroup: 'commercial',
    labelCn: '羽泽咖啡店',
    timeOfDay: 'indoor',
    indoor: true,
    moodTags: ['warm'],
    width: 1024,
    height: 1024,
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  },
  {
    bgId: 'bg00020',
    bundleKey: 'bg/scenario2',
    region: 'cn',
    locationGroup: 'school',
    labelCn: '花咲川教室',
    timeOfDay: 'indoor',
    indoor: true,
    moodTags: ['nostalgic'],
    width: 1024,
    height: 1024,
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  },
  {
    bgId: 'bg00739',
    bundleKey: 'bg/scenario73',
    region: 'cn',
    locationGroup: 'outdoor',
    labelCn: '黄昏的车站前',
    timeOfDay: 'evening',
    indoor: false,
    moodTags: ['warm'],
    width: 1024,
    height: 1024,
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  },
];

const MOCK_BGM: BgmCatalogEntry[] = [
  {
    id: '00_muon',
    kind: 'scenario',
    bundlePath: 'sound/scenario/bgm/00_muon',
    fileName: '00_Muon.mp3',
    region: 'cn',
    title: { jp: '00_muon', cn: '静音' },
    durationSec: 0,
    sampleRateHz: 32000,
    moodTags: ['calm'],
    intensity: 1,
    loopPolicy: 'play_once',
    isSilenceSentinel: true,
  },
  {
    id: '04_nobiri',
    kind: 'scenario',
    bundlePath: 'sound/scenario/bgm/04_nobiri',
    fileName: '04_Nobiri.mp3',
    region: 'cn',
    title: { jp: '04_nobiri', cn: '悠闲日常' },
    durationSec: 0,
    sampleRateHz: 32000,
    moodTags: ['calm', 'warm'],
    intensity: 2,
    loopPolicy: 'crossfade_loop',
    isSilenceSentinel: false,
  },
  {
    id: '05_sirious',
    kind: 'scenario',
    bundlePath: 'sound/scenario/bgm/05_sirious',
    fileName: '05_Sirious.mp3',
    region: 'cn',
    title: { jp: '05_sirious', cn: '严肃紧张' },
    durationSec: 0,
    sampleRateHz: 32000,
    moodTags: ['tense'],
    intensity: 4,
    loopPolicy: 'crossfade_loop',
    isSilenceSentinel: false,
  },
  {
    id: '08_sad',
    kind: 'scenario',
    bundlePath: 'sound/scenario/bgm/08_sad',
    fileName: '08_Sad.mp3',
    region: 'cn',
    title: { jp: '08_sad', cn: '悲伤倾诉' },
    durationSec: 0,
    sampleRateHz: 32000,
    moodTags: ['melancholy'],
    intensity: 2,
    loopPolicy: 'crossfade_loop',
    isSilenceSentinel: false,
  },
];

const MOCK_SE: SeCatalogEntry[] = [
  {
    id: 'event163:SE_WALK_NORMAL',
    seBundleName: 'event163',
    seName: 'SE_WALK_NORMAL',
    fileName: 'SE_WALK_NORMAL.mp3',
    region: 'cn',
    category: 'footsteps',
    descriptionCn: '脚步声',
    durationSec: 0,
    ambientLoopable: false,
  },
  {
    id: 'event101:SE_DOOR_OPEN',
    seBundleName: 'event101',
    seName: 'SE_DOOR_OPEN',
    fileName: 'SE_DOOR_OPEN.mp3',
    region: 'cn',
    category: 'door',
    descriptionCn: '开门声',
    durationSec: 0,
    ambientLoopable: false,
  },
];

const MOCK_OUTFITS: OutfitCatalogEntry[] = [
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
  {
    bundleKey: '036_school_summer-2023',
    characterId: 36,
    region: 'cn',
    runtime: 'cubism2',
    names: { jp: '夏制服', cn: '夏季校服' },
    category: 'school_summer',
    occasionTags: ['school'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: 'tomori_school_summer-2023.moc',
    modelManifestPath: 'cache/catalog/models/036_school_summer-2023.json',
  },
  {
    bundleKey: '037_casual-2023',
    characterId: 37,
    region: 'cn',
    runtime: 'cubism2',
    names: { jp: '私服', cn: '常服' },
    category: 'casual',
    occasionTags: ['casual'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: 'anon_casual-2023.moc',
    modelManifestPath: 'cache/catalog/models/037_casual-2023.json',
  },
  {
    bundleKey: '341_casual-2023',
    characterId: 341,
    region: 'jp',
    runtime: 'cubism2',
    names: { jp: '私服', cn: '常服' },
    category: 'casual',
    occasionTags: ['casual'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: 'sakiko_casual-2023.moc',
    modelManifestPath: 'cache/catalog/models/341_casual-2023.json',
  },
];

const MOCK_MANIFEST_TOMORI: ModelManifestEntry = {
  bundleKey: '036_casual-2023',
  characterId: 36,
  region: 'cn',
  runtime: 'cubism2',
  mocFile: 'tomori_casual-2023.moc',
  textures: [],
  motions: ['idle01', 'nnf01', 'nnf02', 'nnf03', 'sad01', 'smile01', 'serious01'],
  motionOverrides: [],
  expressions: ['default', 'sad01', 'smile01'],
  idleExpressionName: 'default',
  synthesizedModelJsonPath: 'live2d/chara/036_casual-2023/model.synthesized.json',
};

describe('catalogSelection — two-tier grounding', () => {
  it('ranks query-matching backgrounds first and keeps diversity', () => {
    const picked = selectPromptBackgrounds(MOCK_BGS, '去RiNG练习室排练', 3);
    expect(picked[0]?.bgId).toBe('bg01000');
    expect(picked).toHaveLength(3);
  });

  it('always retains 00_muon silence sentinel and matches mood', () => {
    const picked = selectPromptBgm(MOCK_BGM, '严肃争吵对峙', 3);
    expect(picked.some((b) => b.id === '00_muon')).toBe(true);
    expect(picked.some((b) => b.id === '05_sirious')).toBe(true);
  });

  it('selects SE and prefers explicit costume class', () => {
    const se = selectPromptSe(MOCK_SE, '推门进来', 2);
    expect(se[0]?.id).toBe('event101:SE_DOOR_OPEN');
    const outfits = selectPromptOutfits(MOCK_OUTFITS, 36, 'school_summer', 2);
    expect(outfits[0]?.bundleKey).toBe('036_school_summer-2023');
  });

  it('repairs near-miss asset IDs unambiguously via nearestCanonical', () => {
    expect(nearestCanonical('bg0100', ['bg01000', 'bg00065'])).toBe('bg01000');
    expect(nearestCanonical('05_serious', ['04_nobiri', '05_sirious', '08_sad'])).toBe(
      '05_sirious',
    );
    expect(nearestCanonical('completely_unrelated_xyz', ['bg01000', 'bg00065'])).toBeNull();
  });

  it('annotates modern motions with semantic cues', () => {
    const text = formatAnnotatedMotions(['idle01', 'nf01', 'nnf03', 'sad01', 'cry01'], 'modern_s3');
    expect(text).toContain('nnf03(');
    expect(text).toContain('闭眼');
  });
});

describe('characters short-name & Ave Mujica lookups', () => {
  it('resolves short given names and Ave Mujica plain English names', () => {
    expect(findCharacterByName('灯')?.id).toBe(36);
    expect(findCharacterByName('祥子')?.id).toBe(341);
    expect(findCharacterByName('Uika Misumi')?.id).toBe(337);
    expect(findCharacterByName('Doloris')?.id).toBe(337);
    expect(findCharacterByName('Sakiko Togawa')?.id).toBe(341);
  });
});

describe('ttsText — strict Japanese validation & emotion captions', () => {
  it('accepts natural Japanese (incl. 来/点/着/里) and rejects Chinese or mixed hybrids', () => {
    expect(isJapaneseSpeechText('……あの、今日の練習、どうだった？')).toBe(true);
    expect(isJapaneseSpeechText('未来へ着いたよ、視点の切り替えだね。')).toBe(true);
    expect(isJapaneseSpeechText('来週、里帰りするんだって。')).toBe(true);
    expect(isJapaneseSpeechText('……')).toBe(true);
    expect(isJapaneseSpeechText('今天练习得怎么样？')).toBe(false);
    expect(isJapaneseSpeechText('你们的歌を聞かせて')).toBe(false);
  });

  it('strips voice-identity words and clamps speeds properly', () => {
    expect(sanitizeTtsCaption('young girl soft voice, 静かに')).not.toMatch(/young|girl/i);
    expect(clampTtsSpeed(1.5, false)).toBe(1.08);
    expect(clampTtsSpeed(1.5, true)).toBe(1.18);
    expect(
      inferEmotionFromBeat({
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: '灯',
        body: '对不起……',
        lipSyncMode: 1,
        motions: [
          { characterId: 36, motionName: 'sad01', expressionName: 'sad01', timingSyncValue: 0 },
        ],
        closeWindow: false,
        hideWindowOnStart: false,
        offscreen: false,
      }),
    ).toBe('伤心');
  });
});

describe('bestdoriClient 403 circuit-breaker fix + catalogBuilder _info.json', () => {
  it('does not trip global circuit breaker on repeated HTTP 403 misses', async () => {
    const fetchImpl = vi.fn(async () => new Response('forbidden', { status: 403 }));
    const client = new BestdoriClient({
      fetchImpl: fetchImpl as typeof fetch,
      minIntervalMs: 0,
      maxRetries: 0,
      circuitBreakerFailures: 2,
      sleep: async () => undefined,
    });
    for (let i = 0; i < 6; i += 1) {
      await expect(
        client.fetchBytes(`https://bestdori.com/assets/cn/missing_${i}.png`),
      ).rejects.toThrow(/403/);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('discovers real costumes, songs, scenario100 BGs and dedups 00_muon via _info.json', async () => {
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'bt-info-cat-'));
    try {
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/_info.json')) {
          return new Response(
            JSON.stringify({
              bg: { scenario100: {} },
              sound: {
                scenario: { bgm: { '00_muon': {}, '04_nobiri': {} } },
                se: { event163: {} },
                bgm001: {},
              },
              live2d: {
                chara: {
                  '036_casual-2023': {},
                  '036_school_summer-2023': {},
                  '036_live_default': {},
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/bands/all.1.json')) {
          return new Response(
            JSON.stringify({
              '45': {
                bandId: 45,
                bandName: ['MyGO!!!!!', 'MyGO!!!!!', 'MyGO!!!!!', 'MyGO!!!!!'],
                mainMusic: true,
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/characters/all.5.json')) {
          return new Response(
            JSON.stringify({
              '36': {
                characterId: 36,
                bandId: 45,
                characterName: ['高松 燈', 'Tomori Takamatsu', '高松 燈', '高松 灯'],
                colorCode: '#77BBDD',
                seasonCostumeListMap: {
                  entries: {
                    season_3: {
                      entries: [
                        {
                          live2dAssetBundleName: '036_casual-2023',
                          costumeType: 'CASUAL',
                          seasonCostumeType: 'CASUAL_SPRING',
                        },
                        {
                          live2dAssetBundleName: '036_school_summer-2023',
                          costumeType: 'UNIFORM',
                          seasonCostumeType: 'UNIFORM_SUMMER',
                        },
                      ],
                    },
                  },
                },
              },
              '335': { characterId: 335, bandId: 1, characterName: ['ましろスライム'] },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/costumes/all.5.json')) {
          return new Response(
            JSON.stringify({
              '100': {
                characterId: 36,
                assetBundleName: '036_live_default',
                description: ['ステージ', 'Stage', '舞台', '舞台'],
              },
              '101': {
                characterId: 36,
                assetBundleName: '036_nonexistent_bundle',
                description: ['なし', 'None', '無', '无'],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/songs/all.5.json')) {
          return new Response(
            JSON.stringify({
              '1': { bandId: 45, musicTitle: ['迷星叫', 'Mayoiuta', '迷星叫', '迷星叫'] },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/bg/scenario100.json'))
          return new Response(JSON.stringify(['bg01000.png']), { status: 200 });
        if (url.includes('/sound/se/event163.json'))
          return new Response(JSON.stringify(['SE_WALK_NORMAL.mp3']), { status: 200 });
        return new Response('not found', { status: 404 });
      });

      const client = new BestdoriClient({
        fetchImpl: fetchImpl as typeof fetch,
        minIntervalMs: 0,
        maxRetries: 0,
        sleep: async () => undefined,
      });
      const cat = await buildCatalog(client, {
        catalogDir: tempDir,
        regions: ['cn'],
        semantics: {
          backgrounds: {
            bg01000: {
              labelCn: 'RiNG 练习室',
              locationGroup: 'livehouse',
              indoor: true,
              timeOfDay: 'indoor',
              moodTags: ['energetic'],
            },
          },
          bgm: {
            '04_nobiri': {
              labelCn: '悠闲日常',
              exactFileName: '04_Nobiri.mp3',
              moodTags: ['calm'],
            },
          },
        },
      });
      // NPC 335 excluded
      expect(cat.characters.some((c) => c.id === 335)).toBe(false);
      // Nonexistent bundle excluded
      expect(cat.outfits.some((o) => o.bundleKey === '036_nonexistent_bundle')).toBe(false);
      expect(cat.outfits.some((o) => o.bundleKey === '036_live_default')).toBe(true);
      expect(cat.outfits.some((o) => o.bundleKey === '036_school_summer-2023')).toBe(true);
      // Scenario100 BG discovered with CN label
      expect(cat.backgrounds.find((b) => b.bgId === 'bg01000')?.labelCn).toBe('RiNG 练习室');
      // 00_muon deduplicated (no duplicate 00_Muon!) and exact mixed case preserved
      expect(cat.bgm.filter((b) => b.id.toLowerCase() === '00_muon')).toHaveLength(1);
      expect(cat.bgm.find((b) => b.id === '04_nobiri')?.fileName).toBe('04_Nobiri.mp3');
      // Song BGM included
      expect(cat.bgm.some((b) => b.id === 'song_bgm001')).toBe(true);
      // SE categorized by filename, not bundle name
      expect(cat.se.find((s) => s.id === 'event163:SE_WALK_NORMAL')?.category).toBe('footsteps');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('generateLongBandoriStory — line-ID verbatim merge + JP ttsText', () => {
  it('merges dialogue verbatim across scenes, exits leaving actors, attaches JP ttsText', async () => {
    const mock = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') {
        return JSON.stringify({
          title: '雨后的RiNG',
          logline: '灯与爱音在练习后敞开心扉',
          understanding: {
            plotBeats: ['练习后独处', '车站前告别'],
            backstory: [],
            knowledgeBoundaries: [],
            pairwiseAddress: ['爱音->灯: 灯酱'],
            quotedLines: [],
            avoidList: [],
          },
          cast: [
            { characterId: 36, costumeType: '036_casual-2023' },
            { characterId: 37, costumeType: '037_casual-2023' },
          ],
          scenes: [
            {
              title: '练习室',
              mood: 'warm',
              locationHint: 'RiNG',
              telop: 'RiNG 练习室',
              bgId: 'bg01000',
              bgm: '04_nobiri',
              characterIds: [36, 37],
              lineBudget: 2,
              summary: '练习结束',
            },
            {
              title: '车站前',
              mood: 'melancholy',
              locationHint: '车站',
              telop: '黄昏的车站前',
              bgId: 'bg00739',
              bgm: '08_sad',
              characterIds: [36],
              lineBudget: 2,
              summary: '灯的独白',
            },
          ],
        });
      }
      if (request.stage === 'dialogue' || request.stage === 'dialogue-expand') {
        return JSON.stringify({
          lines: [
            {
              sceneId: 'scene-1',
              speakerId: 37,
              displayName: '爱音',
              text: '灯酱，今天弹得超棒！',
              monologue: false,
            },
            {
              sceneId: 'scene-1',
              speakerId: 36,
              displayName: '灯',
              text: '……谢谢。',
              monologue: false,
            },
            {
              sceneId: 'scene-2',
              speakerId: 36,
              displayName: '灯',
              text: '（还想再多唱一会儿……）',
              monologue: true,
            },
          ],
        });
      }
      if (request.stage === 'storyboard') {
        return JSON.stringify({
          cues: [
            {
              line: 'l1',
              motions: [{ characterId: 37, motionName: 'nnf02', expressionName: 'default' }],
              se: 'event101:SE_DOOR_OPEN',
            },
            {
              line: 'l2',
              motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
              closeWindow: true,
            },
            {
              line: 'l3',
              motions: [{ characterId: 36, motionName: 'sad01', expressionName: 'sad01' }],
              camera: { command: 'Focus', targetCharacterId: 36, distance: 3, durationSec: 0.5 },
            },
          ],
        });
      }
      if (request.stage === 'tts-translate') {
        return JSON.stringify({
          lines: [
            {
              beatId: 'l1',
              jpText: 'ともりん、今日の演奏すっごく良かったよ！',
              emotion: '开心',
              ttsCaption: '明るく弾む声',
              ttsSpeed: 1.03,
              specialScene: false,
            },
            {
              beatId: 'l2',
              jpText: '……ありがとう。',
              emotion: '平静',
              ttsCaption: '静かで柔らかい声',
              ttsSpeed: 0.96,
              specialScene: false,
            },
            {
              beatId: 'l3',
              jpText: '（……もっと、歌っていたいな）',
              emotion: '伤心',
              ttsCaption: '少し切なく静かに',
              ttsSpeed: 0.94,
              specialScene: true,
            },
          ],
        });
      }
      return '{}';
    });

    const result = await generateLongBandoriStory({
      prompt: '写一段灯和爱音在RiNG练习后去车站前的故事',
      llm: mock,
      catalog: {
        backgrounds: MOCK_BGS,
        bgm: MOCK_BGM,
        se: MOCK_SE,
        outfits: MOCK_OUTFITS,
        models: { '036_casual-2023': MOCK_MANIFEST_TOMORI },
      },
      targetLines: 16,
    });

    const says = result.story.beats.filter((b) => b.kind === 'say');
    expect(says).toHaveLength(3);
    // Verbatim CN subtitles preserved!
    expect(says[0]?.kind === 'say' && says[0].body).toBe('灯酱，今天弹得超棒！');
    expect(says[2]?.kind === 'say' && says[2].lipSyncMode).toBe(2);
    // JP ttsText + captions attached inside VoiceCue!
    expect(says[0]?.kind === 'say' && says[0].voice?.textOverride).toContain('ともりん');
    expect(says[2]?.kind === 'say' && says[2].voice?.ttsSpecialScene).toBe(true);
    // Actor 37 exited before scene-2!
    const exits = result.story.beats.filter((b) => b.kind === 'layout' && b.layoutType === 3);
    expect(exits.some((e) => e.kind === 'layout' && e.characterId === 37)).toBe(true);
    // Scene BG change & BGM change emitted!
    expect(
      result.story.beats.some(
        (b) => b.kind === 'effect' && b.effectType === 7 && b.stringValSub === 'bg00739',
      ),
    ).toBe(true);
    expect(
      result.story.beats.some(
        (b) => b.kind === 'sound' && b.channel === 'bgm' && b.bgm === '08_sad',
      ),
    ).toBe(true);
    // No camera beats emitted even though mock storyboard sent one!
    expect(result.story.beats.some((b) => b.kind === 'camera')).toBe(false);
    // Track concurrent actors on stage — never exceeds 2!
    const live = new Set<number>();
    let maxConcurrent = 0;
    for (const beat of result.story.beats) {
      if (beat.kind === 'layout' && beat.layoutType === 2) live.add(beat.characterId);
      if (beat.kind === 'layout' && beat.layoutType === 3) live.delete(beat.characterId);
      maxConcurrent = Math.max(maxConcurrent, live.size);
    }
    expect(maxConcurrent).toBeLessThanOrEqual(2);
    // Previous scene's last say beat closes the window before the new scene's telop!
    expect(says[1]?.kind === 'say' && says[1].closeWindow).toBe(true);
    // Linter completely clean!
    if (result.lint.errorCount > 0) {
      throw new Error(
        JSON.stringify(result.lint.diagnostics.filter((d) => d.severity === 'ERROR')),
      );
    }
    expect(result.lint.errorCount).toBe(0);
  });

  it('swaps actors smoothly inside one scene when a 3rd character speaks (never >2 onstage) and marks offscreen monologues', async () => {
    const mock = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') {
        return JSON.stringify({
          title: '三人轮换测试',
          logline: '同场第三人切入与场外独白',
          understanding: {
            plotBeats: [],
            backstory: [],
            knowledgeBoundaries: [],
            pairwiseAddress: [],
            quotedLines: [],
            avoidList: [],
          },
          cast: [
            { characterId: 36, costumeType: '036_casual-2023' },
            { characterId: 37, costumeType: '037_casual-2023' },
            { characterId: 341, costumeType: '341_casual-2023' },
          ],
          scenes: [
            {
              title: 'RiNG',
              mood: 'warm',
              telop: 'RiNG 练习室',
              bgId: 'bg01000',
              bgm: '04_nobiri',
              characterIds: [36, 37],
              lineBudget: 4,
              summary: '轮换测试',
            },
          ],
        });
      }
      if (request.stage === 'dialogue' || request.stage === 'dialogue-expand') {
        return JSON.stringify({
          lines: [
            { sceneId: 'scene-1', speakerId: 36, displayName: '灯', text: '大家……' },
            { sceneId: 'scene-1', speakerId: 37, displayName: '爱音', text: '没关系！' },
            { sceneId: 'scene-1', speakerId: 341, displayName: '祥子', text: '……打扰了。' },
            {
              sceneId: 'scene-1',
              speakerId: 37,
              displayName: '爱音',
              text: '（她怎么来了？）',
              monologue: true,
            },
          ],
        });
      }
      if (request.stage === 'storyboard') {
        return JSON.stringify({ cues: [] });
      }
      return JSON.stringify({ lines: [] });
    });

    const result = await generateLongBandoriStory({
      prompt: '灯、爱音、祥子同场测试',
      llm: mock,
      catalog: {
        backgrounds: MOCK_BGS,
        bgm: MOCK_BGM,
        se: MOCK_SE,
        outfits: MOCK_OUTFITS,
      },
      targetLines: 16,
      translateTts: false,
    });

    const live = new Set<number>();
    let maxConcurrent = 0;
    for (const beat of result.story.beats) {
      if (beat.kind === 'layout' && beat.layoutType === 2) live.add(beat.characterId);
      if (beat.kind === 'layout' && beat.layoutType === 3) live.delete(beat.characterId);
      maxConcurrent = Math.max(maxConcurrent, live.size);
    }
    expect(maxConcurrent).toBeLessThanOrEqual(2);
    // 3rd speaker (341) entered while one actor exited cleanly.
    const exits = result.story.beats.filter((b) => b.kind === 'layout' && b.layoutType === 3);
    expect(exits.length).toBeGreaterThanOrEqual(1);
    // No cameras emitted, and linter zero errors (non-blocking layoutType 1 needs no 1.2s freeze!).
    expect(result.story.beats.some((b) => b.kind === 'camera')).toBe(false);
    expect(result.lint.errorCount).toBe(0);
    // If speaker 37 was exited before her monologue, it should be flagged offscreen.
    const mono = result.story.beats.find((b) => b.kind === 'say' && b.id === 'l4');
    expect(mono?.kind === 'say' && mono.lipSyncMode).toBe(2);
  });
});

describe('review regression fixes', () => {
  it('CameraController Focus distance=0 without target resets x, y, and zoomMul to 0/0/1', () => {
    const cam = new CameraController();
    cam.execute({ command: 'Focus', targetSlot: 3, distance: 1, durationSec: 0 }, 0);
    expect(cam.shot.x).toBeLessThan(0);
    expect(cam.shot.distance).toBe(1);
    cam.execute({ command: 'Focus', distance: 0, durationSec: 0 }, 100);
    expect(cam.shot).toEqual({ distance: 0, x: 0, y: 0, zoomMul: 1 });
  });

  it('semanticsLoader infers mixed-case exactFileName from mined-bgm.json keys', async () => {
    const sem = await loadDefaultCatalogSemantics();
    expect(sem.bgm?.['12_Odekake']?.exactFileName).toBe('12_Odekake.mp3');
    expect(sem.bgm?.['12_odekake']?.exactFileName).toBe('12_Odekake.mp3');
  });

  it('ensureModelManifest rejects Cubism 4 (.moc3) manifests instead of stamping cubism2', async () => {
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'bt-moc3-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    try {
      const fetchImpl = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              Base: {
                model: { bundleName: 'live2d/chara/999_test', fileName: 'test.moc3.bytes' },
                textures: [],
                motions: [],
                expressions: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
      const client = new BestdoriClient({
        fetchImpl: fetchImpl as typeof fetch,
        minIntervalMs: 0,
        maxRetries: 0,
        sleep: async () => undefined,
      });
      const cache = new AssetCache({
        cacheDir: 'assets',
        catalogDir: 'catalog',
        client,
      });
      await expect(cache.ensureModelManifest('999_test')).rejects.toThrow(/moc3|Cubism 4/i);
    } finally {
      cwdSpy.mockRestore();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
