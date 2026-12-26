/**
 * Pure-TS GBP 5-slot Live2D staging math (no PixiJS, no DOM).
 *
 * Layout rules (doc 00 §3.1 / doc 03 §5.1):
 *  - 5 named slots left→right: `Left / LeftInside / Center / RightInside / Right`
 *    mapped onto StageSlots `1 / 3 / 4 / 7 / 5`.
 *  - Duo `(3, 7)` · solo `(4,)` · trio `(3, 4, 7)` with the GBP `ev346`
 *    widening offsets `-95 / 0 / +95` logical 1280×720 px.
 *  - Active speaker highlight (`z` lift, brightness 1) + listener dimming
 *    (brightness 0.78, alpha 0.9).
 *  - Deterministic reaction curves (hop / shake / nod / tremble), lip-sync
 *    mode 2 closed mouth, `00_Muon` silence resolution, auto-blink cadence of
 *    3–6 s (NOT the 24 h unit bug) and breathing.
 *
 * All functions are pure and deterministic (seeded Mulberry32, no `Math.random`).
 */
import {
  DUO_SPEAKER_ID,
  EV346_SLOT_OFFSETS,
  SILENCE_BGM,
  isSilenceBgm,
  type LipSyncMode,
  type StageSlot,
} from '../../common/storySchema.js';

// ---------------------------------------------------------------------------
// Logical stage coordinate system
// ---------------------------------------------------------------------------

export const LOGICAL_STAGE_WIDTH = 1280;
export const LOGICAL_STAGE_HEIGHT = 720;
export const STAGE_ASPECT = LOGICAL_STAGE_WIDTH / LOGICAL_STAGE_HEIGHT;

/** Live2D model scale multiplier (1.0 = exact GBP CN waist-up framing). */
export const LIVE2D_SCALE_MULTIPLIER = 1.0;
/** Child anchor Y ratio (0 = top, 1 = bottom). */
export const LIVE2D_ANCHOR_Y_RATIO = 0.5556;

// ---------------------------------------------------------------------------
// 5-slot layout
// ---------------------------------------------------------------------------

export const FIVE_SLOT_NAMES = ['Left', 'LeftInside', 'Center', 'RightInside', 'Right'] as const;
export type FiveSlotName = (typeof FIVE_SLOT_NAMES)[number];

export interface FiveSlotDefinition {
  readonly name: FiveSlotName;
  readonly slot: StageSlot;
  /** Normalized 0..1 position across the logical stage width. */
  readonly xRatio: number;
  /** Logical 1280×720 px position. */
  readonly x: number;
}

const FIVE_SLOT_X_RATIOS: Readonly<Record<FiveSlotName, number>> = {
  Left: 0.166,
  LeftInside: 0.344,
  Center: 0.5,
  RightInside: 0.656,
  Right: 0.834,
};

const FIVE_SLOT_STAGE_SLOTS: Readonly<Record<FiveSlotName, StageSlot>> = {
  Left: 1,
  LeftInside: 3,
  Center: 4,
  RightInside: 7,
  Right: 5,
};

export const FIVE_SLOT_LAYOUT: Readonly<Record<FiveSlotName, FiveSlotDefinition>> = Object.freeze(
  Object.fromEntries(
    FIVE_SLOT_NAMES.map((name) => {
      const xRatio = FIVE_SLOT_X_RATIOS[name];
      return [
        name,
        Object.freeze({
          name,
          slot: FIVE_SLOT_STAGE_SLOTS[name],
          xRatio,
          x: Math.round(xRatio * LOGICAL_STAGE_WIDTH * 100) / 100,
        }),
      ];
    }),
  ),
) as Readonly<Record<FiveSlotName, FiveSlotDefinition>>;

/** StageSlot → 5-slot name (only the five staged slots have a name). */
export const FIVE_SLOT_NAME_BY_SLOT: Readonly<Partial<Record<StageSlot, FiveSlotName>>> = {
  1: 'Left',
  3: 'LeftInside',
  4: 'Center',
  7: 'RightInside',
  5: 'Right',
};

/**
 * All 9 StageSlot horizontal ratios (doc 00 §3.1):
 * `0 LeftOutside`, `1 FarLeft`, `2 LeftEdge`, `3 Left`, `4 Center`,
 * `5 FarRight`, `6 RightEdge`, `7 Right`, `8 RightOutside`.
 */
export const SLOT_X_RATIOS: Readonly<Record<StageSlot, number>> = {
  0: -0.2,
  1: 0.166,
  2: 0.0,
  3: 0.344,
  4: 0.5,
  5: 0.834,
  6: 1.0,
  7: 0.656,
  8: 1.2,
};

export function slotXRatio(slot: StageSlot): number {
  return SLOT_X_RATIOS[slot];
}

/** Logical 1280×720 x position for a slot plus optional offset (e.g. ±95 trio). */
export function slotX(slot: StageSlot, offsetX = 0): number {
  return slotXRatio(slot) * LOGICAL_STAGE_WIDTH + offsetX;
}

/** Shared slide easing (`easeOutCubic`) used by both refreshStageLayout and updateVisuals. */
export function easeOutSlide(t: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  return 1 - (1 - clamped) ** 3;
}

/** Centered stage-width-normalized x (`-0.5 … +0.5`) for camera math. */
export function slotToWorldX(slot: StageSlot, offsetX = 0): number {
  return slotXRatio(slot) - 0.5 + offsetX / LOGICAL_STAGE_WIDTH;
}

export function worldXToSlotRatio(worldX: number): number {
  return worldX + 0.5;
}

export function slotNameForSlot(slot: StageSlot): FiveSlotName | null {
  return FIVE_SLOT_NAME_BY_SLOT[slot] ?? null;
}

// ---------------------------------------------------------------------------
// Default cast slot assignments: solo (4), duo (3, 7), trio (3, 4, 7) ±95 px
// ---------------------------------------------------------------------------

export const SOLO_SLOTS: readonly StageSlot[] = Object.freeze([4] as const);
export const DUO_SLOTS: readonly StageSlot[] = Object.freeze([3, 7] as const);
export const TRIO_SLOTS: readonly StageSlot[] = Object.freeze([3, 4, 7] as const);
export const QUAD_SLOTS: readonly StageSlot[] = Object.freeze([1, 3, 7, 5] as const);
export const QUINTET_SLOTS: readonly StageSlot[] = Object.freeze([1, 3, 4, 7, 5] as const);

/** Deterministic default slot assignment for a cast of `count` visible actors. */
export function defaultSlotsForCast(count: number): readonly StageSlot[] {
  const n = Math.max(0, Math.floor(count));
  if (n <= 1) return SOLO_SLOTS;
  if (n === 2) return DUO_SLOTS;
  if (n === 3) return TRIO_SLOTS;
  if (n === 4) return QUAD_SLOTS;
  return QUINTET_SLOTS;
}

/** GBP `ev346` trio widening offsets in logical 1280×720 px (`3: -95, 4: 0, 7: +95`). */
export const TRIO_SLOT_OFFSETS: Readonly<Partial<Record<StageSlot, number>>> = Object.freeze({
  3: EV346_SLOT_OFFSETS[3] ?? -95,
  4: EV346_SLOT_OFFSETS[4] ?? 0,
  7: EV346_SLOT_OFFSETS[7] ?? 95,
});

/**
 * Return the trio widening offsets only when the cast occupies exactly the
 * three GBP trio slots `{3, 4, 7}`. Duo `(3, 7)` and solo `(4)` get none.
 */
export function resolveTrioOffsets(
  slots: readonly StageSlot[],
): Readonly<Partial<Record<StageSlot, number>>> {
  const unique = new Set<StageSlot>(slots);
  if (unique.size !== TRIO_SLOTS.length) return {};
  for (const slot of TRIO_SLOTS) {
    if (!unique.has(slot)) return {};
  }
  return TRIO_SLOT_OFFSETS;
}

/** Convenience: offsets for a cast size (uses the default slot assignment). */
export function trioOffsetsForCastCount(
  count: number,
): Readonly<Partial<Record<StageSlot, number>>> {
  return resolveTrioOffsets(defaultSlotsForCast(count));
}

// ---------------------------------------------------------------------------
// Speaker highlight + listener dimming
// ---------------------------------------------------------------------------

/**
 * Official GBP CN keeps all onstage actors at full brightness (no dimming).
 * Confirmed directly on `event190-01` (`full_090s.png`, `full_150s.png`).
 */
export const SPEAKER_BRIGHTNESS = 1;
export const LISTENER_BRIGHTNESS = 1;
export const SPEAKER_ALPHA = 1;
export const LISTENER_ALPHA = 1;
export const SPEAKER_Z_LIFT = 100;

export const BASE_CHARACTER_Z = 20;
export const BACK_CHARACTER_Z = 10;

export interface StageCharacter {
  readonly characterId: number;
  readonly slot: StageSlot;
  /** Explicit per-actor offset in logical 1280×720 px (e.g. ev346 `sideToOffsetX`). */
  readonly offsetX?: number;
  /** `0` = front row, `1` = back row (drawn behind + slightly smaller). */
  readonly depthType?: 0 | 1;
  readonly visible?: boolean;
}

export interface StageLayoutOptions {
  /** Active speaker character ids (duo reactions pass both actors). */
  readonly speakerCharacterIds?: readonly number[];
  /** `say.speakerId`; `900000` = duo joint speaker, `0` = NPC/chorus. */
  readonly speakerId?: number;
  readonly hiddenCharacterIds?: readonly number[];
  /** Disable the automatic ev346 trio ±95 px widening. */
  readonly trioWidening?: boolean;
  /** Disable listener dimming (e.g. for group shots). */
  readonly dimListeners?: boolean;
}

export interface StageLayoutEntry {
  readonly characterId: number;
  readonly slot: StageSlot;
  readonly slotName: FiveSlotName | null;
  /** Logical 1280×720 px x position (slot ratio + trio/explicit offsets). */
  readonly x: number;
  /** Logical baseline y (bottom of the stage). */
  readonly y: number;
  /** Centered stage-width-normalized x (`-0.5 … +0.5`). */
  readonly worldX: number;
  /** Applied offset in logical px (trio widening + explicit `offsetX`). */
  readonly offsetX: number;
  readonly depth: number;
  readonly zIndex: number;
  readonly scale: number;
  readonly alpha: number;
  readonly brightness: number;
  readonly isSpeaker: boolean;
  readonly isListener: boolean;
  readonly dimmed: boolean;
  readonly anchorYRatio: number;
}

function resolveSpeakerIds(
  characters: readonly StageCharacter[],
  options: StageLayoutOptions,
): Set<number> {
  const ids = new Set<number>();
  for (const id of options.speakerCharacterIds ?? []) ids.add(id);
  const speakerId = options.speakerId;
  if (speakerId === DUO_SPEAKER_ID) {
    // Duo speaker: both reacting actors are highlighted. When the caller did
    // not pass explicit ids, every staged actor is part of the reaction.
    if (ids.size === 0) {
      for (const character of characters) ids.add(character.characterId);
    }
  } else if (speakerId !== undefined && speakerId > 0) {
    ids.add(speakerId);
  }
  return ids;
}

function slotScale(slot: StageSlot): number {
  // Outer 5-slot anchors sit slightly further back than the inner three.
  return slot === 1 || slot === 5 ? 0.96 : 1;
}

/**
 * Compute deterministic per-character stage placement, z-order and dimming.
 * Input order is preserved; hidden characters are omitted.
 */
export function computeStageLayout(
  characters: readonly StageCharacter[],
  options: StageLayoutOptions = {},
): StageLayoutEntry[] {
  const hidden = new Set(options.hiddenCharacterIds ?? []);
  const visible = characters.filter(
    (character) => character.visible !== false && !hidden.has(character.characterId),
  );
  const speakerIds = resolveSpeakerIds(visible, options);
  const hasSpeaker = speakerIds.size > 0;
  const trioOffsets =
    options.trioWidening === false ? {} : resolveTrioOffsets(visible.map((c) => c.slot));

  return visible.map((character) => {
    const trioOffset = trioOffsets[character.slot] ?? 0;
    const offsetX = trioOffset + (character.offsetX ?? 0);
    const depth = character.depthType ?? 0;
    const isSpeaker = speakerIds.has(character.characterId);
    const isListener = hasSpeaker && !isSpeaker;
    const dimmed = isListener && options.dimListeners === true;
    const x = slotX(character.slot, offsetX);
    return {
      characterId: character.characterId,
      slot: character.slot,
      slotName: slotNameForSlot(character.slot),
      x,
      y: LOGICAL_STAGE_HEIGHT,
      worldX: x / LOGICAL_STAGE_WIDTH - 0.5,
      offsetX,
      depth,
      zIndex:
        (depth === 1 ? BACK_CHARACTER_Z : BASE_CHARACTER_Z) + (isSpeaker ? SPEAKER_Z_LIFT : 0),
      scale: LIVE2D_SCALE_MULTIPLIER * (depth === 1 ? 0.92 : 1) * slotScale(character.slot),
      alpha: dimmed ? LISTENER_ALPHA : SPEAKER_ALPHA,
      brightness: dimmed ? LISTENER_BRIGHTNESS : SPEAKER_BRIGHTNESS,
      isSpeaker,
      isListener,
      dimmed,
      anchorYRatio: LIVE2D_ANCHOR_Y_RATIO,
    };
  });
}

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32) — no Math.random anywhere
// ---------------------------------------------------------------------------

/** Mulberry32: tiny deterministic PRNG returning floats in `[0, 1)`. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Lip sync: mode 2 (internal monologue) keeps the mouth closed
// ---------------------------------------------------------------------------

/** Lip-sync modes whose mouth must stay shut (`0` narration, `2` monologue). */
export const LIP_SYNC_CLOSED_MODES: readonly LipSyncMode[] = Object.freeze([0, 2] as const);

export function isMouthClosedMode(lipSyncMode: LipSyncMode): boolean {
  return lipSyncMode === 0 || lipSyncMode === 2;
}

/**
 * Mouth-open parameter (`PARAM_MOUTH_OPEN_Y`) for a 60 Hz RMS envelope sample.
 * `lipSyncMode = 2` (internal monologue: voice plays, mouth does NOT move)
 * and `0` (unvoiced) always return exactly `0`.
 */
export function mouthOpenValue(lipSyncMode: LipSyncMode, rms: number): number {
  if (isMouthClosedMode(lipSyncMode)) return 0;
  if (!Number.isFinite(rms)) return 0;
  return Math.max(0, Math.min(1, rms));
}

// ---------------------------------------------------------------------------
// 00_Muon silence sentinel
// ---------------------------------------------------------------------------

export interface BgmPlaybackState {
  readonly silent: boolean;
  readonly bgmId: string | null;
  readonly volume: number;
}

/** Resolve a BGM reference; `null` / `"00_Muon"` is silence with zero volume. */
export function resolveBgmPlayback(bgm: string | null | undefined, volume = 1): BgmPlaybackState {
  if (isSilenceBgm(bgm)) {
    return { silent: true, bgmId: null, volume: 0 };
  }
  return {
    silent: false,
    bgmId: bgm ?? null,
    volume: Math.max(0, Math.min(1, volume)),
  };
}

export function isSilenceToken(bgm: string | null | undefined): boolean {
  return isSilenceBgm(bgm);
}

export { SILENCE_BGM };

// ---------------------------------------------------------------------------
// Auto-blink: deterministic cadence 3–6 s (NOT the 24 h unit bug)
// ---------------------------------------------------------------------------

/** Minimum gap between blink starts (ms). */
export const BLINK_INTERVAL_MIN_MS = 3000;
/** Maximum gap between blink starts (ms). */
export const BLINK_INTERVAL_MAX_MS = 6000;
/** Mean blink cadence used for diagnostics (ms). */
export const BLINK_MEAN_MS = (BLINK_INTERVAL_MIN_MS + BLINK_INTERVAL_MAX_MS) / 2;
/** One full close→open blink duration (ms). */
export const BLINK_DURATION_MS = 180;
/** The classic unit bug: treating seconds as milliseconds → 24 h gaps. */
export const BLINK_24H_BUG_MS = 24 * 60 * 60 * 1000;

export interface BlinkSchedule {
  readonly seed: number;
  /** Gap between successive blink starts (ms). */
  readonly intervalMs: readonly number[];
  /** Absolute blink start times (ms) from t = 0. */
  readonly startMs: readonly number[];
}

/** Build a deterministic blink schedule of `count` blinks for a character seed. */
export function createBlinkSchedule(seed: number, count: number): BlinkSchedule {
  const n = Math.max(0, Math.floor(count));
  const rng = mulberry32((seed >>> 0) ^ 0x9e3779b9);
  const intervalMs: number[] = [];
  const startMs: number[] = [];
  let cursor = 0;
  for (let i = 0; i < n; i += 1) {
    const gap = BLINK_INTERVAL_MIN_MS + rng() * (BLINK_INTERVAL_MAX_MS - BLINK_INTERVAL_MIN_MS);
    intervalMs.push(gap);
    cursor += gap;
    startMs.push(cursor);
  }
  return { seed, intervalMs, startMs };
}

/** Deterministic blink gaps (ms) for a seed — always within `[3000, 6000]`. */
export function blinkIntervals(seed: number, count: number): number[] {
  return [...createBlinkSchedule(seed, count).intervalMs];
}

const blinkScheduleCache = new Map<number, { schedule: BlinkSchedule; extendedTo: number }>();

function scheduleFor(seed: number, needed: number): BlinkSchedule {
  const cached = blinkScheduleCache.get(seed);
  if (cached !== undefined && cached.extendedTo >= needed) return cached.schedule;
  const schedule = createBlinkSchedule(seed, Math.max(needed, 8));
  blinkScheduleCache.set(seed, { schedule, extendedTo: Math.max(needed, 8) });
  return schedule;
}

/** Triangular close→open profile for a blink at local progress 0..1. */
function blinkPulse(localMs: number): number {
  if (localMs <= 0 || localMs >= BLINK_DURATION_MS) return 0;
  const p = localMs / BLINK_DURATION_MS;
  return Math.sin(Math.PI * p);
}

/** Blink amount (0 = open, 1 = fully closed) at `nowMs` for a seeded actor. */
export function blinkAmountAt(nowMs: number, seed: number): number {
  if (nowMs <= 0) return 0;
  let schedule = scheduleFor(seed, 8);
  let guard = 0;
  while (guard < 64) {
    const lastStart = schedule.startMs[schedule.startMs.length - 1] ?? 0;
    if (lastStart > nowMs) break;
    schedule = scheduleFor(seed, schedule.startMs.length * 2);
    guard += 1;
  }
  for (let i = schedule.startMs.length - 1; i >= 0; i -= 1) {
    const start = schedule.startMs[i] ?? Number.POSITIVE_INFINITY;
    if (start <= nowMs && nowMs < start + BLINK_DURATION_MS) {
      return blinkPulse(nowMs - start);
    }
    if (start <= nowMs - BLINK_DURATION_MS) break;
  }
  return 0;
}

export interface BlinkSample {
  readonly amount: number;
  readonly isBlinking: boolean;
}

/** Deterministic auto-blink sample (drop-in for Cubism `eyeBlink` params). */
export function sampleBlink(nowMs: number, seed = 1): BlinkSample {
  const amount = blinkAmountAt(nowMs, seed);
  return { amount, isBlinking: amount > 0 };
}

// ---------------------------------------------------------------------------
// Breathing
// ---------------------------------------------------------------------------

export const BREATH_PERIOD_MIN_MS = 3200;
export const BREATH_PERIOD_MAX_MS = 4200;

export interface BreathingSample {
  readonly paramBreath: number;
  readonly chestOffsetY: number;
  readonly headOffsetY: number;
  readonly periodMs: number;
}

/** Deterministic `|sin|` breathing (replaces Cubism's non-deterministic breath). */
export function sampleBreathing(nowMs: number, seed = 1): BreathingSample {
  const rng = mulberry32((seed >>> 0) ^ 0x85ebca6b);
  const periodMs = BREATH_PERIOD_MIN_MS + rng() * (BREATH_PERIOD_MAX_MS - BREATH_PERIOD_MIN_MS);
  const phase = rng() * Math.PI * 2;
  const wave = Math.sin((nowMs / periodMs) * Math.PI * 2 + phase);
  const paramBreath = (wave + 1) / 2;
  return {
    paramBreath,
    chestOffsetY: -6 * paramBreath,
    headOffsetY: -2 * paramBreath,
    periodMs,
  };
}

// ---------------------------------------------------------------------------
// Reaction curves: hop / shake / nod / tremble
// ---------------------------------------------------------------------------

export const REACTION_KINDS = ['hop', 'shake', 'nod', 'tremble'] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];

export interface ReactionPose {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly rotationDeg: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export const IDENTITY_REACTION: ReactionPose = Object.freeze({
  offsetX: 0,
  offsetY: 0,
  rotationDeg: 0,
  scaleX: 1,
  scaleY: 1,
});

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

function decayed(progress: number, frequency: number, amplitude: number): number {
  const p = clamp01(progress);
  return amplitude * Math.sin(Math.PI * frequency * p) * (1 - p);
}

/** Hop: a damped upward bounce with squash & stretch. */
export function hopCurve(progress: number): ReactionPose {
  const p = clamp01(progress);
  const arc = Math.abs(Math.sin(Math.PI * 2 * p)) * (1 - p);
  const squash = Math.sin(Math.PI * p) * 0.06;
  return {
    offsetX: 0,
    offsetY: -52 * arc,
    rotationDeg: 0,
    scaleX: 1 + squash,
    scaleY: 1 - squash + 0.12 * arc,
  };
}

/** Shake: damped horizontal oscillation with a small roll. */
export function shakeCurve(progress: number): ReactionPose {
  const p = clamp01(progress);
  const wave = Math.sin(Math.PI * 8 * p) * (1 - p);
  return {
    offsetX: 16 * wave,
    offsetY: 0,
    rotationDeg: 3 * wave,
    scaleX: 1,
    scaleY: 1,
  };
}

/** Nod: damped downward nod with a slight forward tilt. */
export function nodCurve(progress: number): ReactionPose {
  const p = clamp01(progress);
  const wave = Math.abs(Math.sin(Math.PI * 3 * p)) * (1 - p);
  return {
    offsetX: 0,
    offsetY: 12 * wave,
    rotationDeg: 2 * Math.sin(Math.PI * 3 * p) * (1 - p),
    scaleX: 1,
    scaleY: 1,
  };
}

/** Tremble: high-frequency, low-amplitude shiver. */
export function trembleCurve(progress: number): ReactionPose {
  const p = clamp01(progress);
  return {
    offsetX: decayed(p, 20, 2.5),
    offsetY: decayed(p, 26, 1.5),
    rotationDeg: decayed(p, 24, 1.2),
    scaleX: 1,
    scaleY: 1,
  };
}

const REACTION_CURVES: Readonly<Record<ReactionKind, (progress: number) => ReactionPose>> = {
  hop: hopCurve,
  shake: shakeCurve,
  nod: nodCurve,
  tremble: trembleCurve,
};

/**
 * Sample a reaction curve at `elapsedMs` inside a `durationMs` beat.
 * Returns the identity pose outside `(0, duration)` so curves always settle.
 */
export function sampleReaction(
  kind: ReactionKind,
  elapsedMs: number,
  durationMs: number,
): ReactionPose {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
    return IDENTITY_REACTION;
  }
  if (elapsedMs <= 0 || elapsedMs >= durationMs) return IDENTITY_REACTION;
  return REACTION_CURVES[kind](elapsedMs / durationMs);
}
