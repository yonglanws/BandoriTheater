/**
 * Unit tests for the canonical BanG Dream! registries and the native GBP
 * scenario importer (`src/common/bandori/`).
 *
 * Pinned facts (docs/research/05-bandori-official-story-grammar.md):
 *  - all 9 main bands, including Bestdori bandId `46` (Ave Mujica);
 *  - all 45 characters (ids 1..40 + Ave Mujica 337..341, Sakiko `私`);
 *  - the 19 verified top-level `Base` keys of a Bestdori-ripped GBP `.asset`;
 *  - all 16 `specialEffectData` effect types, `lipSyncMode` 0/1/2 (incl. `（…）`
 *    inner monologues), the `900000` duo sentinel, the `00_Muon` silence
 *    sentinel, the ev346 trio `±95px` widening, dangling-reference warnings.
 */
import { describe, expect, it } from 'vitest';

import { BAND_IDS } from '../../src/common/assetSchema.js';
import {
  ALL_BAND_IDS,
  BAND_PROFILES,
  findBandByName,
  getBandByKey,
  getBandProfile,
  isBandId,
  listBands,
  type BandKey,
} from '../../src/common/bandori/bands.js';
import {
  ALL_CHARACTER_IDS,
  CHARACTER_PROFILES,
  findCharacterByName,
  getCharacterProfile,
  listCharactersByBand,
} from '../../src/common/bandori/characters.js';
import {
  DEFAULT_COSTUME_TYPE,
  FALLBACK_BG_BUNDLE,
  FALLBACK_BG_ID,
  GBP_BASE_KEYS,
  GBP_BASE_KEY_COUNT,
  GBP_SNIPPET_ACTIONS,
  GBP_STAGE_SLOT_X_PX,
  GbpBaseObjectSchema,
  GbpScenarioSourceSchema,
  UNKNOWN_SPEAKER_NAME,
  importGbpScenario,
  isEv346TrioSlot,
  isGbpEffectType,
  isMonologueBody,
  resolveStageSlotFrame,
  unwrapGbpScenarioBase,
} from '../../src/common/bandori/gbpImporter.js';
import {
  DUO_SPEAKER_ID,
  EV346_SLOT_OFFSETS,
  GBP_EFFECT_TYPES,
  SILENCE_BGM,
  STORY_SCRIPT_FORMAT,
  StoryScriptSchema,
  type LayoutBeat,
  type SayBeat,
  type SoundBeat,
  type StoryBeat,
  type StoryScript,
} from '../../src/common/storySchema.js';

// ---------------------------------------------------------------------------
// Fixtures: a realistic 19-key `{ Base: {...} }` GBP episode
// ---------------------------------------------------------------------------

const ALL_19_BASE_KEYS = [
  'm_GameObject',
  'm_Enabled',
  'm_Script',
  'm_Name',
  'scenarioSceneId',
  'storyType',
  'appearCharacters',
  'firstLayout',
  'firstBgm',
  'firstBackground',
  'firstBackgroundBundleName',
  'snippets',
  'talkData',
  'selectableData',
  'layoutData',
  'specialEffectData',
  'soundData',
  'needBundleNames',
  'includeSoundDataBundleNames',
] as const;

function snippet(actionType: number, referenceIndex: number, delay = 0, progressType = 1) {
  return { actionType, progressType, referenceIndex, delay, isWaitForSkipMode: 0 };
}

function layout(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

function talk(overrides: Record<string, unknown> = {}) {
  return {
    talkCharacters: [{ characterId: 341 }],
    windowDisplayName: '祥子',
    body: '……灯同学。',
    tention: 0,
    lipSyncMode: 1,
    motionChangeFactor: 1,
    motions: [
      { characterId: 341, motionName: 'nnf05', expressionName: 'default', timingSyncValue: 0 },
    ],
    voices: [{ characterId: 341, voiceId: 'event307-02-001', volume: 1 }],
    speed: 0,
    fontSize: 0,
    whenFinishCloseWindow: 0,
    requirePlayEffect: 0,
    effectReferenceIdx: 0,
    requirePlaySound: 0,
    soundReferenceIdx: 0,
    whenStartHideWindow: 0,
    ...overrides,
  };
}

/** One specialEffectData item per official `effectType` 1..16. */
const SPECIAL_EFFECTS = [
  { effectType: 1, stringVal: '', stringValSub: '', duration: 1.5, animationTriggerName: '' },
  { effectType: 2, stringVal: '', stringValSub: '', duration: 1.5, animationTriggerName: '' },
  { effectType: 3, stringVal: '', stringValSub: '', duration: 1, animationTriggerName: '' },
  { effectType: 4, stringVal: '', stringValSub: '', duration: 1.5, animationTriggerName: '' },
  { effectType: 5, stringVal: '', stringValSub: '', duration: 0.5, animationTriggerName: '' },
  { effectType: 6, stringVal: '', stringValSub: '', duration: 0.5, animationTriggerName: '' },
  {
    effectType: 7,
    stringVal: 'bg/scenario1',
    stringValSub: 'bg00014',
    duration: 0,
    animationTriggerName: '',
  },
  {
    effectType: 8,
    stringVal: '羽沢珈琲店',
    stringValSub: '',
    duration: 2.4,
    animationTriggerName: '',
  },
  { effectType: 9, stringVal: '', stringValSub: '', duration: 0.5, animationTriggerName: '' },
  { effectType: 10, stringVal: '', stringValSub: '', duration: 0.5, animationTriggerName: '' },
  {
    effectType: 11,
    stringVal: 'reserved',
    stringValSub: 'reserved_sub',
    duration: 0,
    animationTriggerName: 'anim_reserved',
  },
  { effectType: 12, stringVal: '', stringValSub: '', duration: 0, animationTriggerName: '' },
  { effectType: 13, stringVal: '', stringValSub: '', duration: 0, animationTriggerName: '' },
  { effectType: 14, stringVal: '', stringValSub: '', duration: 0, animationTriggerName: '' },
  {
    effectType: 15,
    stringVal: 'lyrics_mayoiboshinouta',
    stringValSub: 'scenario/effects/lyrics_mayoiboshinouta',
    duration: 0,
    animationTriggerName: 'anim_start',
  },
  {
    effectType: 16,
    stringVal: 'lyrics_mayoiboshinouta',
    stringValSub: 'scenario/effects/lyrics_mayoiboshinouta',
    duration: 0,
    animationTriggerName: 'anim_end',
  },
];

/** Realistic Bestdori-ripped GBP episode exercising every importer branch. */
function makeGbpEpisode(): { Base: Record<string, unknown> } {
  return {
    Base: {
      m_GameObject: { m_FileID: 0, m_PathID: '0000000000000000' },
      m_Enabled: 1,
      m_Script: { m_FileID: 0, m_PathID: '6adbc306fd0be204' },
      m_Name: 'Scenarioevent307-02',
      scenarioSceneId: 'event307-02',
      storyType: 0,
      appearCharacters: [
        { characterId: 341, costumeType: '341_casual-2023' },
        { characterId: 337, costumeType: '337_casual-2023' },
        { characterId: 338, costumeType: '338_casual-2023' },
        { characterId: 36, costumeType: '036_casual-2023' },
        { characterId: 6, costumeType: '006_casual-2023' },
        { characterId: 7, costumeType: '007_casual-2023' },
        { characterId: 10, costumeType: '010_casual-2023' },
      ],
      firstLayout: [],
      firstBgm: '04_Nobiri',
      firstBackground: 'bg00053',
      firstBackgroundBundleName: 'bg/scenario5',
      snippets: [
        // effects: BlackIn, telop, BG swap, shake, flashback in/out, prefab, ...
        ...SPECIAL_EFFECTS.map((_, index) => snippet(GBP_SNIPPET_ACTIONS.specialEffect, index)),
        // stage choreography: appear Sakiko (center), then the ev346 trio
        snippet(GBP_SNIPPET_ACTIONS.layout, 0),
        snippet(GBP_SNIPPET_ACTIONS.layout, 1),
        snippet(GBP_SNIPPET_ACTIONS.layout, 2),
        snippet(GBP_SNIPPET_ACTIONS.layout, 3),
        // normal speech (lipSyncMode 1)
        snippet(GBP_SNIPPET_ACTIONS.talk, 0),
        // inner monologue wrapped in （…） but flagged lipSyncMode 1 -> normalized to 2
        snippet(GBP_SNIPPET_ACTIONS.talk, 1),
        // explicit internal monologue (lipSyncMode 2)
        snippet(GBP_SNIPPET_ACTIONS.talk, 2),
        // narration / no voice (lipSyncMode 0)
        snippet(GBP_SNIPPET_ACTIONS.talk, 3),
        // duo joint reaction (characterId 900000)
        snippet(GBP_SNIPPET_ACTIONS.talk, 4),
        // mid-line motion swap (actionType 4, async)
        snippet(GBP_SNIPPET_ACTIONS.motion, 4, 1.8, 0),
        // BGM: 00_Muon silence, then a BGM swap, then an SE
        snippet(GBP_SNIPPET_ACTIONS.sound, 0),
        snippet(GBP_SNIPPET_ACTIONS.sound, 1),
        snippet(GBP_SNIPPET_ACTIONS.sound, 2),
        // pure beat pause
        snippet(GBP_SNIPPET_ACTIONS.wait, 0, 2.5),
        // dangling references -> warnings, never fatal
        snippet(GBP_SNIPPET_ACTIONS.talk, 99),
        snippet(GBP_SNIPPET_ACTIONS.layout, 99),
        snippet(GBP_SNIPPET_ACTIONS.specialEffect, 99),
        snippet(GBP_SNIPPET_ACTIONS.sound, 99),
        snippet(GBP_SNIPPET_ACTIONS.selectable, 0),
      ],
      talkData: [
        talk(),
        talk({
          talkCharacters: [{ characterId: 337 }],
          windowDisplayName: '初华',
          body: '（……祥子，好像在勉强自己……）',
          lipSyncMode: 1,
          motions: [
            { characterId: 337, motionName: '', expressionName: 'sad', timingSyncValue: 0 },
          ],
          voices: [{ characterId: 337, voiceId: 'event307-02-002', volume: 1 }],
        }),
        talk({
          talkCharacters: [{ characterId: 36 }],
          windowDisplayName: '灯',
          body: '（祥ちゃん……）',
          lipSyncMode: 2,
          motions: [],
          voices: [{ characterId: 36, voiceId: 'event307-02-003', volume: 1 }],
        }),
        talk({
          talkCharacters: [{ characterId: 0 }],
          windowDisplayName: '？？？',
          body: '……谁？',
          lipSyncMode: 0,
          motions: [],
          voices: [],
          whenFinishCloseWindow: 1,
          requirePlaySound: 1,
          soundReferenceIdx: 2,
        }),
        talk({
          talkCharacters: [{ characterId: DUO_SPEAKER_ID }],
          windowDisplayName: '睦・立希',
          body: '……',
          lipSyncMode: 1,
          motions: [
            {
              characterId: 338,
              motionName: 'pui01',
              expressionName: 'default',
              timingSyncValue: 0,
            },
            {
              characterId: 40,
              motionName: 'angry01',
              expressionName: 'default',
              timingSyncValue: 0,
            },
          ],
          voices: [],
        }),
      ],
      selectableData: [],
      layoutData: [
        layout(),
        layout({
          characterId: 6,
          costumeType: '006_casual-2023',
          sideFrom: 3,
          sideFromOffsetX: -95,
          sideTo: 3,
          sideToOffsetX: -95,
        }),
        layout({
          characterId: 7,
          costumeType: '007_casual-2023',
          sideFrom: 4,
          sideFromOffsetX: 0,
          sideTo: 4,
          sideToOffsetX: 0,
        }),
        layout({
          characterId: 10,
          costumeType: '010_casual-2023',
          sideFrom: 7,
          sideFromOffsetX: 95,
          sideTo: 7,
          sideToOffsetX: 95,
        }),
        layout({
          type: 0,
          characterId: 341,
          costumeType: '',
          sideFrom: 3,
          sideTo: 3,
          motionName: 'nnf05',
          expressionName: 'sad',
        }),
      ],
      specialEffectData: SPECIAL_EFFECTS,
      soundData: [
        { playMode: 0, bgm: SILENCE_BGM, se: '', volume: 1, seBundleName: '', duration: 3 },
        { playMode: 0, bgm: '03_Normal', se: '', volume: 1, seBundleName: '', duration: 0 },
        {
          playMode: 0,
          bgm: '',
          se: 'SE_TURN_PAGE',
          volume: 1,
          seBundleName: 'event59',
          duration: 0,
        },
      ],
      needBundleNames: [],
      includeSoundDataBundleNames: [],
    },
  };
}

function beatsOfKind<K extends StoryBeat['kind']>(
  story: StoryScript,
  kind: K,
): Extract<StoryBeat, { kind: K }>[] {
  return story.beats.filter((beat): beat is Extract<StoryBeat, { kind: K }> => beat.kind === kind);
}

// ---------------------------------------------------------------------------
// Band registry (9 bands, incl. bandId 46 Ave Mujica)
// ---------------------------------------------------------------------------

describe('bands.ts — 9 main bands', () => {
  it('lists exactly the 9 canonical band ids, including Ave Mujica 46', () => {
    expect(ALL_BAND_IDS).toEqual([1, 2, 3, 4, 5, 18, 21, 45, 46]);
    expect(BAND_PROFILES).toHaveLength(9);
    expect(ALL_BAND_IDS).toContain(BAND_IDS.aveMujica);
    expect(BAND_IDS.aveMujica).toBe(46);
    expect(BAND_IDS.mygo).toBe(45);
    expect(BAND_IDS.raiseASuilen).toBe(18);
    expect(BAND_IDS.morfonica).toBe(21);
  });

  it('exposes a complete profile for every band id (no duplicates, valid hex colors)', () => {
    expect(listBands()).toEqual(BAND_PROFILES);
    expect(new Set(BAND_PROFILES.map((band) => band.bandId)).size).toBe(9);
    expect(new Set(BAND_PROFILES.map((band) => band.key)).size).toBe(9);
    for (const band of BAND_PROFILES) {
      expect(band.colorCode).toMatch(/^#[0-9A-F]{6}$/);
      expect(band.name.cn.length).toBeGreaterThan(0);
      expect(band.name.jp.length).toBeGreaterThan(0);
      expect(band.name.en.length).toBeGreaterThan(0);
      expect(band.slug.length).toBeGreaterThan(0);
      expect(band.theme.length).toBeGreaterThan(0);
      expect(band.memberIds).toHaveLength(5);
      expect(isBandId(band.bandId)).toBe(true);
    }
  });

  it('maps each band to its canonical 5 member ids', () => {
    const expected: Record<BandKey, number[]> = {
      poppinParty: [1, 2, 3, 4, 5],
      afterglow: [6, 7, 8, 9, 10],
      helloHappyWorld: [11, 12, 13, 14, 15],
      pastelPalettes: [16, 17, 18, 19, 20],
      roselia: [21, 22, 23, 24, 25],
      raiseASuilen: [31, 32, 33, 34, 35],
      morfonica: [26, 27, 28, 29, 30],
      mygo: [36, 37, 38, 39, 40],
      aveMujica: [337, 338, 339, 340, 341],
    };
    for (const band of BAND_PROFILES) {
      expect([...band.memberIds]).toEqual(expected[band.key]);
    }
    expect(BAND_PROFILES.find((band) => band.bandId === BAND_IDS.aveMujica)?.name.en).toBe(
      'Ave Mujica',
    );
  });

  it('looks bands up by id, key and localized name', () => {
    expect(getBandProfile(46)?.key).toBe('aveMujica');
    expect(getBandProfile(45)?.slug).toBe('mygo');
    expect(getBandProfile(999)).toBeUndefined();
    expect(isBandId(46)).toBe(true);
    expect(isBandId(11)).toBe(false);

    expect(getBandByKey('roselia').bandId).toBe(BAND_IDS.roselia);
    expect(getBandByKey('aveMujica').bandId).toBe(46);

    expect(findBandByName('MyGO!!!!!')?.bandId).toBe(45);
    expect(findBandByName('mygo')?.bandId).toBe(45);
    expect(findBandByName('Poppin’Party')?.bandId).toBe(BAND_IDS.poppinParty);
    expect(findBandByName("Poppin'Party")?.bandId).toBe(BAND_IDS.poppinParty);
    expect(findBandByName('ハロー、ハッピーワールド！')?.key).toBe('helloHappyWorld');
    expect(findBandByName('pastel palettes')?.bandId).toBe(BAND_IDS.pastelPalettes);
    expect(findBandByName('raise a suilen')?.bandId).toBe(18);
    expect(findBandByName('avemujica')?.bandId).toBe(46);
    expect(findBandByName('   ')).toBeUndefined();
    expect(findBandByName('unknown band')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Character registry (45 characters, incl. Ave Mujica 337..341)
// ---------------------------------------------------------------------------

describe('characters.ts — 45 characters', () => {
  it('contains ids 1..40 plus Ave Mujica 337..341 (45 total)', () => {
    expect(CHARACTER_PROFILES).toHaveLength(45);
    expect(ALL_CHARACTER_IDS).toHaveLength(45);
    expect(new Set(ALL_CHARACTER_IDS).size).toBe(45);

    const sorted = [...ALL_CHARACTER_IDS].sort((a, b) => a - b);
    expect(sorted).toEqual([
      ...Array.from({ length: 40 }, (_, index) => index + 1),
      337,
      338,
      339,
      340,
      341,
    ]);
  });

  it('has 5 members per band and consistent profile metadata', () => {
    for (const band of BAND_PROFILES) {
      const members = listCharactersByBand(band.bandId);
      expect(members).toHaveLength(5);
      expect(members.map((member) => member.id)).toEqual([...band.memberIds]);
      for (const member of members) {
        expect(member.bandId).toBe(band.bandId);
        expect(member.colorCode).toMatch(/^#[0-9A-F]{6}$/);
        expect(member.role.length).toBeGreaterThan(0);
        expect(member.firstPerson.length).toBeGreaterThan(0);
        expect(member.speakingStyle.length).toBeGreaterThan(0);
        expect(member.voiceSample.length).toBeGreaterThan(0);
        expect(getCharacterProfile(member.id)).toEqual(member);
      }
    }
    expect(listCharactersByBand(999)).toEqual([]);
  });

  it('registers all 5 Ave Mujica characters on bandId 46', () => {
    const aveMujica = listCharactersByBand(BAND_IDS.aveMujica);
    expect(aveMujica.map((member) => member.id)).toEqual([337, 338, 339, 340, 341]);
    expect(aveMujica.every((member) => member.bandId === 46)).toBe(true);
    for (const id of [337, 338, 339, 340, 341]) {
      expect(getCharacterProfile(id)?.bandId).toBe(46);
    }
  });

  it('writes Sakiko Togawa (341) with kanji 私 as her GBP subtitle pronoun', () => {
    const sakiko = getCharacterProfile(341);
    expect(sakiko).toBeDefined();
    expect(sakiko?.name.cn).toBe('丰川 祥子');
    expect(sakiko?.name.jp).toBe('豊川 祥子');
    expect(sakiko?.name.en).toContain('Sakiko Togawa');
    expect(sakiko?.firstPerson).toBe('私');
    expect(sakiko?.firstPersonAlt).toBe('わたくし');
    expect(sakiko?.speakingStyle).toContain('私');
  });

  it('finds characters by CN / JP / EN name (case- and punctuation-insensitive)', () => {
    expect(findCharacterByName('户山 香澄')?.id).toBe(1);
    expect(findCharacterByName('戸山 香澄')?.id).toBe(1);
    expect(findCharacterByName('kasumi toyama')?.id).toBe(1);
    expect(findCharacterByName('丰川 祥子')?.id).toBe(341);
    expect(findCharacterByName('豊川祥子')?.id).toBe(341);
    expect(findCharacterByName('Sakiko Togawa (Oblivionis)')?.id).toBe(341);
    expect(findCharacterByName('高松 灯')?.id).toBe(36);
    expect(findCharacterByName('高松 燈')?.id).toBe(36);
    expect(findCharacterByName('Tomori Takamatsu')?.id).toBe(36);
    expect(findCharacterByName('三角 初华')?.id).toBe(337);
    expect(findCharacterByName('若叶 睦')?.id).toBe(338);
    expect(findCharacterByName('八幡 海铃')?.id).toBe(339);
    expect(findCharacterByName('祐天寺 若麦')?.id).toBe(340);
    expect(findCharacterByName('')).toBeUndefined();
    expect(findCharacterByName('nobody')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// GBP importer — constants & helpers
// ---------------------------------------------------------------------------

describe('gbpImporter — constants & small helpers', () => {
  it('pins the 19 verified Base keys', () => {
    expect(GBP_BASE_KEYS).toEqual(ALL_19_BASE_KEYS);
    expect(GBP_BASE_KEY_COUNT).toBe(19);
    expect(new Set(GBP_BASE_KEYS).size).toBe(19);
  });

  it('recognizes all 16 effect types and rejects out-of-range values', () => {
    for (const effectType of GBP_EFFECT_TYPES) {
      expect(isGbpEffectType(effectType)).toBe(true);
    }
    expect(isGbpEffectType(0)).toBe(false);
    expect(isGbpEffectType(17)).toBe(false);
  });

  it('detects （…） / (...) inner monologue bodies', () => {
    expect(isMonologueBody('（……祥ちゃん）')).toBe(true);
    expect(isMonologueBody('  (hello)  ')).toBe(true);
    expect(isMonologueBody('……祥ちゃん')).toBe(false);
    expect(isMonologueBody('（開き括弧だけ')).toBe(false);
    expect(isMonologueBody('')).toBe(false);
  });

  it('resolves the ev346 trio slot offsets (±95px) and stage anchors', () => {
    expect(EV346_SLOT_OFFSETS[3]).toBe(-95);
    expect(EV346_SLOT_OFFSETS[4]).toBe(0);
    expect(EV346_SLOT_OFFSETS[7]).toBe(95);

    expect(resolveStageSlotFrame(3)).toMatchObject({ offsetX: -95 });
    expect(resolveStageSlotFrame(7)).toMatchObject({ offsetX: 95 });
    expect(resolveStageSlotFrame(4)).toMatchObject({ offsetX: 0 });
    expect(resolveStageSlotFrame(3).xPx).toBe(GBP_STAGE_SLOT_X_PX[3] - 95);
    expect(resolveStageSlotFrame(7).xPx).toBe(GBP_STAGE_SLOT_X_PX[7] + 95);
    expect(resolveStageSlotFrame(4, 0).xPx).toBe(GBP_STAGE_SLOT_X_PX[4]);

    expect(isEv346TrioSlot(3, -95)).toBe(true);
    expect(isEv346TrioSlot(4, 0)).toBe(false);
    expect(isEv346TrioSlot(7, 95)).toBe(true);
    expect(isEv346TrioSlot(3, 0)).toBe(false);
  });

  it('validates the raw Base object with Zod and unwraps { Base: {...} }', () => {
    const episode = makeGbpEpisode();
    expect(GbpScenarioSourceSchema.safeParse(episode).success).toBe(true);
    expect(GbpBaseObjectSchema.safeParse(episode.Base).success).toBe(true);
    expect(GbpScenarioSourceSchema.safeParse(episode.Base).success).toBe(true);

    const unwrapped = unwrapGbpScenarioBase(episode);
    expect(Object.keys(unwrapped)).toHaveLength(19);
    expect(unwrapped.scenarioSceneId).toBe('event307-02');

    // JSON string input is accepted too.
    expect(unwrapGbpScenarioBase(JSON.stringify(episode)).m_Name).toBe('Scenarioevent307-02');

    // Bestdori SPA fallback HTML is rejected with a descriptive error.
    expect(() => unwrapGbpScenarioBase('<!DOCTYPE html><html></html>')).toThrow(/HTML/);
    expect(() => unwrapGbpScenarioBase('not json')).toThrow(/not valid JSON/);
    expect(() => unwrapGbpScenarioBase(null)).toThrow(/JSON object/);
    expect(() => unwrapGbpScenarioBase({ Base: [] })).toThrow(/must be an object/);
    expect(() => unwrapGbpScenarioBase({ Base: { talkData: 'nope' } })).toThrow(/Invalid GBP/);
  });
});

// ---------------------------------------------------------------------------
// GBP importer — end-to-end import of the 19-key episode
// ---------------------------------------------------------------------------

describe('importGbpScenario — 19-key { Base: {...} } episode', () => {
  const episode = makeGbpEpisode();
  const { story, warnings } = importGbpScenario(episode);
  const sayBeats = beatsOfKind(story, 'say');
  const layoutBeats = beatsOfKind(story, 'layout');
  const effectBeats = beatsOfKind(story, 'effect');
  const soundBeats = beatsOfKind(story, 'sound');
  const waitBeats = beatsOfKind(story, 'wait');

  it('produces a StoryScript that passes Zod validation', () => {
    expect(story.format).toBe(STORY_SCRIPT_FORMAT);
    expect(StoryScriptSchema.safeParse(story).success).toBe(true);
    expect(() => StoryScriptSchema.parse(story)).not.toThrow();
    expect(story.id).toBe('event307-02');
    expect(story.title).toBe('Scenarioevent307-02');
    expect(story.language).toBe('cn');
    expect(story.meta.source).toBe('gbp_import');
    expect(story.meta.scenarioSceneId).toBe('event307-02');
    expect(story.meta.storyType).toBe(0);
    expect(story.meta.bandIds).toEqual([2, 45, 46]);
    expect(story.initial).toEqual({
      bgId: 'bg00053',
      bgBundle: 'bg/scenario5',
      bgm: '04_Nobiri',
      bgmVolume: 1,
    });
    expect(story.beats.length).toBeGreaterThanOrEqual(30);
    expect(new Set(story.beats.map((beat) => beat.id)).size).toBe(story.beats.length);
  });

  it('maps appearCharacters with localized names, band ids and accent colors', () => {
    expect(story.appearCharacters.map((entry) => entry.characterId)).toEqual([
      341, 337, 338, 36, 6, 7, 10,
    ]);
    const sakiko = story.appearCharacters[0];
    expect(sakiko).toMatchObject({
      characterId: 341,
      costumeType: '341_casual-2023',
      displayName: '丰川 祥子',
      bandId: 46,
      accentColor: '#7799CC',
    });
  });

  it('imports all 16 specialEffectData types as effect beats', () => {
    expect(effectBeats).toHaveLength(16);
    expect(effectBeats.map((beat) => beat.effectType)).toEqual([...GBP_EFFECT_TYPES]);

    const bgSwap = effectBeats.find((beat) => beat.effectType === 7);
    expect(bgSwap).toMatchObject({
      stringVal: 'bg/scenario1',
      stringValSub: 'bg00014',
      durationSec: 0,
    });

    const telop = effectBeats.find((beat) => beat.effectType === 8);
    expect(telop?.stringVal).toBe('羽沢珈琲店');

    const prefabStart = effectBeats.find((beat) => beat.effectType === 15);
    expect(prefabStart).toMatchObject({
      stringVal: 'lyrics_mayoiboshinouta',
      stringValSub: 'scenario/effects/lyrics_mayoiboshinouta',
      animationTriggerName: 'anim_start',
      durationSec: 0,
    });

    const prefabStop = effectBeats.find((beat) => beat.effectType === 16);
    expect(prefabStop?.animationTriggerName).toBe('anim_end');

    const reserved = effectBeats.find((beat) => beat.effectType === 11);
    expect(reserved).toMatchObject({
      stringVal: 'reserved',
      stringValSub: 'reserved_sub',
      animationTriggerName: 'anim_reserved',
    });

    const blackIn = effectBeats.find((beat) => beat.effectType === 1);
    expect(blackIn?.durationSec).toBe(1.5);
  });

  it('imports lipSyncMode 0 / 1 / 2 and normalizes （…） monologues', () => {
    const [speech, monologueNormalized, monologueExplicit, narration, duo] = sayBeats;
    expect(speech).toMatchObject({
      speakerId: 341,
      displayName: '祥子',
      body: '……灯同学。',
      lipSyncMode: 1,
      offscreen: false,
      closeWindow: false,
    });
    expect(speech?.voice).toEqual({
      characterId: 341,
      voiceId: 'event307-02-001',
      volume: 1,
    });
    expect(speech?.motions).toEqual([
      { characterId: 341, motionName: 'nnf05', expressionName: 'default', timingSyncValue: 0 },
    ]);

    // （…） with lipSyncMode 1 is normalized to 2 with a warning.
    expect(monologueNormalized?.lipSyncMode).toBe(2);
    expect(monologueNormalized?.body).toBe('（……祥子，好像在勉强自己……）');
    expect(monologueNormalized?.motions).toEqual([
      { characterId: 337, motionName: '', expressionName: 'sad', timingSyncValue: 0 },
    ]);

    expect(monologueExplicit).toMatchObject({
      speakerId: 36,
      displayName: '灯',
      lipSyncMode: 2,
      body: '（祥ちゃん……）',
    });

    // Narration / unvoiced line: lipSyncMode 0, NPC id 0, inline SE, closeWindow.
    expect(narration).toMatchObject({
      speakerId: 0,
      displayName: UNKNOWN_SPEAKER_NAME,
      lipSyncMode: 0,
      closeWindow: true,
      hideWindowOnStart: false,
      offscreen: false,
    });
    expect(narration?.voice).toBeUndefined();
    expect(narration?.inlineSound).toEqual({
      seBundleName: 'event59',
      se: 'SE_TURN_PAGE',
      volume: 1,
    });

    // Duo joint reaction (characterId 900000) with simultaneous motions.
    expect(duo?.speakerId).toBe(DUO_SPEAKER_ID);
    expect(duo?.speakerId).toBe(900000);
    expect(duo?.displayName).toBe('睦・立希');
    expect(duo?.body).toBe('……');
    expect(duo?.offscreen).toBe(false);
    expect(duo?.motions.map((motion) => motion.characterId)).toEqual([338, 40]);
    expect(duo?.voice).toBeUndefined();

    expect(
      warnings.some((warning) => warning.includes('inner monologue') && warning.includes('to 2')),
    ).toBe(true);
  });

  it('imports the ev346 trio layout with ±95px offsets', () => {
    const trio = layoutBeats.slice(1, 4);
    expect(trio.map((beat) => beat.characterId)).toEqual([6, 7, 10]);
    expect(trio[0]).toMatchObject({
      layoutType: 2,
      sideFrom: 3,
      sideTo: 3,
      sideFromOffsetX: -95,
      sideToOffsetX: -95,
      blocking: true,
    });
    expect(trio[1]).toMatchObject({
      characterId: 7,
      sideFrom: 4,
      sideTo: 4,
      sideFromOffsetX: 0,
      sideToOffsetX: 0,
    });
    expect(trio[2]).toMatchObject({
      characterId: 10,
      sideFrom: 7,
      sideTo: 7,
      sideFromOffsetX: 95,
      sideToOffsetX: 95,
    });
    for (const beat of [trio[0] as LayoutBeat, trio[2] as LayoutBeat]) {
      expect(isEv346TrioSlot(beat.sideFrom, beat.sideFromOffsetX)).toBe(true);
    }
    expect(isEv346TrioSlot(4, 0)).toBe(false);
  });

  it('imports the mid-line motion swap (actionType 4) with its delay', () => {
    const motionSwap = layoutBeats[layoutBeats.length - 1] as LayoutBeat;
    expect(motionSwap).toMatchObject({
      layoutType: 0,
      characterId: 341,
      motionName: 'nnf05',
      expressionName: 'sad',
      delaySec: 1.8,
      blocking: false,
    });
    expect(motionSwap.costumeType).toBeUndefined();
    expect(waitBeats.some((beat) => beat.durationSec === 2.5)).toBe(true);
  });

  it('maps 00_Muon to silence (null), BGM swaps to ids and SE cues to se beats', () => {
    expect(soundBeats).toHaveLength(3);

    const silence = soundBeats[0] as SoundBeat;
    expect(silence).toMatchObject({
      channel: 'bgm',
      bgm: null,
      volume: 1,
      durationSec: 3,
      blocking: true,
    });

    const bgmSwap = soundBeats[1] as SoundBeat;
    expect(bgmSwap).toMatchObject({ channel: 'bgm', bgm: '03_Normal', durationSec: 0 });

    const se = soundBeats[2] as SoundBeat;
    expect(se).toMatchObject({
      channel: 'se',
      bgm: null,
      se: 'SE_TURN_PAGE',
      seBundleName: 'event59',
      volume: 1,
    });
  });

  it('skips dangling snippet references with warnings instead of aborting', () => {
    expect(warnings.some((warning) => warning.includes('dangling talkData[99]'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('dangling layoutData[99]'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('dangling specialEffectData[99]'))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes('dangling soundData[99]'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('dangling selectableData[0]'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('selectableData[0]'))).toBe(true);

    // No "unknown actionType" / "unknown key" noise for a clean 19-key episode.
    expect(warnings.some((warning) => warning.includes('unknown actionType'))).toBe(false);
    expect(warnings.some((warning) => warning.includes('unexpected GBP Base keys'))).toBe(false);
    expect(warnings.some((warning) => warning.includes('missing'))).toBe(false);
  });

  it('is deterministic across repeated imports', () => {
    const again = importGbpScenario(makeGbpEpisode());
    expect(again.story).toEqual(story);
    expect(again.warnings).toEqual(warnings);
  });
});

// ---------------------------------------------------------------------------
// GBP importer — quirks, fallbacks & errors
// ---------------------------------------------------------------------------

describe('importGbpScenario — quirks and fallbacks', () => {
  it('applies fallback bg/bgm, default costumes and unknown-speaker placeholders', () => {
    const result = importGbpScenario({
      Base: {
        scenarioSceneId: 'quirks-01',
        appearCharacters: [{ characterId: 1, costumeType: '' }],
        firstBgm: '',
        firstBackground: '',
        firstBackgroundBundleName: '',
        layoutData: [
          layout({
            type: 2,
            characterId: 2,
            costumeType: '',
            sideFrom: 3,
            sideTo: 3,
          }),
        ],
        talkData: [
          talk({
            talkCharacters: [{ characterId: 999_999 }],
            windowDisplayName: '',
            body: 'だれ？',
            lipSyncMode: 7,
            motions: [{ characterId: 0, motionName: 'x', expressionName: '', timingSyncValue: -3 }],
            voices: [{ characterId: 999_999, voiceId: '', volume: 1 }],
            requirePlaySound: 1,
            soundReferenceIdx: 5,
          }),
        ],
        snippets: [
          snippet(GBP_SNIPPET_ACTIONS.layout, 0),
          snippet(GBP_SNIPPET_ACTIONS.talk, 0),
          snippet(GBP_SNIPPET_ACTIONS.wait, 0, 0.25),
        ],
        extraUnknownKey: true,
      },
    });

    expect(result.story.initial).toEqual({
      bgId: FALLBACK_BG_ID,
      bgBundle: FALLBACK_BG_BUNDLE,
      bgm: null,
      bgmVolume: 1,
    });
    expect(result.story.appearCharacters.map((entry) => entry.characterId)).toEqual([1, 2]);
    expect(result.story.appearCharacters[0]?.costumeType).toBe(DEFAULT_COSTUME_TYPE);
    expect(result.story.appearCharacters[0]?.displayName).toBe('户山 香澄');
    expect(result.story.appearCharacters[1]?.costumeType).toBe(DEFAULT_COSTUME_TYPE);

    const say = beatsOfKind(result.story, 'say')[0] as SayBeat;
    expect(say.displayName).toBe(UNKNOWN_SPEAKER_NAME);
    expect(say.speakerId).toBe(999_999);
    expect(say.lipSyncMode).toBe(1);
    expect(say.motions).toEqual([]);
    expect(say.voice).toBeUndefined();
    expect(say.inlineSound).toBeUndefined();
    expect(say.offscreen).toBe(true);
    expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);

    expect(result.warnings.some((warning) => warning.includes('firstBackground is empty'))).toBe(
      true,
    );
    expect(
      result.warnings.some((warning) => warning.includes('firstBackgroundBundleName is empty')),
    ).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('empty costumeType'))).toBe(true);
    expect(
      result.warnings.some((warning) => warning.includes('missing from appearCharacters')),
    ).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('not in the bandori registry'))).toBe(
      true,
    );
    expect(result.warnings.some((warning) => warning.includes('unknown lipSyncMode 7'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('empty windowDisplayName'))).toBe(
      true,
    );
    expect(result.warnings.some((warning) => warning.includes('invalid characterId 0'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('empty voiceId'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('requirePlaySound'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('extraUnknownKey'))).toBe(true);
  });

  it('inserts a placeholder wait beat when a scenario produces no beats', () => {
    const result = importGbpScenario({ Base: { scenarioSceneId: 'empty-01' } });
    expect(result.story.beats).toEqual([{ kind: 'wait', id: 'b000', durationSec: 0.5 }]);
    expect(result.warnings.some((warning) => warning.includes('missing'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('0.5s wait placeholder'))).toBe(true);
    expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);
  });

  it('rejects structurally invalid input (out-of-range effectType is skipped with warning)', () => {
    expect(() => importGbpScenario('<html></html>')).toThrow();
    expect(() => importGbpScenario({ Base: { snippets: 'nope' } })).toThrow();
    expect(() => importGbpScenario({ Base: { specialEffectData: 'not-an-array' } })).toThrow(
      /Invalid GBP scenario Base object/,
    );
    // P2-2: out-of-range effectType (0/17/-1/non-numeric) skips only that effect with a
    // warning and never throws away the whole episode import.
    for (const bad of [
      { effectType: 17, duration: 0 },
      {
        effectType: 0,
        stringVal: '',
        stringValSub: '',
        duration: 0,
        animationTriggerName: '',
      },
    ]) {
      const result = importGbpScenario({
        Base: {
          snippets: [snippet(GBP_SNIPPET_ACTIONS.specialEffect, 0)],
          specialEffectData: [bad],
        },
      });
      expect(result.story.beats.some((b) => b.kind === 'effect')).toBe(false);
      expect(result.warnings.some((w) => w.includes('specialEffectData[0]'))).toBe(true);
      expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);
    }
  });

  it('honours import options (id / title / language / era / default costume)', () => {
    const result = importGbpScenario(makeGbpEpisode(), {
      id: 'custom-id',
      title: 'Custom title',
      language: 'jp',
      era: '2026',
      defaultCostumeType: 'fallback_costume',
    });
    expect(result.story.id).toBe('custom-id');
    expect(result.story.title).toBe('Custom title');
    expect(result.story.language).toBe('jp');
    expect(result.story.meta.era).toBe('2026');
    expect(result.story.appearCharacters[0]?.displayName).toBe('豊川 祥子');
    expect(result.story.appearCharacters[0]?.costumeType).toBe('341_casual-2023');
  });

  it('accepts a flat Base object (no Unity wrapper) and the `en` language', () => {
    const episode = makeGbpEpisode();
    const flat = importGbpScenario(episode.Base, { language: 'en' });
    expect(flat.story.appearCharacters[0]?.displayName).toBe('Sakiko Togawa (Oblivionis)');
    expect(flat.story.meta.bandIds).toEqual([2, 45, 46]);
    expect(StoryScriptSchema.safeParse(flat.story).success).toBe(true);
  });

  it('flags a populated firstLayout and imports it before the snippets', () => {
    const result = importGbpScenario({
      Base: {
        scenarioSceneId: 'first-layout-01',
        firstLayout: [layout({ characterId: 1, costumeType: '001_casual' })],
        snippets: [snippet(GBP_SNIPPET_ACTIONS.wait, 0, 1)],
      },
    });
    expect(result.warnings.some((warning) => warning.includes('firstLayout is populated'))).toBe(
      true,
    );
    expect(result.story.beats[0]?.kind).toBe('layout');
    expect(result.story.beats[1]?.kind).toBe('wait');
  });
});
