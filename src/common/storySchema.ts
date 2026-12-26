/**
 * `StoryScript` IR — Phase 0 locked contract (Zod v4).
 *
 * The IR is the single source of truth shared by the AI harness, the native GBP
 * importer/exporter, the linter, the renderer timeline player and the host
 * export pipeline. Format version: `bandori.story-script/1`.
 */
import { z } from 'zod';
import { HexColorSchema } from './assetSchema.js';

export { HexColorSchema };

// ---------------------------------------------------------------------------
// Format constants & sentinels
// ---------------------------------------------------------------------------

/** Locked IR format version literal. */
export const STORY_SCRIPT_FORMAT = 'bandori.story-script/1' as const;

/**
 * GBP silence sentinel. In the IR `bgm: null` means "stop / fade out BGM";
 * the native GBP importer maps `"00_Muon"` → `null` (preserving `fadeOutSec`)
 * and the exporter emits `"00_Muon"` again.
 */
export const SILENCE_BGM = '00_Muon' as const;

/**
 * Joint 2-character reaction speaker (`windowDisplayName: "A・B"`, `motions[]`
 * carries entries for both actors).
 */
export const DUO_SPEAKER_ID = 900000 as const;

/**
 * Unnamed NPC (`"担任"`) or 3–4 character chorus (`"燈・愛音・そよ"` / `"一同"`).
 */
export const NPC_OR_CHORUS_ID = 0 as const;

// ---------------------------------------------------------------------------
// Enums: stage slots, lip-sync modes, camera
// ---------------------------------------------------------------------------

export const STAGE_SLOT_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

/** 0 = LeftOutside, 1 = FarLeft, 2 = LeftEdge, 3 = Left, 4 = Center, 5 = FarRight, 6 = RightEdge, 7 = Right, 8 = RightOutside. */
export type StageSlot = (typeof STAGE_SLOT_VALUES)[number];

export const StageSlot = {
  LeftOutside: 0,
  FarLeft: 1,
  LeftEdge: 2,
  Left: 3,
  Center: 4,
  FarRight: 5,
  RightEdge: 6,
  Right: 7,
  RightOutside: 8,
} as const satisfies Record<string, StageSlot>;

export const STAGE_SLOT_NAMES: Record<StageSlot, string> = {
  0: 'LeftOutside',
  1: 'FarLeft',
  2: 'LeftEdge',
  3: 'Left',
  4: 'Center',
  5: 'FarRight',
  6: 'RightEdge',
  7: 'Right',
  8: 'RightOutside',
};

/** Slots GBP actually uses (`3` Left, `4` Center, `7` Right); 1/5/8 are BandoriTheater extensions. */
export const GBP_PRIMARY_STAGE_SLOTS = [3, 4, 7] as const;

/** `ev346` trio widening offsets in logical 1280×720 px (`slot 3: -95`, `slot 4: 0`, `slot 7: +95`). */
export const EV346_SLOT_OFFSETS: Readonly<Partial<Record<StageSlot, number>>> = {
  3: -95,
  4: 0,
  7: 95,
};

export const StageSlotSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
]);

/** `0` = unvoiced / narration (mouth closed), `1` = normal speech, `2` = internal monologue (voice plays, mouth stays closed). */
export const LIP_SYNC_MODES = [0, 1, 2] as const;
export type LipSyncMode = (typeof LIP_SYNC_MODES)[number];

export const LipSyncMode = {
  None: 0,
  Voice: 1,
  Monologue: 2,
} as const satisfies Record<string, LipSyncMode>;

export const LipSyncModeSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);

/** Camera distance presets: full 0 (1.0x) … macro 6 (6.0x). */
export const CameraDistance = {
  full: 0,
  near: 1,
  middle: 2,
  far: 3,
  close: 4,
  'very-close': 5,
  macro: 6,
} as const;

export type CameraDistanceName = keyof typeof CameraDistance;
export type CameraDistance = (typeof CameraDistance)[keyof typeof CameraDistance];

export const CAMERA_DISTANCE_VALUES = [0, 1, 2, 3, 4, 5, 6] as const;

export const CAMERA_DISTANCE_NAMES: Record<CameraDistance, CameraDistanceName> = {
  0: 'full',
  1: 'near',
  2: 'middle',
  3: 'far',
  4: 'close',
  5: 'very-close',
  6: 'macro',
};

/** Zoom multiplier applied at each camera distance preset. */
export const CAMERA_DISTANCE_ZOOM: Record<CameraDistance, number> = {
  0: 1.0,
  1: 1.2,
  2: 1.4,
  3: 1.8,
  4: 2.8,
  5: 4.0,
  6: 6.0,
};

export const CameraDistanceSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);

export const CAMERA_COMMANDS = ['Focus', 'Zoom', 'PanV2', 'Track', 'Shake', 'Dolly'] as const;
export type CameraCommand = (typeof CAMERA_COMMANDS)[number];
export const CameraCommandSchema = z.enum(CAMERA_COMMANDS);

export const CAMERA_EASES = [
  'OutQuad',
  'OutSine',
  'Linear',
  'OutQuint',
  'InOutSine',
  'InOutQuad',
] as const;
export type EaseName = (typeof CAMERA_EASES)[number];
export const EaseNameSchema = z.enum(CAMERA_EASES);

/** Zoom multiplier → camera distance index (closest preset that covers `zoom`). */
export function cameraDistanceForZoom(zoom: number): CameraDistance {
  let best: CameraDistance = 0;
  for (const distance of CAMERA_DISTANCE_VALUES) {
    if (CAMERA_DISTANCE_ZOOM[distance] <= zoom) best = distance;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Smooth camera transition durations (NotesTheater-derived, calibrated 16:9)
// ---------------------------------------------------------------------------

export const CAMERA_DURATIONS = {
  /** Stage position change camera follow. */
  FOCUS_MOVE: 0.5,
  /** Zoom / push in (e.g. middle → close). */
  FOCUS_PUSH: 0.35,
  /** Pull back (e.g. close → middle / near). */
  FOCUS_RETURN: 0.55,
  /** Same-distance lateral pan (wide / medium). */
  FOCUS_PAN: 0.5,
  /** Same-distance lateral cut-pan (close / very-close / macro). */
  FOCUS_CLOSE_PAN: 0.4,
  /** Standalone Track move fallback. */
  TRACK_DEFAULT: 0.5,
  /** Dolly default (fixes the missing `.default(500)`). */
  DOLLY_DEFAULT: 0.5,
  /** Deterministic UnityRandom/Mulberry32 shake. */
  SHAKE_DEFAULT: 0.5,
} as const;

export const FOCUS_MOVE = CAMERA_DURATIONS.FOCUS_MOVE;
export const FOCUS_PUSH = CAMERA_DURATIONS.FOCUS_PUSH;
export const FOCUS_RETURN = CAMERA_DURATIONS.FOCUS_RETURN;
export const FOCUS_PAN = CAMERA_DURATIONS.FOCUS_PAN;
export const FOCUS_CLOSE_PAN = CAMERA_DURATIONS.FOCUS_CLOSE_PAN;
export const TRACK_DEFAULT = CAMERA_DURATIONS.TRACK_DEFAULT;
export const DOLLY_DEFAULT = CAMERA_DURATIONS.DOLLY_DEFAULT;
export const SHAKE_DEFAULT = CAMERA_DURATIONS.SHAKE_DEFAULT;

/** Default durations for additive director beats. */
export const TITLE_CARD_DEFAULT_SEC = 2.5;
export const TELOP_DEFAULT_SEC = 2.4;
export const EMOTION_ICON_DEFAULT_SEC = 1.0;
export const CHOICE_HOLD_DEFAULT_SEC = 1.2;
export const CHOICE_ENTER_DEFAULT_MS = 350;

const roundMillis = (seconds: number): number => Math.round(seconds * 1000) / 1000;

/**
 * Resolve a camera transition duration.
 *
 * - `undefined` → the automatic fallback duration (auto-duration path)
 * - explicit `0` → hard cut, preserved verbatim (NEVER substituted)
 * - negative / NaN → `0`; non-finite → fallback
 * - rounded to millisecond precision
 */
export function normalizeDuration(durationSec: number | undefined, fallbackSec = 0): number {
  if (durationSec === undefined || Number.isNaN(durationSec)) {
    return Math.max(0, roundMillis(fallbackSec));
  }
  if (!Number.isFinite(durationSec)) return Math.max(0, roundMillis(fallbackSec));
  return Math.max(0, roundMillis(durationSec));
}

/** True when the caller explicitly asked for a hard cut (`durationSec === 0`). */
export function isHardCut(durationSec: number | undefined): boolean {
  return durationSec === 0;
}

/**
 * Default easing selection: keep an explicit ease; otherwise `Linear` for long
 * moves (`>= 4.0 s`), `OutSine` for `Zoom`/`PanV2` at `>= 0.8 s`, else `OutQuad`.
 */
export function easeFor(
  command: CameraCommand,
  durationSec: number,
  explicit?: EaseName,
): EaseName {
  if (explicit !== undefined) return explicit;
  if (durationSec >= 4.0) return 'Linear';
  if ((command === 'Zoom' || command === 'PanV2') && durationSec >= 0.8) return 'OutSine';
  return 'OutQuad';
}

// ---------------------------------------------------------------------------
// All 16 official GBP `specialEffectData` types
// ---------------------------------------------------------------------------

export const GBP_EFFECT_TYPES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] as const;

export type GbpEffectType = (typeof GBP_EFFECT_TYPES)[number];

export type GbpEffectKind =
  | 'blackIn'
  | 'blackOut'
  | 'whiteIn'
  | 'whiteOut'
  | 'shakeScreen'
  | 'shakeWindow'
  | 'changeBackground'
  | 'telop'
  | 'flashbackIn'
  | 'flashbackOut'
  | 'reserved11'
  | 'transitionClear'
  | 'transitionReset'
  | 'sceneOverlayReset'
  | 'startEffectPrefab'
  | 'stopEffectPrefab';

export interface GbpEffectTypeInfo {
  readonly effectType: GbpEffectType;
  readonly kind: GbpEffectKind;
  readonly defaultDurationSec: number;
  readonly usesStringVal: boolean;
  readonly usesStringValSub: boolean;
  readonly usesAnimationTrigger: boolean;
  readonly description: string;
}

/** MyGO!!!!! mood fades use `1.5 s` instead of the classic `0.5 s` default. */
export const GBP_EFFECT_MYGO_MOOD_FADE_SEC = 1.5;

export const GBP_EFFECT_TYPE_INFO: Record<GbpEffectType, GbpEffectTypeInfo> = {
  1: {
    effectType: 1,
    kind: 'blackIn',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Fade in from black',
  },
  2: {
    effectType: 2,
    kind: 'blackOut',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Fade out to black',
  },
  3: {
    effectType: 3,
    kind: 'whiteIn',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Fade in from white',
  },
  4: {
    effectType: 4,
    kind: 'whiteOut',
    defaultDurationSec: 1.0,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Fade out to white',
  },
  5: {
    effectType: 5,
    kind: 'shakeScreen',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Full-stage collision / impact bump',
  },
  6: {
    effectType: 6,
    kind: 'shakeWindow',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Dialogue window shock shake',
  },
  7: {
    effectType: 7,
    kind: 'changeBackground',
    defaultDurationSec: 0,
    usesStringVal: true,
    usesStringValSub: true,
    usesAnimationTrigger: false,
    description: 'Swap scene background (`stringVal` = bundle, `stringValSub` = bgId)',
  },
  8: {
    effectType: 8,
    kind: 'telop',
    defaultDurationSec: 2.4,
    usesStringVal: true,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'GBP location / time banner',
  },
  9: {
    effectType: 9,
    kind: 'flashbackIn',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Sepia / monochrome vignette reminiscence frame on',
  },
  10: {
    effectType: 10,
    kind: 'flashbackOut',
    defaultDurationSec: 0.5,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Reminiscence frame off',
  },
  11: {
    effectType: 11,
    kind: 'reserved11',
    defaultDurationSec: 0,
    usesStringVal: true,
    usesStringValSub: true,
    usesAnimationTrigger: true,
    description: 'Unused in the 26-episode corpus; raw fields preserved on GBP round-trip',
  },
  12: {
    effectType: 12,
    kind: 'transitionClear',
    defaultDurationSec: 0,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Observed post-BlackOut clear cue (band_mygo_041)',
  },
  13: {
    effectType: 13,
    kind: 'transitionReset',
    defaultDurationSec: 0,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Observed post-BlackOut state reset (ev307)',
  },
  14: {
    effectType: 14,
    kind: 'sceneOverlayReset',
    defaultDurationSec: 0,
    usesStringVal: false,
    usesStringValSub: false,
    usesAnimationTrigger: false,
    description: 'Observed async overlay / dimmer reset (pt=0)',
  },
  15: {
    effectType: 15,
    kind: 'startEffectPrefab',
    defaultDurationSec: 0,
    usesStringVal: true,
    usesStringValSub: true,
    usesAnimationTrigger: true,
    description: 'Starts a prefab overlay (reminiscence_frame02, lyrics_*, bgchange_*, snow01, …)',
  },
  16: {
    effectType: 16,
    kind: 'stopEffectPrefab',
    defaultDurationSec: 0,
    usesStringVal: true,
    usesStringValSub: true,
    usesAnimationTrigger: true,
    description: 'Stops / exits a prefab overlay',
  },
};

export const GBP_EFFECT_DEFAULT_DURATION: Record<GbpEffectType, number> = Object.fromEntries(
  GBP_EFFECT_TYPES.map((effectType) => [
    effectType,
    GBP_EFFECT_TYPE_INFO[effectType].defaultDurationSec,
  ]),
) as Record<GbpEffectType, number>;

export function gbpEffectKind(effectType: GbpEffectType): GbpEffectKind {
  return GBP_EFFECT_TYPE_INFO[effectType].kind;
}

export function gbpEffectDefaultDuration(effectType: GbpEffectType): number {
  return GBP_EFFECT_DEFAULT_DURATION[effectType];
}

export const GbpEffectTypeSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
  z.literal(9),
  z.literal(10),
  z.literal(11),
  z.literal(12),
  z.literal(13),
  z.literal(14),
  z.literal(15),
  z.literal(16),
]);

// ---------------------------------------------------------------------------
// Reusable leaf schemas
// ---------------------------------------------------------------------------

/** Shared `#rrggbb` hex color schema (single definition in `assetSchema.ts`). */
const BeatIdSchema = z.string().min(1);
const CharacterIdSchema = z.number().int().min(1);
const SpeakerIdSchema = z.number().int().min(0);

export const MotionCueSchema = z.object({
  characterId: CharacterIdSchema,
  /** GBP allows `""` (no motion). */
  motionName: z.string().default(''),
  expressionName: z.string().min(1).default('default'),
  timingSyncValue: z.number().int().min(0).default(0),
  delaySec: z.number().min(0).optional(),
});
export type MotionCue = z.infer<typeof MotionCueSchema>;

export const VoiceCueSchema = z.object({
  characterId: z.number().int().min(0),
  voiceId: z.string().min(1),
  volume: z.number().min(0).max(1).default(1),
  textOverride: z.string().optional(),
  emotion: z.string().optional(),
  ttsCaption: z.string().optional(),
  ttsSpeed: z.number().min(0.5).max(2).optional(),
  ttsSpecialScene: z.boolean().optional(),
});
export type VoiceCue = z.infer<typeof VoiceCueSchema>;

export const InlineSoundSchema = z.object({
  seBundleName: z.string().min(1),
  se: z.string().min(1),
  volume: z.number().min(0).max(1).default(1),
});
export type InlineSound = z.infer<typeof InlineSoundSchema>;

export const ChoiceOptionSchema = z.object({
  label: z.string().min(1),
  targetBeatId: z.string().min(1).optional(),
});
export type ChoiceOption = z.infer<typeof ChoiceOptionSchema>;

// ---------------------------------------------------------------------------
// Story beats (discriminated union on `kind`)
// ---------------------------------------------------------------------------

export const SayBeatSchema = z.object({
  kind: z.literal('say'),
  id: BeatIdSchema,
  /** `0` = NPC / chorus, `900000` = duo joint reaction, otherwise a character id. */
  speakerId: SpeakerIdSchema,
  displayName: z.string().min(1),
  body: z.string().min(1),
  lipSyncMode: LipSyncModeSchema.default(1),
  motions: z.array(MotionCueSchema).default([]),
  voice: VoiceCueSchema.optional(),
  closeWindow: z.boolean().default(false),
  hideWindowOnStart: z.boolean().default(false),
  inlineSound: InlineSoundSchema.optional(),
  offscreen: z.boolean().default(false),
  waitAfterSec: z.number().min(0).optional(),
});
export type SayBeat = z.infer<typeof SayBeatSchema>;

/** `0` = motion, `1` = move (slide), `2` = appear, `3` = hide. */
export const LAYOUT_TYPES = [0, 1, 2, 3] as const;
export type LayoutType = (typeof LAYOUT_TYPES)[number];
export const LayoutTypeSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);

export const MOVE_SPEED_TYPES = [0, 1, 2] as const;
export type MoveSpeedType = (typeof MOVE_SPEED_TYPES)[number];
export const MoveSpeedTypeSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);

export const DepthTypeSchema = z.union([z.literal(0), z.literal(1)]);

export const LayoutBeatSchema = z.object({
  kind: z.literal('layout'),
  id: BeatIdSchema,
  layoutType: LayoutTypeSchema,
  characterId: CharacterIdSchema,
  costumeType: z.string().min(1).optional(),
  sideFrom: StageSlotSchema.default(3),
  sideTo: StageSlotSchema.default(4),
  sideFromOffsetX: z.number().default(0),
  sideToOffsetX: z.number().default(0),
  depthType: DepthTypeSchema.default(0),
  moveSpeedType: MoveSpeedTypeSchema.default(0),
  motionName: z.string().optional(),
  expressionName: z.string().optional(),
  delaySec: z.number().min(0).default(0),
  blocking: z.boolean().default(false),
});
export type LayoutBeat = z.infer<typeof LayoutBeatSchema>;

export const WaitBeatSchema = z.object({
  kind: z.literal('wait'),
  id: BeatIdSchema,
  durationSec: z.number().min(0),
});
export type WaitBeat = z.infer<typeof WaitBeatSchema>;

export const EffectBeatSchema = z.object({
  kind: z.literal('effect'),
  id: BeatIdSchema,
  effectType: GbpEffectTypeSchema,
  stringVal: z.string().default(''),
  stringValSub: z.string().default(''),
  animationTriggerName: z.string().default(''),
  durationSec: z.number().min(0).default(0),
  blocking: z.boolean().default(false),
});
export type EffectBeat = z.infer<typeof EffectBeatSchema>;

export const SOUND_CHANNELS = ['bgm', 'se'] as const;
export type SoundChannel = (typeof SOUND_CHANNELS)[number];

export const SoundBeatSchema = z.object({
  kind: z.literal('sound'),
  id: BeatIdSchema,
  channel: z.enum(SOUND_CHANNELS),
  /** `null` == silence (`"00_Muon"` in native GBP). */
  bgm: z.string().min(1).nullable().default(null),
  seBundleName: z.string().min(1).optional(),
  se: z.string().min(1).optional(),
  volume: z.number().min(0).max(1).default(1),
  durationSec: z.number().min(0).default(0),
  blocking: z.boolean().default(false),
});
export type SoundBeat = z.infer<typeof SoundBeatSchema>;

export const TITLE_CARD_STYLES = ['band', 'chapter', 'black'] as const;
export type TitleCardStyle = (typeof TITLE_CARD_STYLES)[number];

export const TitleCardBeatSchema = z.object({
  kind: z.literal('titleCard'),
  id: BeatIdSchema,
  title: z.string().min(1),
  subtitle: z.string().optional(),
  durationSec: z.number().min(0).default(TITLE_CARD_DEFAULT_SEC),
  themeColor: HexColorSchema.optional(),
  style: z.enum(TITLE_CARD_STYLES).default('band'),
});
export type TitleCardBeat = z.infer<typeof TitleCardBeatSchema>;

export const TELOP_POSITIONS = ['top-left', 'center'] as const;
export type TelopPosition = (typeof TELOP_POSITIONS)[number];

export const TelopBeatSchema = z.object({
  kind: z.literal('telop'),
  id: BeatIdSchema,
  text: z.string().min(1),
  subtext: z.string().optional(),
  durationSec: z.number().min(0).default(TELOP_DEFAULT_SEC),
  position: z.enum(TELOP_POSITIONS).default('top-left'),
});
export type TelopBeat = z.infer<typeof TelopBeatSchema>;

export const ChoiceBeatSchema = z.object({
  kind: z.literal('choice'),
  id: BeatIdSchema,
  options: z.array(ChoiceOptionSchema).min(1),
  /** Auto-picked in headless video export. */
  selectedIndex: z.number().int().min(0).default(0),
  holdSec: z.number().min(0).default(CHOICE_HOLD_DEFAULT_SEC),
  enterMs: z.number().int().min(0).default(CHOICE_ENTER_DEFAULT_MS),
});
export type ChoiceBeat = z.infer<typeof ChoiceBeatSchema>;

export const EMOTION_ICONS = [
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
] as const;
export type EmotionIcon = (typeof EMOTION_ICONS)[number];
export const EmotionIconSchema = z.enum(EMOTION_ICONS);

export const EmotionIconBeatSchema = z.object({
  kind: z.literal('emotionIcon'),
  id: BeatIdSchema,
  characterId: CharacterIdSchema,
  icon: EmotionIconSchema,
  durationSec: z.number().min(0).default(EMOTION_ICON_DEFAULT_SEC),
  offsetX: z.number().optional(),
  offsetY: z.number().optional(),
});
export type EmotionIconBeat = z.infer<typeof EmotionIconBeatSchema>;

export const CameraBeatSchema = z.object({
  kind: z.literal('camera'),
  id: BeatIdSchema,
  command: CameraCommandSchema,
  targetCharacterId: CharacterIdSchema.optional(),
  targetSlot: StageSlotSchema.optional(),
  distance: CameraDistanceSchema.optional(),
  zoomMul: z.number().positive().optional(),
  panX: z.number().optional(),
  panAngleDeg: z.number().optional(),
  trackX: z.number().optional(),
  dollyStrength: z.number().optional(),
  shakeStrength: z.number().min(0).optional(),
  /** `undefined` = auto duration, explicit `0` = hard cut (never substituted). */
  durationSec: z.number().min(0).optional(),
  ease: EaseNameSchema.optional(),
  noWait: z.boolean().default(false),
  sharpBg: z.boolean().default(false),
});
export type CameraBeat = z.infer<typeof CameraBeatSchema>;

export const STORY_BEAT_KINDS = [
  'say',
  'layout',
  'wait',
  'effect',
  'sound',
  'titleCard',
  'telop',
  'choice',
  'emotionIcon',
  'camera',
] as const;
export type StoryBeatKind = (typeof STORY_BEAT_KINDS)[number];

export const StoryBeatSchema = z.discriminatedUnion('kind', [
  SayBeatSchema,
  LayoutBeatSchema,
  WaitBeatSchema,
  EffectBeatSchema,
  SoundBeatSchema,
  TitleCardBeatSchema,
  TelopBeatSchema,
  ChoiceBeatSchema,
  EmotionIconBeatSchema,
  CameraBeatSchema,
]);
export type StoryBeat = z.infer<typeof StoryBeatSchema>;

// ---------------------------------------------------------------------------
// StoryScript document
// ---------------------------------------------------------------------------

export const StoryMetaSchema = z.object({
  bandIds: z.array(z.number().int()).default([]),
  era: z.enum(['classic', 'modern_s3', '2026', 'custom']).default('modern_s3'),
  source: z.enum(['ai', 'gbp_import', 'manual']).default('ai'),
  scenarioSceneId: z.string().optional(),
  storyType: z.number().int().default(0),
  targetDurationSec: z.number().positive().optional(),
  allowEnsembleWide: z.boolean().default(false),
  createdAt: z.string().optional(),
  prompt: z.string().optional(),
});
export type StoryMeta = z.infer<typeof StoryMetaSchema>;

export const AppearCharacterSchema = z.object({
  characterId: CharacterIdSchema,
  /** e.g. `"036_casual-2023"`, `"341_school_winter-2023"`. */
  costumeType: z.string().min(1),
  displayName: z.string().optional(),
  bandId: z.number().int().optional(),
  accentColor: HexColorSchema.optional(),
});
export type AppearCharacter = z.infer<typeof AppearCharacterSchema>;

export const StoryInitialSchema = z.object({
  /** e.g. `"bg01000"`. */
  bgId: z.string().min(1),
  /** e.g. `"bg/scenario100"`. */
  bgBundle: z.string().min(1),
  /** `null` == silence / `"00_Muon"`. */
  bgm: z.string().min(1).nullable().default(null),
  bgmVolume: z.number().min(0).max(1).default(1),
});
export type StoryInitial = z.infer<typeof StoryInitialSchema>;

export const StoryScriptSchema = z
  .object({
    format: z.literal(STORY_SCRIPT_FORMAT),
    id: z.string().min(1),
    title: z.string().min(1),
    language: z.enum(['cn', 'jp', 'en']).default('cn'),
    meta: StoryMetaSchema,
    appearCharacters: z.array(AppearCharacterSchema),
    initial: StoryInitialSchema,
    beats: z.array(StoryBeatSchema).min(1),
  })
  .superRefine((story, ctx) => {
    const beatIds = new Set<string>();
    story.beats.forEach((beat, index) => {
      if (beatIds.has(beat.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate beat id "${beat.id}"`,
          path: ['beats', index, 'id'],
        });
      }
      beatIds.add(beat.id);
    });

    story.beats.forEach((beat, index) => {
      if (beat.kind !== 'choice') return;
      if (beat.selectedIndex >= beat.options.length) {
        ctx.addIssue({
          code: 'custom',
          message: `selectedIndex ${beat.selectedIndex} is out of range for ${beat.options.length} option(s)`,
          path: ['beats', index, 'selectedIndex'],
        });
      }
      beat.options.forEach((option, optionIndex) => {
        if (option.targetBeatId !== undefined && !beatIds.has(option.targetBeatId)) {
          ctx.addIssue({
            code: 'custom',
            message: `choice option targetBeatId "${option.targetBeatId}" does not match any beat id`,
            path: ['beats', index, 'options', optionIndex, 'targetBeatId'],
          });
        }
      });
    });
  });

export type StoryScript = z.infer<typeof StoryScriptSchema>;
export type StoryScriptInput = z.input<typeof StoryScriptSchema>;

/** Parse + validate a `StoryScript` document (throws `ZodError` on failure). */
export function parseStoryScript(input: unknown): StoryScript {
  return StoryScriptSchema.parse(input);
}

// ---------------------------------------------------------------------------
// Small IR helpers
// ---------------------------------------------------------------------------

/** True when a BGM reference means silence (`null`, `"00_Muon"` or `"00_muon"`). */
export function isSilenceBgm(bgm: string | null | undefined): boolean {
  if (bgm === null || bgm === undefined) return true;
  return bgm.toLowerCase() === SILENCE_BGM.toLowerCase();
}

/** Native GBP `bgm` string → IR value (`"00_Muon"` → `null`). */
export function gbpBgmToIr(bgm: string): string | null {
  return isSilenceBgm(bgm) ? null : bgm;
}

/** IR value → native GBP `bgm` string (`null` → `"00_Muon"`). */
export function irBgmToGbp(bgm: string | null): string {
  return bgm === null ? SILENCE_BGM : bgm;
}

export function isDuoSpeaker(speakerId: number): boolean {
  return speakerId === DUO_SPEAKER_ID;
}

export function isNpcOrChorusSpeaker(speakerId: number): boolean {
  return speakerId === NPC_OR_CHORUS_ID;
}
