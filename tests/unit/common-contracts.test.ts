/**
 * Phase 0 contract smoke tests for `src/common/` — the locked shared contracts
 * every builder (assets, rag-ai, renderer, host, rust bridge) imports.
 *
 * The suite pins the *shape* of the barrel exports plus the handful of numeric
 * facts (Unity float32 timing, 16-byte LE bridge header, config defaults) that
 * other packages are allowed to hard-code against.
 */
import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  API_ROUTES,
  AVE_MUJICA_CHARACTER_IDS,
  AVE_MUJICA_OVERLAY,
  BAND_IDS,
  BRIDGE_APPEND_OFFSET,
  BRIDGE_HEADER_BYTES,
  BRIDGE_PIPE_FLAG_DEDUP,
  BRIDGE_RS_STREAM_PATH,
  BackgroundCatalogEntrySchema,
  BandCatalogEntrySchema,
  BandoriConfigSchema,
  BgmCatalogEntrySchema,
  BridgeAsyncErrorMessageSchema,
  BridgeFrameKind,
  BridgeOpenPipeResultSchema,
  CAMERA_DISTANCE_ZOOM,
  CAMERA_DURATIONS,
  CAMERA_EASES,
  CatalogSummarySchema,
  CharacterCatalogEntrySchema,
  DEFAULT_CONFIG,
  DUO_SPEAKER_ID,
  EmotionIconSchema,
  GBP_EFFECT_DEFAULT_DURATION,
  GBP_EFFECT_TYPE_INFO,
  GBP_EFFECT_TYPES,
  JOB_STATUSES,
  JobStatusSchema,
  ModelManifestEntrySchema,
  NPC_OR_CHORUS_ID,
  SAFE_ID_PATTERN,
  SILENCE_BGM,
  SSE_EVENT_NAMES,
  STORY_FPS,
  STORY_SCRIPT_FORMAT,
  SeCatalogEntrySchema,
  SseEventSchema,
  StoryScriptSchema,
  chunkFlags,
  clampPboRingSize,
  decodeBridgeHeader,
  easeFor,
  encodeBridgeHeader,
  encodeBridgePacket,
  framesForSeconds,
  gbpBgmToIr,
  irBgmToGbp,
  isDuoSpeaker,
  isHardCut,
  isNpcOrChorusSpeaker,
  isPathInside,
  isSafeId,
  isSafeRelativePath,
  isSilenceBgm,
  makeChunkHeader,
  makePipeFrameHeader,
  makeRepeatFrameHeader,
  makeWriteFileHeader,
  msToFrameCount,
  normalizeDuration,
  posixBasename,
  posixDirname,
  posixJoin,
  storyFrameForVideoFrame,
  storyMillis,
  storyStepsForSeconds,
  storyStepsForVideoFrame,
  toPosixPath,
  totalVideoFrames,
} from '../../src/common/index.js';
import type {
  BandoriConfig,
  BridgeFrameHeader,
  ExportRequest,
  SseEvent,
  StoryScript,
  StoryScriptInput,
} from '../../src/common/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const sayBeat = {
  kind: 'say' as const,
  id: 'b1',
  speakerId: 35,
  displayName: '高松燈',
  body: 'はじめまして。',
};

const minimalStoryInput = {
  format: STORY_SCRIPT_FORMAT,
  id: 'contract-smoke',
  title: 'Contract smoke test',
  meta: {},
  appearCharacters: [{ characterId: 35, costumeType: '035_casual-2023' }],
  initial: { bgId: 'bg01000', bgBundle: 'bg/scenario100' },
  beats: [sayBeat, { kind: 'wait' as const, id: 'b2', durationSec: 1 }],
};

/** Parse once and reuse; `StoryScriptSchema` is pure so sharing is safe. */
function makeStory(overrides: Record<string, unknown> = {}): StoryScript {
  return StoryScriptSchema.parse({ ...minimalStoryInput, ...overrides });
}

// ---------------------------------------------------------------------------
// timing.ts
// ---------------------------------------------------------------------------

describe('common/timing', () => {
  it('locks the 60 Hz story clock', () => {
    expect(STORY_FPS).toBe(60);
  });

  it('reproduces Unity float32 WaitForSeconds accumulation', () => {
    expect(framesForSeconds(0.2)).toBe(12);
    expect(framesForSeconds(0.5)).toBe(30);
    expect(framesForSeconds(0.75)).toBe(46);
    expect(framesForSeconds(2)).toBe(121);
    expect(framesForSeconds(30)).toBe(1801);
  });

  it('returns 0 for non-positive and non-finite durations', () => {
    expect(framesForSeconds(0)).toBe(0);
    expect(framesForSeconds(-1)).toBe(0);
    expect(framesForSeconds(Number.NaN)).toBe(0);
    expect(framesForSeconds(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('keeps `storyStepsForSeconds` and `msToFrameCount` in sync', () => {
    expect(storyStepsForSeconds(0.75)).toBe(framesForSeconds(0.75));
    expect(msToFrameCount(500)).toBe(30);
    expect(msToFrameCount(0)).toBe(0);
    expect(msToFrameCount(Number.NaN)).toBe(0);
  });

  it('decouples encode FPS from the story clock without speeding up the timeline', () => {
    // 60 / 25 = 2.4 story steps per video frame → 2,2,3,2,3...
    const at25 = [0, 1, 2, 3, 4].map((frame) => storyStepsForVideoFrame(frame, 25));
    expect(at25).toEqual([2, 2, 3, 2, 3]);
    expect(at25.reduce((sum, steps) => sum + steps, 0)).toBe(12);

    expect(storyFrameForVideoFrame(25, 25)).toBe(60);
    expect(storyFrameForVideoFrame(0, 30)).toBe(0);
    expect(storyStepsForVideoFrame(0, 30)).toBe(2);
  });

  it('converts story steps to rounded virtual-clock milliseconds', () => {
    expect(storyMillis(30)).toBe(500);
    expect(storyMillis(60)).toBe(1000);
    expect(storyMillis(0)).toBe(0);
  });

  it('rounds totalVideoFrames and never returns 0', () => {
    expect(totalVideoFrames(1, 30)).toBe(30);
    expect(totalVideoFrames(2, 24)).toBe(48);
    expect(totalVideoFrames(0, 30)).toBe(1);
    expect(totalVideoFrames(-5, 30)).toBe(1);
    expect(totalVideoFrames(Number.NaN, 30)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// pathUtils.ts
// ---------------------------------------------------------------------------

describe('common/pathUtils', () => {
  it('normalizes Windows separators to POSIX', () => {
    expect(toPosixPath('cache\\catalog\\bands.json')).toBe('cache/catalog/bands.json');
    expect(toPosixPath('C:\\Users\\x\\y')).toBe('C:/Users/x/y');
    expect(toPosixPath('already/posix')).toBe('already/posix');
  });

  it('implements POSIX basename/dirname/join for Windows-style input', () => {
    expect(posixBasename('cache\\catalog\\bands.json')).toBe('bands.json');
    expect(posixBasename('bands.json')).toBe('bands.json');
    expect(posixBasename('cache/catalog/')).toBe('catalog');

    expect(posixDirname('cache\\catalog\\bands.json')).toBe('cache/catalog');
    expect(posixDirname('bands.json')).toBe('.');
    expect(posixDirname('/bands.json')).toBe('/');

    expect(posixJoin('cache', 'catalog', 'bands.json')).toBe('cache/catalog/bands.json');
    expect(posixJoin('cache\\catalog', './models/../models', 'a.json')).toBe(
      'cache/catalog/models/a.json',
    );
    expect(posixJoin('/root', 'a')).toBe('/root/a');
    expect(posixJoin('')).toBe('.');
    expect(posixJoin('..', 'a')).toBe('../a');
  });

  it('guards safe identifiers', () => {
    expect(isSafeId('035_casual-2023')).toBe(true);
    expect(isSafeId('bg01000')).toBe(true);
    expect(isSafeId('a')).toBe(true);

    expect(isSafeId('..')).toBe(false);
    expect(isSafeId('../escape')).toBe(false);
    expect(isSafeId('/abs/path')).toBe(false);
    expect(isSafeId('C:/windows')).toBe(false);
    expect(isSafeId('')).toBe(false);
    expect(isSafeId('a'.repeat(129))).toBe(false);
    expect(SAFE_ID_PATTERN.test('a'.repeat(128))).toBe(true);
  });

  it('rejects traversal and absolute/unsafe relative paths', () => {
    expect(isSafeRelativePath('cache/catalog/bands.json')).toBe(true);
    expect(isSafeRelativePath('cache\\catalog\\bands.json')).toBe(true);

    expect(isSafeRelativePath('../etc/passwd')).toBe(false);
    expect(isSafeRelativePath('cache/../../etc/passwd')).toBe(false);
    expect(isSafeRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRelativePath('C:/Windows/system32')).toBe(false);
    expect(isSafeRelativePath('cache//bands.json')).toBe(false);
    expect(isSafeRelativePath('./bands.json')).toBe(false);
    expect(isSafeRelativePath('')).toBe(false);
    expect(isSafeRelativePath('cache/b\0ands.json')).toBe(false);
  });

  it('keeps candidates inside their root after normalization', () => {
    const root = 'cache/catalog';
    expect(isPathInside(root, 'cache/catalog/bands.json')).toBe(true);
    expect(isPathInside(root, 'cache\\catalog\\models\\035.json')).toBe(true);
    expect(isPathInside(root, 'cache/catalog')).toBe(true);
    expect(isPathInside(root, 'cache/catalog-evil/bands.json')).toBe(false);
    expect(isPathInside(root, 'cache/catalog/../secret.json')).toBe(false);
    expect(isPathInside('', 'cache/catalog')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// storySchema.ts
// ---------------------------------------------------------------------------

describe('common/storySchema', () => {
  it('locks the format literal and sentinels', () => {
    expect(STORY_SCRIPT_FORMAT).toBe('bandori.story-script/1');
    expect(SILENCE_BGM).toBe('00_Muon');
    expect(DUO_SPEAKER_ID).toBe(900000);
    expect(NPC_OR_CHORUS_ID).toBe(0);
  });

  it('parses a valid story with a dialogue beat and applies beat defaults', () => {
    const story = makeStory();
    expect(story.format).toBe(STORY_SCRIPT_FORMAT);
    expect(story.language).toBe('cn');
    expect(story.meta.era).toBe('modern_s3');
    expect(story.meta.source).toBe('ai');
    expect(story.initial.bgm).toBeNull();

    const say = story.beats[0];
    if (say?.kind !== 'say') throw new Error('expected a say beat');
    expect(say.lipSyncMode).toBe(1);
    expect(say.closeWindow).toBe(false);
    expect(say.offscreen).toBe(false);
    expect(say.motions).toEqual([]);
  });

  it('accepts all three lip-sync modes and rejects anything else', () => {
    const withMode = (lipSyncMode: unknown) =>
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ ...sayBeat, lipSyncMode }],
      });

    for (const mode of [0, 1, 2]) {
      expect(withMode(mode).success).toBe(true);
    }
    expect(withMode(3).success).toBe(false);
    expect(withMode(-1).success).toBe(false);
    expect(withMode('1').success).toBe(false);
  });

  it('maps the GBP silence sentinel 00_Muon to/from IR null', () => {
    expect(isSilenceBgm('00_Muon')).toBe(true);
    expect(isSilenceBgm('00_muon')).toBe(true);
    expect(isSilenceBgm(null)).toBe(true);
    expect(isSilenceBgm('00_Moon')).toBe(false);

    expect(gbpBgmToIr('00_Muon')).toBeNull();
    expect(gbpBgmToIr('bgm_menu')).toBe('bgm_menu');
    expect(irBgmToGbp(null)).toBe(SILENCE_BGM);
    expect(irBgmToGbp('bgm_menu')).toBe('bgm_menu');

    const sound = makeStory({
      beats: [{ kind: 'sound', id: 's1', channel: 'bgm', bgm: null }],
    });
    const beat = sound.beats[0];
    if (beat?.kind !== 'sound') throw new Error('expected a sound beat');
    expect(beat.bgm).toBeNull();
    expect(beat.volume).toBe(1);
  });

  it('supports the 900000 duo joint-reaction speaker and the 0 NPC/chorus speaker', () => {
    expect(isDuoSpeaker(DUO_SPEAKER_ID)).toBe(true);
    expect(isDuoSpeaker(35)).toBe(false);
    expect(isNpcOrChorusSpeaker(NPC_OR_CHORUS_ID)).toBe(true);
    expect(isNpcOrChorusSpeaker(35)).toBe(false);

    const duo = makeStory({
      beats: [
        {
          kind: 'say',
          id: 'duo1',
          speakerId: DUO_SPEAKER_ID,
          displayName: '燈・愛音',
          body: '一緒に歌おう！',
          motions: [
            { characterId: 35, motionName: 'smile', expressionName: 'smile' },
            { characterId: 36, motionName: 'smile', expressionName: 'smile' },
          ],
        },
      ],
    });
    expect(duo.beats).toHaveLength(1);

    const npc = makeStory({
      beats: [
        {
          kind: 'say',
          id: 'npc1',
          speakerId: NPC_OR_CHORUS_ID,
          displayName: '担任',
          body: '起立。',
        },
      ],
    });
    const npcBeat = npc.beats[0];
    if (npcBeat?.kind !== 'say') throw new Error('expected a say beat');
    expect(npcBeat.speakerId).toBe(0);
    expect(npcBeat.lipSyncMode).toBe(1);
  });

  it('covers every one of the 16 official GBP specialEffectData types', () => {
    expect(GBP_EFFECT_TYPES).toHaveLength(16);
    expect([...GBP_EFFECT_TYPES]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

    for (const effectType of GBP_EFFECT_TYPES) {
      expect(GBP_EFFECT_TYPE_INFO[effectType].effectType).toBe(effectType);
      expect(GBP_EFFECT_DEFAULT_DURATION[effectType]).toBe(
        GBP_EFFECT_TYPE_INFO[effectType].defaultDurationSec,
      );

      const parsed = StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'effect', id: `fx${effectType}`, effectType }],
      });
      expect(parsed.success).toBe(true);
    }

    // Out-of-corpus effect types stay invalid.
    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'effect', id: 'fx0', effectType: 0 }],
      }).success,
    ).toBe(false);
    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'effect', id: 'fx17', effectType: 17 }],
      }).success,
    ).toBe(false);
  });

  it('keeps the calibrated smooth-camera durations and their explicit-0 semantics', () => {
    expect(CAMERA_DURATIONS.FOCUS_MOVE).toBe(0.5);
    expect(CAMERA_DURATIONS.FOCUS_PUSH).toBe(0.35);
    expect(CAMERA_DURATIONS.FOCUS_RETURN).toBe(0.55);
    expect(CAMERA_DURATIONS.FOCUS_PAN).toBe(0.5);
    expect(CAMERA_DURATIONS.FOCUS_CLOSE_PAN).toBe(0.4);
    expect(CAMERA_DURATIONS.TRACK_DEFAULT).toBe(0.5);
    expect(CAMERA_DURATIONS.DOLLY_DEFAULT).toBe(0.5);
    expect(CAMERA_DURATIONS.SHAKE_DEFAULT).toBe(0.5);

    // `undefined` → auto-duration fallback; explicit 0 → hard cut, never substituted.
    expect(normalizeDuration(undefined, 0.5)).toBe(0.5);
    expect(normalizeDuration(0, 0.5)).toBe(0);
    expect(isHardCut(0)).toBe(true);
    expect(isHardCut(undefined)).toBe(false);
    expect(isHardCut(0.5)).toBe(false);

    expect(normalizeDuration(-1, 0.5)).toBe(0);
    expect(normalizeDuration(Number.NaN, 0.5)).toBe(0.5);
    expect(normalizeDuration(Number.POSITIVE_INFINITY, 0.5)).toBe(0.5);
    expect(normalizeDuration(0.12345)).toBe(0.123);
  });

  it('selects the default camera easing per command and duration', () => {
    expect(CAMERA_EASES).toContain('OutQuad');
    expect(easeFor('Focus', 0.5)).toBe('OutQuad');
    expect(easeFor('Zoom', 0.5)).toBe('OutQuad');
    expect(easeFor('Zoom', 0.8)).toBe('OutSine');
    expect(easeFor('PanV2', 1.5)).toBe('OutSine');
    expect(easeFor('Focus', 1.5)).toBe('OutQuad');
    expect(easeFor('Track', 4)).toBe('Linear');
    expect(easeFor('Focus', 4.5, 'InOutSine')).toBe('InOutSine');
  });

  it('parses every smooth camera command beat', () => {
    const cameraBeats = [
      {
        kind: 'camera' as const,
        id: 'cam1',
        command: 'Focus' as const,
        targetCharacterId: 35,
        distance: 4 as const,
        durationSec: 0.5,
      },
      {
        kind: 'camera' as const,
        id: 'cam2',
        command: 'Zoom' as const,
        distance: 6 as const,
        zoomMul: 1.4,
        durationSec: 0.35,
      },
      {
        kind: 'camera' as const,
        id: 'cam3',
        command: 'PanV2' as const,
        panX: 120,
        durationSec: 0,
      },
      {
        kind: 'camera' as const,
        id: 'cam4',
        command: 'Track' as const,
        trackX: -40,
        ease: 'OutQuint' as const,
        durationSec: 0.5,
      },
      {
        kind: 'camera' as const,
        id: 'cam5',
        command: 'Shake' as const,
        shakeStrength: 0.6,
        durationSec: 0.5,
      },
      {
        kind: 'camera' as const,
        id: 'cam6',
        command: 'Dolly' as const,
        dollyStrength: 0.8,
        noWait: true,
        durationSec: 0.5,
      },
    ];

    const story = makeStory({ beats: cameraBeats });
    expect(story.beats).toHaveLength(cameraBeats.length);
    for (const beat of story.beats) {
      if (beat.kind !== 'camera') throw new Error('expected a camera beat');
      expect(beat.sharpBg).toBe(false);
    }

    const hardCut = story.beats[2];
    if (hardCut?.kind !== 'camera') throw new Error('expected a camera beat');
    expect(hardCut.durationSec).toBe(0);

    const dolly = story.beats[5];
    if (dolly?.kind !== 'camera') throw new Error('expected a camera beat');
    expect(dolly.noWait).toBe(true);

    // A negative duration is never legal; `0` (hard cut) is.
    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'camera', id: 'cam-bad', command: 'Focus', durationSec: -1 }],
      }).success,
    ).toBe(false);
  });

  it('locks the camera distance zoom table', () => {
    expect(CAMERA_DISTANCE_ZOOM[0]).toBe(1.0);
    expect(CAMERA_DISTANCE_ZOOM[4]).toBe(2.8);
    expect(CAMERA_DISTANCE_ZOOM[6]).toBe(6.0);
  });

  it('parses additive director beats: titleCard, telop, choice, emotionIcon', () => {
    const story = makeStory({
      beats: [
        { kind: 'titleCard', id: 't1', title: 'MyGO!!!!!', subtitle: '第1話', style: 'chapter' },
        { kind: 'telop', id: 't2', text: '放課後', position: 'center' },
        {
          kind: 'choice',
          id: 't3',
          options: [{ label: 'はい', targetBeatId: 'w1' }, { label: 'いいえ' }],
          selectedIndex: 1,
        },
        { kind: 'emotionIcon', id: 't4', characterId: 35, icon: 'sweat', offsetX: 12 },
        { kind: 'wait', id: 'w1', durationSec: 0.5 },
      ],
    });

    const titleCard = story.beats[0];
    if (titleCard?.kind !== 'titleCard') throw new Error('expected a titleCard beat');
    expect(titleCard.durationSec).toBe(2.5);
    expect(titleCard.style).toBe('chapter');

    const telop = story.beats[1];
    if (telop?.kind !== 'telop') throw new Error('expected a telop beat');
    expect(telop.durationSec).toBe(2.4);
    expect(telop.position).toBe('center');

    const choice = story.beats[2];
    if (choice?.kind !== 'choice') throw new Error('expected a choice beat');
    expect(choice.holdSec).toBe(1.2);
    expect(choice.enterMs).toBe(350);
    expect(choice.selectedIndex).toBe(1);

    const emotionIcon = story.beats[3];
    if (emotionIcon?.kind !== 'emotionIcon') throw new Error('expected an emotionIcon beat');
    expect(emotionIcon.durationSec).toBe(1.0);
    expect(emotionIcon.icon).toBe('sweat');

    const icons = [
      'sweat',
      'exclaim',
      'question',
      'heart',
      'anger',
      'sparkle',
      'music',
      'gloom',
      'idea',
      'dots',
    ];
    for (const icon of icons) {
      expect(EmotionIconSchema.safeParse(icon).success).toBe(true);
    }
    expect(EmotionIconSchema.safeParse('unknown').success).toBe(false);
  });

  it('rejects invalid input', () => {
    expect(StoryScriptSchema.safeParse({}).success).toBe(false);
    expect(
      StoryScriptSchema.safeParse({ ...minimalStoryInput, format: 'bandori.story-script/2' })
        .success,
    ).toBe(false);
    expect(StoryScriptSchema.safeParse({ ...minimalStoryInput, beats: [] }).success).toBe(false);
    expect(
      StoryScriptSchema.safeParse({ ...minimalStoryInput, beats: [{ kind: 'nope', id: 'x' }] })
        .success,
    ).toBe(false);
    expect(StoryScriptSchema.safeParse({ ...minimalStoryInput, title: '' }).success).toBe(false);
    expect(
      StoryScriptSchema.safeParse({ ...minimalStoryInput, initial: { bgId: 'bg01000' } }).success,
    ).toBe(false);
  });

  it('rejects duplicate beat ids', () => {
    const result = StoryScriptSchema.safeParse({
      ...minimalStoryInput,
      beats: [
        { kind: 'wait', id: 'dup', durationSec: 1 },
        { kind: 'wait', id: 'dup', durationSec: 1 },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('rejects out-of-range choice selection and dangling option targets', () => {
    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'choice', id: 'c1', options: [{ label: 'only' }], selectedIndex: 1 }],
      }).success,
    ).toBe(false);

    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [{ kind: 'choice', id: 'c1', options: [{ label: 'go', targetBeatId: 'missing' }] }],
      }).success,
    ).toBe(false);

    expect(
      StoryScriptSchema.safeParse({
        ...minimalStoryInput,
        beats: [
          { kind: 'choice', id: 'c1', options: [{ label: 'go', targetBeatId: 'w1' }] },
          { kind: 'wait', id: 'w1', durationSec: 1 },
        ],
      }).success,
    ).toBe(true);
  });

  it('exposes a typed input shape for authoring code', () => {
    const input: StoryScriptInput = minimalStoryInput;
    expect(StoryScriptSchema.parse(input).format).toBe(STORY_SCRIPT_FORMAT);
  });
});

// ---------------------------------------------------------------------------
// assetSchema.ts
// ---------------------------------------------------------------------------

describe('common/assetSchema', () => {
  it('locks the canonical Bestdori band ids including Ave Mujica 46', () => {
    expect(BAND_IDS).toEqual({
      poppinParty: 1,
      afterglow: 2,
      helloHappyWorld: 3,
      pastelPalettes: 4,
      roselia: 5,
      raiseASuilen: 18,
      morfonica: 21,
      mygo: 45,
      aveMujica: 46,
    });

    const band = BandCatalogEntrySchema.parse({
      id: BAND_IDS.mygo,
      name: { jp: 'MyGO!!!!!', cn: 'MyGO!!!!!' },
      isMainPlayable: true,
      colorCode: '#3399EE',
      memberIds: [35, 36, 37, 38, 39],
    });
    expect(band.memberIds).toHaveLength(5);

    // `memberIds` defaults to `[]`; `colorCode` is optional.
    const aveMujica = BandCatalogEntrySchema.parse({
      id: BAND_IDS.aveMujica,
      name: { jp: 'Ave Mujica' },
      isMainPlayable: false,
    });
    expect(aveMujica.memberIds).toEqual([]);
    expect(aveMujica.colorCode).toBeUndefined();
  });

  it('covers the main roster, Ave Mujica 337..341 and the 601 extra', () => {
    expect([...AVE_MUJICA_CHARACTER_IDS]).toEqual([337, 338, 339, 340, 341]);
    expect(AVE_MUJICA_OVERLAY.map((entry) => entry.characterId)).toEqual([337, 338, 339, 340, 341]);
    for (const entry of AVE_MUJICA_OVERLAY) {
      expect(entry.bandId).toBe(BAND_IDS.aveMujica);
      expect(entry.colorCode).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(entry.defaultOutfitKey.startsWith(String(entry.characterId))).toBe(true);
    }

    const sakiko = CharacterCatalogEntrySchema.parse({
      id: 341,
      bandId: BAND_IDS.aveMujica,
      bandName: { jp: 'Ave Mujica' },
      name: { jp: '豊川祥子', cn: '丰川祥子', en: 'Sakiko Togawa', displayCn: '丰川祥子' },
      colorCode: '#7799CC',
      defaultOutfitKey: '341_casual-2023',
      generalBundleKey: 'char341',
      source: 'ave_mujica_overlay',
    });
    expect(sakiko.id).toBe(341);
    expect(sakiko.name.displayCn).toBe('丰川祥子');

    // `displayCn` is mandatory and hex colors are validated.
    expect(
      CharacterCatalogEntrySchema.safeParse({
        id: 35,
        bandId: BAND_IDS.mygo,
        bandName: { jp: 'MyGO!!!!!' },
        name: { jp: '高松燈' },
        colorCode: '#3399EE',
        defaultOutfitKey: '035_casual-2023',
        generalBundleKey: 'char035',
        source: 'bestdori_api',
      }).success,
    ).toBe(false);

    expect(
      CharacterCatalogEntrySchema.safeParse({
        id: 35,
        bandId: BAND_IDS.mygo,
        bandName: { jp: 'MyGO!!!!!' },
        name: { jp: '高松燈', displayCn: '高松灯' },
        colorCode: 'blue',
        defaultOutfitKey: '035_casual-2023',
        generalBundleKey: 'char035',
        source: 'bestdori_api',
      }).success,
    ).toBe(false);
  });

  it('models the cross-bundle `buildData.asset` manifest, Craft Egg typo included', () => {
    const manifest = ModelManifestEntrySchema.parse({
      bundleKey: '035_casual-2023',
      characterId: 35,
      region: 'jp',
      runtime: 'cubism2',
      mocFile: 'tomo_casual-2023.moc',
      textures: [
        { bundleName: 'char035', fileName: 'tomo.png', localPath: 'cache/char035/tomo.png' },
      ],
      motions: ['idle'],
      motionOverrides: [],
      expressions: ['default', 'smile'],
      idleExpressionName: 'idle',
      synthesizedModelJsonPath: 'cache/catalog/models/035_casual-2023.model.json',
    });
    expect(manifest.runtime).toBe('cubism2');
    expect(manifest.textures[0]?.bundleName).toBe('char035');

    // Textures reference a *different* bundle than the outfit bundle key.
    expect(manifest.textures[0]?.bundleName).not.toBe(manifest.bundleKey);

    // `textures` is required, `physicsFile` is not.
    expect(
      ModelManifestEntrySchema.safeParse({
        bundleKey: '035_casual-2023',
        characterId: 35,
        region: 'jp',
        runtime: 'cubism4',
        mocFile: 'tomo.moc3',
        motions: [],
        motionOverrides: [],
        expressions: [],
        idleExpressionName: 'idle',
        synthesizedModelJsonPath: 'x.model.json',
      }).success,
    ).toBe(false);
  });

  it('defaults 1024x1024 anamorphic backgrounds with a 16:9 display aspect ratio', () => {
    const background = BackgroundCatalogEntrySchema.parse({
      bgId: 'bg01000',
      bundleKey: 'bg/scenario100',
      region: 'jp',
      locationGroup: 'classroom',
      labelCn: '教室',
      timeOfDay: 'day',
      indoor: true,
    });
    expect(background.width).toBe(1024);
    expect(background.height).toBe(1024);
    expect(background.anamorphic).toBe(true);
    expect(background.displayAspectRatio).toBeCloseTo(16 / 9, 10);
    expect(background.moodTags).toEqual([]);

    expect(
      BackgroundCatalogEntrySchema.safeParse({
        bgId: 'bg01000',
        bundleKey: 'bg/scenario100',
        region: 'xx',
        locationGroup: 'classroom',
        labelCn: '教室',
        timeOfDay: 'day',
        indoor: true,
      }).success,
    ).toBe(false);
  });

  it('parses BGM (32/48 kHz, 00_Muon sentinel) and SE entries', () => {
    const bgm = BgmCatalogEntrySchema.parse({
      id: 'bgm001',
      kind: 'scenario',
      bundlePath: 'sound/bgm',
      fileName: 'bgm001.wav',
      region: 'jp',
      title: { jp: '放課後の教室' },
      durationSec: 74.5,
      sampleRateHz: 32000,
      intensity: 3,
      loopPolicy: 'crossfade_loop',
    });
    expect(bgm.sampleRateHz).toBe(32000);
    expect(bgm.isSilenceSentinel).toBe(false);
    expect(bgm.moodTags).toEqual([]);

    const muon = BgmCatalogEntrySchema.parse({
      id: '00_Muon',
      kind: 'scenario',
      bundlePath: 'sound/bgm',
      fileName: '00_Muon.wav',
      region: 'jp',
      title: { jp: '無音' },
      durationSec: 0,
      sampleRateHz: 48000,
      intensity: 1,
      loopPolicy: 'play_once',
      isSilenceSentinel: true,
    });
    expect(muon.isSilenceSentinel).toBe(true);

    expect(
      BgmCatalogEntrySchema.safeParse({
        id: 'bgm001',
        kind: 'scenario',
        bundlePath: 'sound/bgm',
        fileName: 'bgm001.wav',
        region: 'jp',
        title: { jp: 'x' },
        durationSec: 1,
        sampleRateHz: 44100,
        intensity: 1,
        loopPolicy: 'crossfade_loop',
      }).success,
    ).toBe(false);

    const se = SeCatalogEntrySchema.parse({
      id: 'se_school_chair:se_01',
      seBundleName: 'se_school_chair',
      seName: 'se_01',
      fileName: 'se_01.wav',
      region: 'jp',
      category: 'school',
      durationSec: 0.8,
    });
    expect(se.descriptionCn).toBe('');
    expect(se.ambientLoopable).toBe(false);

    expect(
      SeCatalogEntrySchema.safeParse({
        id: 'se:bad',
        seBundleName: 'se',
        seName: 'bad',
        fileName: 'bad.wav',
        region: 'jp',
        category: 'not-a-category',
        durationSec: 1,
      }).success,
    ).toBe(false);
  });

  it('parses the catalog summary envelope', () => {
    const summary = CatalogSummarySchema.parse({
      counts: {
        bands: 9,
        characters: 41,
        outfits: 120,
        backgrounds: 60,
        bgm: 200,
        se: 300,
        models: 110,
      },
      regions: ['cn', 'jp', 'en', 'tw', 'kr'],
      lastSyncedAt: null,
    });
    expect(summary.counts.models).toBe(110);
    expect(summary.lastSyncedAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// bridgeProtocol.ts
// ---------------------------------------------------------------------------

describe('common/bridgeProtocol', () => {
  it('locks the 16-byte header size, stream path and append sentinel', () => {
    expect(BRIDGE_HEADER_BYTES).toBe(16);
    expect(BRIDGE_RS_STREAM_PATH).toBe('/bridge/rs-stream');
    expect(BRIDGE_APPEND_OFFSET).toBe(0xffff_ffff_ffff_ffffn);
    expect(BRIDGE_PIPE_FLAG_DEDUP).toBe(0x02);
    expect([
      BridgeFrameKind.WriteFileAt,
      BridgeFrameKind.PipeFrame,
      BridgeFrameKind.RepeatFrame,
      BridgeFrameKind.PipeFrameChunk,
    ]).toEqual([1, 2, 3, 4]);
  });

  it('round-trips kinds 1–4 through the little-endian binary header', () => {
    const headers: BridgeFrameHeader[] = [
      makeWriteFileHeader(7, BRIDGE_APPEND_OFFSET),
      makePipeFrameHeader(7, BRIDGE_PIPE_FLAG_DEDUP),
      makeRepeatFrameHeader(7, 3),
      makeChunkHeader(7, 5, chunkFlags(true, false)),
    ];

    for (const header of headers) {
      const encoded = encodeBridgeHeader(header);
      expect(encoded).toHaveLength(BRIDGE_HEADER_BYTES);
      expect(decodeBridgeHeader(encoded)).toEqual(header);
    }

    // Spot-check the exact byte layout of a `WRITE_FILE_AT` header.
    const write = encodeBridgeHeader(makeWriteFileHeader(0x01020304, 0x0102030405060708n));
    expect([...write.slice(0, 8)]).toEqual([4, 3, 2, 1, 1, 0, 0, 0]);
    expect([...write.slice(8, 16)]).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('preserves chunk flags and repeat counts', () => {
    expect(chunkFlags(true, false)).toBe(0x01);
    expect(chunkFlags(false, true)).toBe(0x02);
    expect(chunkFlags(true, true)).toBe(0x03);
    expect(chunkFlags(false, false)).toBe(0);

    const repeat = decodeBridgeHeader(encodeBridgeHeader(makeRepeatFrameHeader(1, 12)));
    expect(repeat.offsetOrCountOrSeq).toBe(12n);
    expect(makeChunkHeader(1, 0, chunkFlags(true, true)).flags).toBe(0x03);

    expect(() => makeRepeatFrameHeader(1, 0)).toThrow(RangeError);
    expect(() => makeChunkHeader(1, -1, 0)).toThrow(RangeError);
  });

  it('encodes header || payload packets', () => {
    const payload = new Uint8Array([9, 8, 7]);
    const packet = encodeBridgePacket(makePipeFrameHeader(3), payload);
    expect(packet).toHaveLength(BRIDGE_HEADER_BYTES + payload.length);
    expect([...packet.slice(BRIDGE_HEADER_BYTES)]).toEqual([9, 8, 7]);
    expect(decodeBridgeHeader(packet)).toEqual(makePipeFrameHeader(3));

    expect(encodeBridgePacket(makePipeFrameHeader(3))).toHaveLength(BRIDGE_HEADER_BYTES);
  });

  it('rejects invalid frame kinds (magic byte) and truncated buffers', () => {
    const good = encodeBridgeHeader(makePipeFrameHeader(42));
    expect(decodeBridgeHeader(good).reserved).toBe(0);

    const badKind = new Uint8Array(good);
    badKind[4] = 9;
    expect(() => decodeBridgeHeader(badKind)).toThrow(/Invalid bridge frame kind/);
    badKind[4] = 0;
    expect(() => decodeBridgeHeader(badKind)).toThrow(RangeError);

    expect(() => decodeBridgeHeader(new Uint8Array(15))).toThrow(RangeError);
    expect(() => decodeBridgeHeader(new Uint8Array(16), 4)).toThrow(RangeError);
    expect(() => decodeBridgeHeader(new Uint8Array(16), -1)).toThrow(RangeError);
  });

  it('validates the JSON control DTOs multiplexed on the stream', () => {
    const openPipe = BridgeOpenPipeResultSchema.parse({
      op: 'open-pipe',
      streamId: 1,
      pipeToken: 'a'.repeat(32),
      frameBytes: 1920 * 1080 * 1.5,
      crf: 30,
      dedup: true,
    });
    expect(openPipe.crf).toBe(30);

    expect(
      BridgeOpenPipeResultSchema.safeParse({
        op: 'open-pipe',
        streamId: 1,
        pipeToken: 'not-hex',
        frameBytes: 1024,
        crf: 30,
        dedup: true,
      }).success,
    ).toBe(false);

    expect(
      BridgeAsyncErrorMessageSchema.parse({ op: 'async-error', streamId: 1, message: 'boom' }).op,
    ).toBe('async-error');
  });
});

// ---------------------------------------------------------------------------
// configSchema.ts
// ---------------------------------------------------------------------------

describe('common/configSchema', () => {
  it('locks the defaults every package may rely on', () => {
    expect(DEFAULT_CONFIG.video.width).toBe(1920);
    expect(DEFAULT_CONFIG.video.height).toBe(1080);
    expect(DEFAULT_CONFIG.video.crf).toBe(30);
    expect(DEFAULT_CONFIG.video.fps).toBe(30);
    expect(DEFAULT_CONFIG.video.codec).toBe('h264');
    expect(DEFAULT_CONFIG.video.encoder).toBe('auto');
    expect(DEFAULT_CONFIG.video.backgroundDisplayAspect).toBeCloseTo(16 / 9, 10);

    expect(DEFAULT_CONFIG.render.concurrency).toBe(1);
    expect(DEFAULT_CONFIG.render.pboRingSize).toBe(4);
    expect(DEFAULT_CONFIG.render.devShmMinMb).toBe(256);
    expect(DEFAULT_CONFIG.render.cubism2SdkPath).toBe('cache/sdk/live2d.min.js');
    expect(DEFAULT_CONFIG.render.directChromium).toBe(true);
    expect(DEFAULT_CONFIG.render.workerPipe).toBe(false);

    expect(DEFAULT_CONFIG.server.host).toBe('127.0.0.1');
    expect(DEFAULT_CONFIG.server.port).toBe(9882);
    expect(DEFAULT_CONFIG.export.outputDir).toBe('output');
    expect(DEFAULT_CONFIG.assets.cacheDir).toBe('cache');
    expect(DEFAULT_CONFIG.assets.regionFallback).toEqual(['cn', 'jp', 'en', 'tw', 'kr']);
    expect(DEFAULT_CONFIG.rag.magic).toBe('BDTH');
  });

  it('parses an empty object to the same defaults', () => {
    const config: BandoriConfig = BandoriConfigSchema.parse({});
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  it('rejects dimensions that are not divisible by 4 and a foreign RAG magic', () => {
    expect(BandoriConfigSchema.safeParse({ video: { width: 1922, height: 1080 } }).success).toBe(
      false,
    );
    expect(BandoriConfigSchema.safeParse({ video: { width: 1280, height: 720 } }).success).toBe(
      true,
    );
    expect(BandoriConfigSchema.safeParse({ rag: { magic: 'PJSK' } }).success).toBe(false);
  });

  it('clamps the PBO ring size to [2, 4]', () => {
    expect(clampPboRingSize(1)).toBe(2);
    expect(clampPboRingSize(3)).toBe(3);
    expect(clampPboRingSize(9)).toBe(4);
    expect(clampPboRingSize(Number.NaN)).toBe(4);
    expect(BandoriConfigSchema.safeParse({ render: { pboRingSize: 1 } }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// apiSchema.ts
// ---------------------------------------------------------------------------

describe('common/apiSchema', () => {
  it('exposes the /api/v1 route table and error codes', () => {
    expect(API_ROUTES.health).toBe('/api/v1/health');
    expect(API_ROUTES.export).toBe('/api/v1/export');
    expect(API_ROUTES.jobEvents).toBe('/api/v1/jobs/:id/events');
    expect(API_ROUTES.catalogModel).toBe('/api/v1/catalog/models/:bundleKey');
    expect(API_ERROR_CODES).toContain('rate_limited');
    expect(API_ERROR_CODES).toContain('queue_full');
    expect(API_ERROR_CODES).toContain('draining');
  });

  it('accepts an export request with the story and a video patch', () => {
    const request: ExportRequest = {
      story: makeStory(),
      video: { crf: 28, fps: 60, width: 1280, height: 720 },
      priority: 1,
    };
    expect(request.story.beats).toHaveLength(2);
    expect(request.video?.crf).toBe(28);
  });

  it('locks job statuses and the status DTO', () => {
    expect([...JOB_STATUSES]).toEqual([
      'queued',
      'preparing',
      'rendering',
      'encoding',
      'completed',
      'failed',
      'cancelled',
    ]);

    const status = JobStatusSchema.parse({
      jobId: 'job-1',
      status: 'rendering',
      phase: 'rendering',
      progress: 0.5,
      frame: 450,
      totalFrames: 900,
      elapsedSec: 12.5,
    });
    expect(status.status).toBe('rendering');
    expect(status.queuePosition).toBeUndefined();
    expect(JobStatusSchema.safeParse({ ...status, progress: 1.5 }).success).toBe(false);
  });

  it('locks the SSE event names and parses each event payload', () => {
    expect([...SSE_EVENT_NAMES]).toEqual([
      'queued',
      'phase',
      'progress',
      'warning',
      'completed',
      'failed',
      'cancelled',
    ]);

    const events: SseEvent[] = [
      { id: 0, event: 'queued', data: { jobId: 'job-1', queuePosition: 0, totalFrames: 900 } },
      { id: 1, event: 'phase', data: { jobId: 'job-1', phase: 'encoding' } },
      {
        id: 2,
        event: 'progress',
        data: { jobId: 'job-1', progress: 0.25, frame: 225, totalFrames: 900, elapsedSec: 4 },
      },
      { id: 3, event: 'warning', data: { jobId: 'job-1', message: 'slow frame' } },
      {
        id: 4,
        event: 'completed',
        data: {
          jobId: 'job-1',
          outputFile: 'job-1.mp4',
          downloadUrl: '/api/v1/download/job-1.mp4',
          elapsedSec: 30,
          totalFrames: 900,
        },
      },
      { id: 5, event: 'failed', data: { jobId: 'job-1', error: 'encoder crashed' } },
      { id: 6, event: 'cancelled', data: { jobId: 'job-1' } },
    ];

    for (const event of events) {
      expect(SseEventSchema.parse(event).event).toBe(event.event);
    }

    expect(
      SseEventSchema.safeParse({ event: 'progress', data: { jobId: 'job-1', progress: 2 } })
        .success,
    ).toBe(false);
    expect(SseEventSchema.safeParse({ event: 'unknown', data: {} }).success).toBe(false);
  });

  it('accepts catalog query responses as arrays of entries', () => {
    const backgrounds = BackgroundCatalogEntrySchema.array().parse([
      {
        bgId: 'bg01000',
        bundleKey: 'bg/scenario100',
        region: 'cn',
        locationGroup: 'classroom',
        labelCn: '教室',
        timeOfDay: 'day',
        indoor: true,
      },
    ]);
    expect(backgrounds[0]?.anamorphic).toBe(true);
    expect(BackgroundCatalogEntrySchema.array().safeParse([{ bgId: 'bg01000' }]).success).toBe(
      false,
    );
  });
});
