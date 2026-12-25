/**
 * Shared fixtures for `tests/unit/rag-and-ai.test.ts`.
 *
 * Kept in a separate module so the test file stays readable and so the
 * scenario / outline / draft payloads can be reused across suites.
 */
import type { DraftScript, PlannerOutline, StagedAssetCatalog } from '../../src/host/ai/staged.js';
import type { CorpusChunk } from '../../src/host/rag/corpusIngester.js';

export const SQUARE_INDEX_HELPERS = true;

/**
 * A small but structurally complete GBP scenario payload (19-key `Base`),
 * modelled on `band_mygo_010`: BG swap + telop + `00_Muon` drop, Sakiko kanji
 * `私`, an inner monologue (`lipSyncMode: 2`) and `nnf*` motions.
 */
export function makeStory(): Record<string, unknown> {
  return {
    m_GameObject: { m_FileID: 0, m_PathID: '0' },
    m_Enabled: 1,
    m_Script: { m_FileID: 0, m_PathID: '6adbc306fd0be204' },
    m_Name: 'Scenarioband8-010',
    scenarioSceneId: 'band8-010',
    storyType: 0,
    appearCharacters: [
      { characterId: 341, costumeType: '341_casual-2023' },
      { characterId: 36, costumeType: '036_casual-2023' },
      { characterId: 39, costumeType: '039_casual-2023' },
    ],
    firstLayout: [],
    firstBgm: '04_Nobiri',
    firstBackground: 'bg00053',
    firstBackgroundBundleName: 'bg/scenario5',
    snippets: [
      { actionType: 6, progressType: 1, referenceIndex: 0, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 1, progressType: 1, referenceIndex: 0, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 1, progressType: 1, referenceIndex: 1, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 7, progressType: 1, referenceIndex: 0, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 6, progressType: 1, referenceIndex: 1, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 6, progressType: 1, referenceIndex: 2, delay: 0, isWaitForSkipMode: 0 },
      { actionType: 1, progressType: 1, referenceIndex: 2, delay: 0, isWaitForSkipMode: 0 },
    ],
    talkData: [
      {
        talkCharacters: [{ characterId: 341 }],
        windowDisplayName: '祥子',
        body: '那么，灯同学。\n我来给你介绍大家',
        tention: 0,
        lipSyncMode: 1,
        motionChangeFactor: 1,
        motions: [
          { characterId: 341, motionName: 'nnf05', expressionName: 'default', timingSyncValue: 0 },
        ],
        voices: [{ characterId: 341, voiceId: 'event235-10-001', volume: 1 }],
        speed: 0,
        fontSize: 0,
        whenFinishCloseWindow: 0,
        requirePlayEffect: 0,
        effectReferenceIdx: 0,
        requirePlaySound: 0,
        soundReferenceIdx: 0,
        whenStartHideWindow: 0,
      },
      {
        talkCharacters: [{ characterId: 36 }],
        windowDisplayName: '灯',
        body: '（……なんだか、緊張する）',
        tention: 0,
        lipSyncMode: 2,
        motionChangeFactor: 1,
        motions: [
          { characterId: 36, motionName: 'nnf02', expressionName: 'sad01', timingSyncValue: 0 },
        ],
        voices: [{ characterId: 36, voiceId: 'event235-10-002', volume: 1 }],
        speed: 0,
        fontSize: 0,
        whenFinishCloseWindow: 0,
        requirePlayEffect: 0,
        effectReferenceIdx: 0,
        requirePlaySound: 0,
        soundReferenceIdx: 0,
        whenStartHideWindow: 0,
      },
      {
        talkCharacters: [{ characterId: 39 }],
        windowDisplayName: 'そよ',
        body: 'ずっと心配してたんだよ？',
        tention: 0,
        lipSyncMode: 1,
        motionChangeFactor: 1,
        motions: [
          { characterId: 39, motionName: 'nf03', expressionName: 'default', timingSyncValue: 0 },
        ],
        voices: [{ characterId: 39, voiceId: 'event235-10-003', volume: 1 }],
        speed: 0,
        fontSize: 0,
        whenFinishCloseWindow: 1,
        requirePlayEffect: 0,
        effectReferenceIdx: 0,
        requirePlaySound: 0,
        soundReferenceIdx: 0,
        whenStartHideWindow: 0,
      },
    ],
    selectableData: [],
    layoutData: [
      {
        type: 2,
        sideFrom: 4,
        sideFromOffsetX: 0,
        sideTo: 4,
        sideToOffsetX: 0,
        depthType: 0,
        characterId: 341,
        costumeType: '341_casual-2023',
        motionName: '',
        expressionName: 'default',
        moveSpeedType: 0,
      },
      {
        type: 2,
        sideFrom: 3,
        sideFromOffsetX: 0,
        sideTo: 3,
        sideToOffsetX: 0,
        depthType: 0,
        characterId: 36,
        costumeType: '036_casual-2023',
        motionName: '',
        expressionName: 'default',
        moveSpeedType: 0,
      },
      {
        type: 2,
        sideFrom: 7,
        sideFromOffsetX: 0,
        sideTo: 7,
        sideToOffsetX: 0,
        depthType: 0,
        characterId: 39,
        costumeType: '039_casual-2023',
        motionName: '',
        expressionName: 'default',
        moveSpeedType: 0,
      },
    ],
    specialEffectData: [
      {
        effectType: 8,
        stringVal: '羽泽咖啡店',
        stringValSub: '',
        duration: 2.4,
        animationTriggerName: '',
      },
      {
        effectType: 7,
        stringVal: 'bg/scenario1',
        stringValSub: 'bg01010',
        duration: 0,
        animationTriggerName: '',
      },
      { effectType: 2, stringVal: '', stringValSub: '', duration: 1.5, animationTriggerName: '' },
    ],
    soundData: [{ playMode: 0, bgm: '00_Muon', se: '', volume: 1, seBundleName: '', duration: 3 }],
    needBundleNames: [],
    includeSoundDataBundleNames: [],
  };
}

/** One pre-built corpus chunk (used by the vector-index suite). */
export function buildChunk(): CorpusChunk {
  return {
    id: 'band8-010#scene-0',
    kind: 'scene',
    scenarioId: 'band8-010',
    text: '[band:MyGO!!!!!] [loc:羽泽咖啡店] [mood:tense]\n祥子(nnf05): 那么，灯同学。',
    metadata: {
      scenarioId: 'band8-010',
      bandIds: [45],
      characterIds: [341, 36],
      location: '羽泽咖啡店',
      mood: 'tense',
      era: 'modern_s3',
      kind: 'scene',
    },
  };
}

/** A deterministic asset catalog for the staged harness tests. */
export function minimalCatalog(): StagedAssetCatalog {
  return {
    backgrounds: [
      { bgId: 'bg00053', bundleKey: 'bg/scenario5', label: '羽泽咖啡店', moodTags: ['tense'] },
      { bgId: 'bg01010', bundleKey: 'bg/scenario1', label: '屋顶', moodTags: ['melancholy'] },
    ],
    bgm: [
      { id: '04_Nobiri', title: 'のびり', moodTags: ['everyday'] },
      { id: '08_Sad', title: 'Sad', moodTags: ['tense'] },
    ],
    se: ['SE_DOOR_C_OPEN', 'SE_RAIN_NORMAL_ROOM'],
    models: {
      36: {
        motions: ['idle01', 'nf01', 'nf02', 'nf03', 'nnf01', 'nnf02', 'nnf03', 'nnf04', 'nnf05'],
        expressions: ['default', 'sad01', 'serious01'],
        idleExpressionName: 'idle01',
      },
      37: {
        motions: ['idle01', 'nf02', 'nnf02', 'smile01'],
        expressions: ['default'],
      },
      39: {
        motions: ['idle01', 'nf03', 'nnf03', 'smile01'],
        expressions: ['default'],
      },
    },
    outfits: {
      36: ['036_casual-2023', '036_school_winter-2023', '036_live_default'],
      37: ['037_casual-2023', '037_school_winter-2023'],
      39: ['039_casual-2023', '039_live_default'],
    },
  };
}

/** Stage 1 planner outline fixture (no asset ids — as the planner must be). */
export function plannerOutlineFixture(): PlannerOutline {
  return {
    title: '羽泽咖啡店的对话',
    logline: '灯与そよ在咖啡店聊起过去',
    moodArc: ['tense', 'melancholy'],
    castIds: [36, 39],
    scenes: [
      {
        title: '咖啡店',
        mood: 'tense',
        locationHint: '羽泽咖啡店',
        beats: ['opening telop', 'banter', 'dramatic pause', 'climax', 'closing beat'],
        lineBudget: 24,
        characterIds: [36, 39],
      },
      {
        title: '屋顶',
        mood: 'melancholy',
        locationHint: '屋顶',
        beats: ['silence', 'confession', 'closing beat'],
        lineBudget: 16,
        characterIds: [36],
      },
    ],
  };
}

/** Stage 3 writer draft fixture — deliberately contains repairable errors. */
export function scriptDraftFixture(): DraftScript {
  return {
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
            body: '（……ここに来るのは久しぶり）',
            lipSyncMode: 1,
            motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
          },
          { kind: 'wait', durationSec: 0.8 },
          {
            kind: 'say',
            speakerId: 39,
            displayName: 'そよ',
            body: 'ずっと心配してたんだよ？\n学校休んでるし、返事も全然ないから――',
            lipSyncMode: 1,
            motions: [{ characterId: 39, motionName: 'nf03', expressionName: 'default' }],
          },
        ],
      },
      {
        bgId: 'bg01010',
        telop: '屋顶',
        bgm: null,
        beats: [
          {
            kind: 'say',
            speakerId: 36,
            displayName: '灯',
            body: '……本当に、やめちゃうの？',
            lipSyncMode: 1,
            motions: [{ characterId: 36, motionName: 'nnf01', expressionName: 'default' }],
          },
        ],
      },
    ],
  };
}
