/**
 * Native BanG Dream! Girls Band Party! (GBP) scenario `.asset` JSON → `StoryScript`
 * IR importer.
 *
 * Ground truth: `docs/research/05-bandori-official-story-grammar.md` §2 (all 19
 * verified `Base` keys, 4,955 snippets, 1,510 talk lines, 2,934 layout items,
 * 283 special effects, 110 sound cues) and §3 (directing statistics).
 *
 * The importer preserves every field the IR can represent: motion / expression
 * names, stage slot offsets (incl. the ev346 trio `±95px` widening), `lipSyncMode`
 * 0/1/2 (incl. `（…）` inner monologue), the duo sentinel `900000`, the `00_Muon`
 * silence sentinel and all 16 `specialEffectData` types. Dangling snippet
 * references are skipped with a warning instead of aborting the import.
 */
import { z } from 'zod';

import {
  DUO_SPEAKER_ID,
  EV346_SLOT_OFFSETS,
  GBP_EFFECT_TYPES,
  DepthTypeSchema,
  LayoutTypeSchema,
  MoveSpeedTypeSchema,
  STAGE_SLOT_NAMES,
  STORY_SCRIPT_FORMAT,
  StageSlotSchema,
  StoryScriptSchema,
  SILENCE_BGM,
  gbpBgmToIr,
  type AppearCharacter,
  type GbpEffectType,
  type InlineSound,
  type LipSyncMode,
  type MotionCue,
  type StageSlot,
  type StoryBeat,
  type StoryScript,
} from '../storySchema.js';
import { getCharacterProfile, type CharacterProfile } from './characters.js';

// ---------------------------------------------------------------------------
// The 19 verified top-level `Base` keys
// ---------------------------------------------------------------------------

/** Every key observed in real Bestdori-ripped GBP `.asset` JSON (2017 → 2026). */
export const GBP_BASE_KEYS = [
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

export type GbpBaseKey = (typeof GBP_BASE_KEYS)[number];

export const GBP_BASE_KEY_COUNT = GBP_BASE_KEYS.length;

const GBP_BASE_KEY_SET: ReadonlySet<string> = new Set<string>(GBP_BASE_KEYS);

/** `snippets[i].actionType` — `5` is reserved / never observed in GBP. */
export const GBP_SNIPPET_ACTIONS = {
  wait: 0,
  talk: 1,
  layout: 2,
  selectable: 3,
  motion: 4,
  specialEffect: 6,
  sound: 7,
} as const;

export type GbpSnippetAction = (typeof GBP_SNIPPET_ACTIONS)[keyof typeof GBP_SNIPPET_ACTIONS];

// ---------------------------------------------------------------------------
// Raw GBP scenario JSON schemas (tolerant: unknown keys are ignored)
// ---------------------------------------------------------------------------

const GbpUnityRefSchema = z.object({
  m_FileID: z.number().int().optional(),
  m_PathID: z.union([z.string(), z.number()]).optional(),
});

const GbpAppearCharacterRawSchema = z.object({
  characterId: z.number().int().min(1),
  costumeType: z.string().default(''),
});

/** 5 keys: `actionType, progressType, referenceIndex, delay, isWaitForSkipMode`. */
export const GbpSnippetRawSchema = z.object({
  actionType: z.number().int(),
  progressType: z.number().int().default(0),
  referenceIndex: z.number().int().default(0),
  delay: z.number().default(0),
  isWaitForSkipMode: z.number().int().default(0),
});
export type GbpSnippetRaw = z.infer<typeof GbpSnippetRawSchema>;

/** All 16 keys of `talkData[i]` (`tention` keeps Craft Egg's typo verbatim). */
export const GbpTalkRawSchema = z.object({
  talkCharacters: z.array(z.object({ characterId: z.number().int().min(0) })).default([]),
  windowDisplayName: z.string().default(''),
  body: z.string().default(''),
  tention: z.number().int().default(0),
  lipSyncMode: z.number().int().default(1),
  motionChangeFactor: z.number().int().default(1),
  motions: z
    .array(
      z.object({
        characterId: z.number().int(),
        motionName: z.string().default(''),
        expressionName: z.string().default('default'),
        timingSyncValue: z.number().int().default(0),
      }),
    )
    .default([]),
  voices: z
    .array(
      z.object({
        characterId: z.number().int().min(0),
        voiceId: z.string().default(''),
        volume: z.number().default(1),
      }),
    )
    .default([]),
  speed: z.number().int().default(0),
  fontSize: z.number().int().default(0),
  whenFinishCloseWindow: z.number().int().default(0),
  requirePlayEffect: z.number().int().default(0),
  effectReferenceIdx: z.number().int().default(0),
  requirePlaySound: z.number().int().default(0),
  soundReferenceIdx: z.number().int().default(0),
  whenStartHideWindow: z.number().int().default(0),
});
export type GbpTalkRaw = z.infer<typeof GbpTalkRawSchema>;

/** All 11 keys of `layoutData[i]`. */
export const GbpLayoutRawSchema = z.object({
  type: LayoutTypeSchema,
  sideFrom: StageSlotSchema,
  sideFromOffsetX: z.number().default(0),
  sideTo: StageSlotSchema,
  sideToOffsetX: z.number().default(0),
  depthType: DepthTypeSchema.default(0),
  characterId: z.number().int().min(1),
  costumeType: z.string().default(''),
  motionName: z.string().default(''),
  expressionName: z.string().default(''),
  moveSpeedType: MoveSpeedTypeSchema.default(0),
});
export type GbpLayoutRaw = z.infer<typeof GbpLayoutRawSchema>;

/**
 * Coerce numeric-string `effectType` (`"3"` → `3`) while letting invalid values
 * fall through to `.catch(-1)` so one bad effect never rejects the whole Base object.
 */
const gbpEffectTypeInput = (value: unknown): unknown => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return Number.NaN;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return value;
};

/** All 5 keys of `specialEffectData[i]` (effect types 1..16 checked at snippet mapping). */
export const GbpSpecialEffectRawSchema = z.object({
  effectType: z.preprocess(gbpEffectTypeInput, z.number().int().catch(-1)),
  stringVal: z.string().default(''),
  stringValSub: z.string().default(''),
  duration: z.number().default(0),
  animationTriggerName: z.string().default(''),
});
export type GbpSpecialEffectRaw = z.infer<typeof GbpSpecialEffectRawSchema>;

/** All 6 keys of `soundData[i]`. */
export const GbpSoundRawSchema = z.object({
  playMode: z.number().int().default(0),
  bgm: z.string().default(''),
  se: z.string().default(''),
  volume: z.number().default(1),
  seBundleName: z.string().default(''),
  duration: z.number().default(0),
});
export type GbpSoundRaw = z.infer<typeof GbpSoundRawSchema>;

const GbpSelectableRawSchema = z.record(z.string(), z.unknown());

/** Flat `Base` object with all 19 verified keys (every field optional). */
export const GbpBaseObjectSchema = z.object({
  m_GameObject: GbpUnityRefSchema.optional(),
  m_Enabled: z.number().int().optional(),
  m_Script: GbpUnityRefSchema.optional(),
  m_Name: z.string().optional(),
  scenarioSceneId: z.string().optional(),
  storyType: z.number().int().optional(),
  appearCharacters: z.array(GbpAppearCharacterRawSchema).optional(),
  firstLayout: z.array(GbpLayoutRawSchema).optional(),
  firstBgm: z.string().optional(),
  firstBackground: z.string().optional(),
  firstBackgroundBundleName: z.string().optional(),
  snippets: z.array(GbpSnippetRawSchema).optional(),
  talkData: z.array(GbpTalkRawSchema).optional(),
  selectableData: z.array(GbpSelectableRawSchema).optional(),
  layoutData: z.array(GbpLayoutRawSchema).optional(),
  specialEffectData: z.array(GbpSpecialEffectRawSchema).optional(),
  soundData: z.array(GbpSoundRawSchema).optional(),
  needBundleNames: z.array(z.string()).optional(),
  includeSoundDataBundleNames: z.array(z.string()).optional(),
});
export type GbpBaseObject = z.infer<typeof GbpBaseObjectSchema>;

/** Accepts either the Unity wrapper `{ Base: {...} }` or a flat `Base` object. */
export const GbpScenarioSourceSchema = z.union([
  z.object({ Base: GbpBaseObjectSchema }),
  GbpBaseObjectSchema,
]);

// ---------------------------------------------------------------------------
// Options, result, constants
// ---------------------------------------------------------------------------

export type GbpImportLanguage = 'cn' | 'jp' | 'en';
export type GbpImportEra = 'classic' | 'modern_s3' | '2026' | 'custom';

export interface GbpImportOptions {
  /** IR `id` (defaults to `scenarioSceneId` → `m_Name` → `"gbp-scenario"`). */
  id?: string;
  /** IR `title` (defaults to `m_Name` → `scenarioSceneId` → `"GBP Scenario"`). */
  title?: string;
  language?: GbpImportLanguage;
  era?: GbpImportEra;
  /** Costume used when a layout actor omits `costumeType` (re-entry `""`). */
  defaultCostumeType?: string;
}

export interface GbpImportResult {
  story: StoryScript;
  warnings: string[];
}

/** IR fallbacks for GBP's empty `firstBackground` / `firstBackgroundBundleName`. */
export const FALLBACK_BG_ID = 'bg00000';
export const FALLBACK_BG_BUNDLE = 'bg/scenario0';

/** Fallback costume for a re-entering layout actor whose `costumeType` is `""`. */
export const DEFAULT_COSTUME_TYPE = 'default';

/** Placeholder speaker name when GBP `windowDisplayName` is empty (`"？？？"`). */
export const UNKNOWN_SPEAKER_NAME = '？？？';

// ---------------------------------------------------------------------------
// Stage slot framing (5-slot GBP staging + ev346 trio offsets, 1280×720 logical)
// ---------------------------------------------------------------------------

const STAGE_WIDTH_PX = 1280;

/**
 * Horizontal anchor of every stage slot in logical 1280×720 px.
 *
 * GBP only emits `3` / `4` / `7` (plus edge exits `2` / `6` and offscreen `0`);
 * `1` / `5` / `8` are the extended 5-slot BandoriTheater staging.
 */
export const GBP_STAGE_SLOT_X_PX: Readonly<Record<StageSlot, number>> = {
  0: -STAGE_WIDTH_PX / 2,
  1: STAGE_WIDTH_PX / 6,
  2: STAGE_WIDTH_PX / 4,
  3: STAGE_WIDTH_PX / 3,
  4: STAGE_WIDTH_PX / 2,
  5: (STAGE_WIDTH_PX * 5) / 6,
  6: (STAGE_WIDTH_PX * 3) / 4,
  7: (STAGE_WIDTH_PX * 2) / 3,
  8: (STAGE_WIDTH_PX * 3) / 2,
};

export interface StageSlotFrame {
  readonly slot: StageSlot;
  readonly label: string;
  readonly offsetX: number;
  readonly xPx: number;
}

/**
 * Resolve a stage slot to its 1280×720 anchor. `offsetX` defaults to the
 * ev346 trio widening (`slot 3: -95`, `slot 4: 0`, `slot 7: +95`).
 */
export function resolveStageSlotFrame(slot: StageSlot, offsetX?: number): StageSlotFrame {
  const resolvedOffset = offsetX ?? EV346_SLOT_OFFSETS[slot] ?? 0;
  return {
    slot,
    label: STAGE_SLOT_NAMES[slot],
    offsetX: resolvedOffset,
    xPx: GBP_STAGE_SLOT_X_PX[slot] + resolvedOffset,
  };
}

/** True when `slot` + `offsetX` matches the ev346 3-character widening layout. */
export function isEv346TrioSlot(slot: StageSlot, offsetX: number): boolean {
  return offsetX !== 0 && (EV346_SLOT_OFFSETS[slot] ?? 0) === offsetX;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const roundSec = (value: number): number =>
  Number.isFinite(value) ? Math.round(Math.max(0, value) * 1000) / 1000 : 0;

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

/** True for `effectType` values in the official 1..16 enum. */
export function isGbpEffectType(value: number): value is GbpEffectType {
  return (GBP_EFFECT_TYPES as readonly number[]).includes(value);
}

/** True when a dialogue body is a full `（…）` / `(...)` inner monologue. */
export function isMonologueBody(body: string): boolean {
  const trimmed = body.trim();
  return (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('（') && trimmed.endsWith('）')) ||
      (trimmed.startsWith('(') && trimmed.endsWith(')')))
  );
}

function localizedCharacterName(profile: CharacterProfile, language: GbpImportLanguage): string {
  if (language === 'jp') return profile.name.jp;
  if (language === 'en') return profile.name.en;
  return profile.name.cn;
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Raw input unwrapping
// ---------------------------------------------------------------------------

interface ParsedScenarioSource {
  readonly base: GbpBaseObject;
  readonly unknownKeys: string[];
}

function parseScenarioSource(raw: unknown): ParsedScenarioSource {
  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('<')) {
      throw new Error(
        'GBP scenario input looks like HTML (Bestdori SPA fallback), not scenario JSON.',
      );
    }
    try {
      value = JSON.parse(text) as unknown;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`GBP scenario input is not valid JSON: ${reason}`);
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('GBP scenario input must be a JSON object ({ Base: {...} } or flat).');
  }

  const record = value as Record<string, unknown>;
  const candidate = 'Base' in record ? record.Base : record;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('GBP scenario "Base" must be an object.');
  }

  const unknownKeys = Object.keys(candidate).filter((key) => !GBP_BASE_KEY_SET.has(key));
  const parsed = GbpBaseObjectSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid GBP scenario Base object: ${detail}`);
  }
  return { base: parsed.data, unknownKeys };
}

/**
 * Unwrap `{ Base: {...} }` / flat JSON (or a JSON string) into a parsed,
 * Zod-validated `Base` object. Throws a descriptive `Error` on invalid input.
 */
export function unwrapGbpScenarioBase(rawJson: unknown): GbpBaseObject {
  return parseScenarioSource(rawJson).base;
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

function mapAppearCharacters(
  base: GbpBaseObject,
  language: GbpImportLanguage,
  options: GbpImportOptions,
  warnings: string[],
): AppearCharacter[] {
  const preload = base.appearCharacters ?? [];
  const seen = new Set<number>();
  const result: AppearCharacter[] = [];

  const pushCharacter = (characterId: number, costumeType: string, source: string): void => {
    if (seen.has(characterId)) {
      warnings.push(`${source}: duplicate characterId ${characterId} ignored.`);
      return;
    }
    seen.add(characterId);

    const profile = getCharacterProfile(characterId);
    if (!profile) {
      warnings.push(`${source}: characterId ${characterId} is not in the bandori registry.`);
    }
    const costume =
      costumeType.length > 0 ? costumeType : (options.defaultCostumeType ?? DEFAULT_COSTUME_TYPE);
    if (costumeType.length === 0) {
      warnings.push(
        `${source}: empty costumeType for characterId ${characterId}; using "${costume}".`,
      );
    }
    result.push({
      characterId,
      costumeType: costume,
      ...(profile
        ? {
            displayName: localizedCharacterName(profile, language),
            bandId: profile.bandId,
            accentColor: profile.colorCode,
          }
        : {}),
    });
  };

  preload.forEach((entry, index) => {
    pushCharacter(entry.characterId, entry.costumeType, `appearCharacters[${index}]`);
  });

  const used = new Set<number>((base.layoutData ?? []).map((layout) => layout.characterId));
  for (const characterId of used) {
    if (!seen.has(characterId)) {
      warnings.push(
        `layoutData references characterId ${characterId}, which is missing from appearCharacters; added.`,
      );
      pushCharacter(characterId, '', `layoutData(characterId ${characterId})`);
    }
  }

  return result;
}

function collectBandIds(appearCharacters: readonly AppearCharacter[]): number[] {
  const bandIds = new Set<number>();
  for (const entry of appearCharacters) {
    if (entry.bandId !== undefined) bandIds.add(entry.bandId);
  }
  return [...bandIds].sort((a, b) => a - b);
}

function resolveLipSyncMode(
  rawMode: number,
  body: string,
  talkIndex: number,
  warnings: string[],
): LipSyncMode {
  let mode: LipSyncMode;
  if (rawMode === 0 || rawMode === 1 || rawMode === 2) {
    mode = rawMode;
  } else {
    warnings.push(`talkData[${talkIndex}]: unknown lipSyncMode ${rawMode}; treated as 1.`);
    mode = 1;
  }
  if (mode === 1 && isMonologueBody(body)) {
    warnings.push(
      `talkData[${talkIndex}]: （…） inner monologue with lipSyncMode 1 normalized to 2.`,
    );
    return 2;
  }
  return mode;
}

interface BeatSink {
  readonly base: GbpBaseObject;
  readonly warnings: string[];
  nextId(): string;
}

// ---------------------------------------------------------------------------
// Beat builders
// ---------------------------------------------------------------------------

function buildLayoutBeat(
  sink: BeatSink,
  layout: GbpLayoutRaw,
  blocking: boolean,
  delaySec: number,
): StoryBeat {
  return {
    kind: 'layout',
    id: sink.nextId(),
    layoutType: layout.type,
    characterId: layout.characterId,
    ...(layout.costumeType.length > 0 ? { costumeType: layout.costumeType } : {}),
    sideFrom: layout.sideFrom,
    sideTo: layout.sideTo,
    sideFromOffsetX: layout.sideFromOffsetX,
    sideToOffsetX: layout.sideToOffsetX,
    depthType: layout.depthType,
    moveSpeedType: layout.moveSpeedType,
    ...(layout.motionName.length > 0 ? { motionName: layout.motionName } : {}),
    ...(layout.expressionName.length > 0 ? { expressionName: layout.expressionName } : {}),
    delaySec: roundSec(delaySec),
    blocking,
  };
}

function buildEffectBeat(
  sink: BeatSink,
  effect: GbpSpecialEffectRaw,
  blocking: boolean,
): StoryBeat {
  if (!isGbpEffectType(effect.effectType)) {
    throw new Error(`Unsupported specialEffectData.effectType: ${String(effect.effectType)}`);
  }
  return {
    kind: 'effect',
    id: sink.nextId(),
    effectType: effect.effectType,
    stringVal: effect.stringVal,
    stringValSub: effect.stringValSub,
    animationTriggerName: effect.animationTriggerName,
    durationSec: roundSec(effect.duration),
    blocking,
  };
}

function buildSoundBeats(sink: BeatSink, sound: GbpSoundRaw, blocking: boolean): StoryBeat[] {
  const volume = clampVolume(sound.volume);
  const durationSec = roundSec(sound.duration);
  const beats: StoryBeat[] = [];

  if (sound.bgm.length > 0) {
    beats.push({
      kind: 'sound',
      id: sink.nextId(),
      channel: 'bgm',
      bgm: gbpBgmToIr(sound.bgm),
      volume,
      durationSec,
      blocking,
    });
  }
  if (sound.se.length > 0) {
    beats.push({
      kind: 'sound',
      id: sink.nextId(),
      channel: 'se',
      bgm: null,
      ...(sound.seBundleName.length > 0 ? { seBundleName: sound.seBundleName } : {}),
      se: sound.se,
      volume,
      durationSec,
      blocking,
    });
  }
  return beats;
}

function buildSayBeat(
  sink: BeatSink,
  talk: GbpTalkRaw,
  talkIndex: number,
  offscreen: boolean,
): StoryBeat | undefined {
  if (talk.body.length === 0) {
    sink.warnings.push(`talkData[${talkIndex}]: empty body — skipped.`);
    return undefined;
  }

  if (talk.talkCharacters.length > 1) {
    sink.warnings.push(
      `talkData[${talkIndex}]: ${talk.talkCharacters.length} talkCharacters; using the first.`,
    );
  }
  const speakerId = talk.talkCharacters[0]?.characterId ?? 0;
  if (
    speakerId > 0 &&
    speakerId !== DUO_SPEAKER_ID &&
    !(speakerId >= 200 && speakerId <= 299) &&
    getCharacterProfile(speakerId) === undefined
  ) {
    sink.warnings.push(
      `talkData[${talkIndex}]: speakerId ${speakerId} is not in the bandori registry.`,
    );
  }
  const lipSyncMode = resolveLipSyncMode(talk.lipSyncMode, talk.body, talkIndex, sink.warnings);

  let displayName = talk.windowDisplayName;
  if (displayName.length === 0) {
    sink.warnings.push(
      `talkData[${talkIndex}]: empty windowDisplayName; using "${UNKNOWN_SPEAKER_NAME}".`,
    );
    displayName = UNKNOWN_SPEAKER_NAME;
  }

  const motions: MotionCue[] = [];
  talk.motions.forEach((motion, motionIndex) => {
    if (motion.characterId < 1) {
      sink.warnings.push(
        `talkData[${talkIndex}].motions[${motionIndex}]: invalid characterId ${motion.characterId} — skipped.`,
      );
      return;
    }
    motions.push({
      characterId: motion.characterId,
      motionName: motion.motionName,
      expressionName: motion.expressionName.length > 0 ? motion.expressionName : 'default',
      timingSyncValue: Math.max(0, motion.timingSyncValue),
    });
  });

  let voice: { characterId: number; voiceId: string; volume: number } | undefined;
  if (talk.voices.length > 1) {
    sink.warnings.push(`talkData[${talkIndex}]: ${talk.voices.length} voices; using the first.`);
  }
  const voiceEntry = talk.voices[0];
  if (voiceEntry) {
    if (voiceEntry.voiceId.length === 0) {
      sink.warnings.push(`talkData[${talkIndex}]: voice with empty voiceId ignored.`);
    } else {
      voice = {
        characterId: voiceEntry.characterId,
        voiceId: voiceEntry.voiceId,
        volume: clampVolume(voiceEntry.volume),
      };
    }
  }

  let inlineSound: InlineSound | undefined;
  if (talk.requirePlaySound === 1) {
    const sound = (sink.base.soundData ?? [])[talk.soundReferenceIdx];
    if (sound && sound.se.length > 0 && sound.seBundleName.length > 0) {
      inlineSound = {
        seBundleName: sound.seBundleName,
        se: sound.se,
        volume: clampVolume(sound.volume),
      };
    } else {
      sink.warnings.push(
        `talkData[${talkIndex}]: requirePlaySound references unusable soundData[${talk.soundReferenceIdx}] — ignored.`,
      );
    }
  }
  if (talk.requirePlayEffect === 1) {
    sink.warnings.push(
      `talkData[${talkIndex}]: requirePlayEffect has no IR representation — ignored.`,
    );
  }

  return {
    kind: 'say',
    id: sink.nextId(),
    speakerId,
    displayName,
    body: talk.body,
    lipSyncMode,
    motions,
    ...(voice ? { voice } : {}),
    closeWindow: talk.whenFinishCloseWindow === 1,
    hideWindowOnStart: talk.whenStartHideWindow === 1,
    ...(inlineSound ? { inlineSound } : {}),
    offscreen,
  };
}

// ---------------------------------------------------------------------------
// Main importer
// ---------------------------------------------------------------------------

/**
 * Import a native GBP scenario JSON (either `{ Base: {...} }` or flat JSON, or a
 * JSON string) into the locked `StoryScript` IR.
 *
 * The result is validated with `StoryScriptSchema`. Structurally invalid input
 * throws; non-fatal quirks (dangling snippet references, empty talk bodies,
 * unknown characters, …) are reported in `warnings` and skipped.
 */
export function importGbpScenario(
  rawJson: unknown,
  options: GbpImportOptions = {},
): GbpImportResult {
  const { base, unknownKeys } = parseScenarioSource(rawJson);
  const warnings: string[] = [];

  if (unknownKeys.length > 0) {
    warnings.push(`Ignored unexpected GBP Base keys: ${unknownKeys.join(', ')}.`);
  }
  const missingKeys = GBP_BASE_KEYS.filter((key) => !(key in base));
  if (missingKeys.length > 0) {
    warnings.push(
      `GBP Base is missing ${missingKeys.length}/${GBP_BASE_KEY_COUNT} verified keys (${missingKeys.join(', ')}); defaults applied.`,
    );
  }

  const language = options.language ?? 'cn';
  const snippets = base.snippets ?? [];
  const talkData = base.talkData ?? [];
  const layoutData = base.layoutData ?? [];
  const selectableData = base.selectableData ?? [];
  const specialEffectData = base.specialEffectData ?? [];
  const soundData = base.soundData ?? [];

  const appearCharacters = mapAppearCharacters(base, language, options, warnings);
  const bandIds = collectBandIds(appearCharacters);

  let beatSeq = 0;
  const sink: BeatSink = {
    base,
    warnings,
    nextId: () => `b${String(beatSeq++).padStart(3, '0')}`,
  };
  const beats: StoryBeat[] = [];

  if ((base.firstLayout ?? []).length > 0) {
    warnings.push('firstLayout is populated; imported before snippets (GBP keeps it empty).');
    for (const layout of base.firstLayout ?? []) {
      beats.push(buildLayoutBeat(sink, layout, false, 0));
    }
  }

  const visible = new Set<number>();
  const applyLayoutVisibility = (layout: GbpLayoutRaw): void => {
    if (layout.type === 1 || layout.type === 2) visible.add(layout.characterId);
    else if (layout.type === 3) visible.delete(layout.characterId);
  };

  snippets.forEach((snippet, index) => {
    const blocking = snippet.progressType === 1;
    const delay = snippet.delay;
    const ref = snippet.referenceIndex;

    if (snippet.isWaitForSkipMode !== 0) {
      warnings.push(
        `snippets[${index}]: isWaitForSkipMode=${snippet.isWaitForSkipMode} has no IR equivalent.`,
      );
    }

    switch (snippet.actionType) {
      case GBP_SNIPPET_ACTIONS.wait:
        beats.push({ kind: 'wait', id: sink.nextId(), durationSec: roundSec(delay) });
        break;

      case GBP_SNIPPET_ACTIONS.talk: {
        const talk = talkData[ref];
        if (!talk) {
          warnings.push(`snippets[${index}]: dangling talkData[${ref}] — skipped.`);
          break;
        }
        if (delay > 0) {
          beats.push({ kind: 'wait', id: sink.nextId(), durationSec: roundSec(delay) });
        }
        const speakerId = talk.talkCharacters[0]?.characterId ?? 0;
        const offscreen = speakerId > 0 && speakerId !== DUO_SPEAKER_ID && !visible.has(speakerId);
        const beat = buildSayBeat(sink, talk, ref, offscreen);
        if (beat) beats.push(beat);
        break;
      }

      case GBP_SNIPPET_ACTIONS.layout:
      case GBP_SNIPPET_ACTIONS.motion: {
        const layout = layoutData[ref];
        if (!layout) {
          warnings.push(`snippets[${index}]: dangling layoutData[${ref}] — skipped.`);
          break;
        }
        beats.push(buildLayoutBeat(sink, layout, blocking, delay));
        applyLayoutVisibility(layout);
        break;
      }

      case GBP_SNIPPET_ACTIONS.specialEffect: {
        const effect = specialEffectData[ref];
        if (!effect) {
          warnings.push(`snippets[${index}]: dangling specialEffectData[${ref}] — skipped.`);
          break;
        }
        if (!isGbpEffectType(effect.effectType)) {
          warnings.push(
            `snippets[${index}]: specialEffectData[${ref}] unsupported effectType ${String(effect.effectType)} — skipped.`,
          );
          break;
        }
        if (delay > 0) {
          beats.push({ kind: 'wait', id: sink.nextId(), durationSec: roundSec(delay) });
        }
        beats.push(buildEffectBeat(sink, effect, blocking));
        break;
      }

      case GBP_SNIPPET_ACTIONS.sound: {
        const sound = soundData[ref];
        if (!sound) {
          warnings.push(`snippets[${index}]: dangling soundData[${ref}] — skipped.`);
          break;
        }
        if (delay > 0) {
          beats.push({ kind: 'wait', id: sink.nextId(), durationSec: roundSec(delay) });
        }
        const soundBeats = buildSoundBeats(sink, sound, blocking);
        if (soundBeats.length === 0) {
          warnings.push(`soundData[${ref}]: neither bgm nor se is set — skipped.`);
        }
        beats.push(...soundBeats);
        break;
      }

      case GBP_SNIPPET_ACTIONS.selectable: {
        if (!selectableData[ref]) {
          warnings.push(
            `snippets[${index}]: dangling selectableData[${ref}] (empty selectableData) — skipped.`,
          );
          break;
        }
        warnings.push(
          `snippets[${index}]: selectableData[${ref}] has no IR choice mapping — skipped.`,
        );
        break;
      }

      default:
        warnings.push(`snippets[${index}]: unknown actionType ${snippet.actionType} — skipped.`);
        break;
    }
  });

  if (beats.length === 0) {
    warnings.push('Scenario produced no beats; inserted a 0.5s wait placeholder.');
    beats.push({ kind: 'wait', id: sink.nextId(), durationSec: 0.5 });
  }

  const scenarioSceneId = (base.scenarioSceneId ?? '').trim();
  const sceneName = (base.m_Name ?? '').trim();
  const id =
    firstNonEmpty(options.id, scenarioSceneId, sceneName, 'gbp-scenario') ?? 'gbp-scenario';
  const title =
    firstNonEmpty(options.title, sceneName, scenarioSceneId, 'GBP Scenario') ?? 'GBP Scenario';

  let bgId = (base.firstBackground ?? '').trim();
  if (bgId.length === 0) {
    warnings.push(`firstBackground is empty; using fallback "${FALLBACK_BG_ID}".`);
    bgId = FALLBACK_BG_ID;
  }
  let bgBundle = (base.firstBackgroundBundleName ?? '').trim();
  if (bgBundle.length === 0) {
    warnings.push(`firstBackgroundBundleName is empty; using fallback "${FALLBACK_BG_BUNDLE}".`);
    bgBundle = FALLBACK_BG_BUNDLE;
  }
  const firstBgm = base.firstBgm ?? '';
  const bgm = firstBgm.length === 0 ? null : gbpBgmToIr(firstBgm);

  const story = StoryScriptSchema.parse({
    format: STORY_SCRIPT_FORMAT,
    id,
    title,
    language,
    meta: {
      bandIds,
      era: options.era ?? 'modern_s3',
      source: 'gbp_import',
      ...(scenarioSceneId.length > 0 ? { scenarioSceneId } : {}),
      storyType: base.storyType ?? 0,
      allowEnsembleWide: false,
    },
    appearCharacters,
    initial: {
      bgId,
      bgBundle,
      bgm,
      bgmVolume: 1,
    },
    beats,
  });

  return { story, warnings };
}

/**
 * Reverse-export a `StoryScript` IR back into the 19-key GBP scenario `{ Base }`
 * structure (maps `bgm: null` -> `"00_Muon"`, `say` -> `talkData`, `layout` ->
 * `layoutData`, `effect`/`telop` -> `specialEffectData`, `sound` -> `soundData`).
 */
export function exportGbpScenario(story: StoryScript): { Base: Record<string, unknown> } {
  const snippets: Array<Record<string, unknown>> = [];
  const talkData: Array<Record<string, unknown>> = [];
  const selectableData: Array<Record<string, unknown>> = [];
  const layoutData: Array<Record<string, unknown>> = [];
  const specialEffectData: Array<Record<string, unknown>> = [];
  const soundData: Array<Record<string, unknown>> = [];
  const needBundleSet = new Set<string>();
  const soundBundleSet = new Set<string>();

  if (story.initial.bgBundle.trim().length > 0) needBundleSet.add(story.initial.bgBundle.trim());
  if (story.initial.bgm !== null && story.initial.bgm.trim().length > 0) {
    soundBundleSet.add(`sound/scenario/bgm/${story.initial.bgm.trim().toLowerCase()}`);
  }

  for (const beat of story.beats) {
    switch (beat.kind) {
      case 'wait':
        snippets.push({
          actionType: 0,
          progressType: 1,
          referenceIndex: 0,
          delay: beat.durationSec,
          isWaitForSkipMode: 0,
        });
        break;
      case 'say': {
        let inlineSoundIdx = -1;
        if (beat.inlineSound !== undefined) {
          inlineSoundIdx = soundData.length;
          soundBundleSet.add(beat.inlineSound.seBundleName);
          soundData.push({
            bgm: '',
            seBundleName: beat.inlineSound.seBundleName,
            se: beat.inlineSound.se,
            volume: beat.inlineSound.volume,
            duration: 0,
          });
        }
        const talkCharacters =
          beat.motions.length > 0
            ? beat.motions.map((m) => ({ characterId: m.characterId }))
            : beat.speakerId > 0 && beat.speakerId !== DUO_SPEAKER_ID
              ? [{ characterId: beat.speakerId }]
              : [];
        const motions = beat.motions.map((m) => ({
          characterId: m.characterId,
          motionName: m.motionName,
          expressionName: m.expressionName,
          timingSyncValue: m.timingSyncValue,
        }));
        const voices =
          beat.voice === undefined
            ? []
            : [
                {
                  characterId: beat.voice.characterId,
                  voiceId: beat.voice.voiceId,
                  volume: beat.voice.volume,
                },
              ];
        const ref = talkData.length;
        talkData.push({
          talkCharacters,
          windowDisplayName: beat.displayName,
          body: beat.body,
          lipSyncMode: beat.lipSyncMode,
          motions,
          voices,
          whenFinishCloseWindow: beat.closeWindow ? 1 : 0,
          whenStartHideWindow: beat.hideWindowOnStart ? 1 : 0,
          requirePlaySound: inlineSoundIdx >= 0 ? 1 : 0,
          requirePlayEffect: 0,
          soundDataIndex: inlineSoundIdx >= 0 ? inlineSoundIdx : 0,
        });
        snippets.push({
          actionType: 1,
          progressType: 1,
          referenceIndex: ref,
          delay: 0,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'layout': {
        const ref = layoutData.length;
        layoutData.push({
          type: beat.layoutType,
          sideFrom: beat.sideFrom,
          sideFromOffsetX: beat.sideFromOffsetX,
          sideTo: beat.sideTo,
          sideToOffsetX: beat.sideToOffsetX,
          depthType: beat.depthType,
          characterId: beat.characterId,
          costumeType: beat.costumeType ?? '',
          motionName: beat.motionName ?? '',
          expressionName: beat.expressionName ?? '',
          moveSpeedType: beat.moveSpeedType,
        });
        snippets.push({
          actionType: beat.layoutType === 0 ? 4 : 2,
          progressType: beat.blocking ? 1 : 0,
          referenceIndex: ref,
          delay: beat.delaySec,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'effect': {
        const ref = specialEffectData.length;
        if (beat.effectType === 7 && beat.stringVal.trim().length > 0) {
          needBundleSet.add(beat.stringVal.trim());
        }
        specialEffectData.push({
          effectType: beat.effectType,
          stringVal: beat.stringVal,
          stringValSub: beat.stringValSub,
          duration: beat.durationSec,
          animationTriggerName: beat.animationTriggerName,
        });
        snippets.push({
          actionType: 6,
          progressType: beat.blocking ? 1 : 0,
          referenceIndex: ref,
          delay: 0,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'telop': {
        const ref = specialEffectData.length;
        specialEffectData.push({
          effectType: 8,
          stringVal: beat.subtext ? `${beat.text}\n${beat.subtext}` : beat.text,
          stringValSub: '',
          duration: beat.durationSec,
          animationTriggerName: '',
        });
        snippets.push({
          actionType: 6,
          progressType: 0,
          referenceIndex: ref,
          delay: 0,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'sound': {
        const ref = soundData.length;
        if (beat.channel === 'bgm') {
          const bgmName = beat.bgm === null ? SILENCE_BGM : beat.bgm;
          if (beat.bgm !== null && beat.bgm.trim().length > 0) {
            soundBundleSet.add(`sound/scenario/bgm/${beat.bgm.trim().toLowerCase()}`);
          }
          soundData.push({
            bgm: bgmName,
            seBundleName: '',
            se: '',
            volume: beat.volume,
            duration: beat.durationSec,
          });
        } else {
          if (beat.seBundleName) soundBundleSet.add(beat.seBundleName);
          soundData.push({
            bgm: '',
            seBundleName: beat.seBundleName ?? '',
            se: beat.se ?? '',
            volume: beat.volume,
            duration: beat.durationSec,
          });
        }
        snippets.push({
          actionType: 7,
          progressType: beat.blocking ? 1 : 0,
          referenceIndex: ref,
          delay: 0,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'choice': {
        const ref = selectableData.length;
        selectableData.push({
          choices: beat.options.map((opt) => opt.label),
          selectedIndex: beat.selectedIndex,
        });
        snippets.push({
          actionType: 3,
          progressType: 1,
          referenceIndex: ref,
          delay: 0,
          isWaitForSkipMode: 0,
        });
        break;
      }
      case 'titleCard':
      case 'emotionIcon':
      case 'camera':
        // No native GBP snippet equivalent — intentionally skipped during export.
        break;
    }
  }

  return {
    Base: {
      m_GameObject: { m_FileID: 0, m_PathID: 0 },
      m_Enabled: 1,
      m_Script: { m_FileID: 1, m_PathID: 0 },
      m_Name: story.title,
      scenarioSceneId: story.meta.scenarioSceneId ?? story.id,
      storyType: story.meta.storyType,
      appearCharacters: story.appearCharacters.map((c) => ({
        characterId: c.characterId,
        costumeType: c.costumeType,
      })),
      firstLayout: [],
      firstBgm: story.initial.bgm === null ? SILENCE_BGM : story.initial.bgm,
      firstBackground: story.initial.bgId,
      firstBackgroundBundleName: story.initial.bgBundle,
      snippets,
      talkData,
      selectableData,
      layoutData,
      specialEffectData,
      soundData,
      needBundleNames: [...needBundleSet],
      includeSoundDataBundleNames: [...soundBundleSet],
    },
  };
}
