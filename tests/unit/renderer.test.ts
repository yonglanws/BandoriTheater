/**
 * Renderer unit tests — pure deterministic math only (no DOM, no WebGL).
 *
 * Covers:
 *  - `stageLayout`: 5-slot layout, duo (3,7) / solo (4,) / trio ±95 px,
 *    speaker highlight + listener dimming, lipSyncMode 2 closed mouth,
 *    `00_Muon` silence, blink cadence 3–6 s (not the 24 h bug), breathing.
 *  - `cameraController`: smooth durations, explicit 0 hard cut, fieldRotation
 *    reset, syncCloseSafeFraming, blocking off-screen pull-back.
 *  - `effectController`: all 16 GBP effect types, emotion icons, anamorphic
 *    1024×1024 → 16:9 un-squeeze.
 *  - `virtualClock`: 60 Hz determinism, Unity f32 frame math, heap-scan
 *    bypass, same-frame timer cap, MessageChannel async yield.
 *  - `bridgeClient`: 16-byte LE header framing for kinds 1–4.
 *  - `theme/tokens`: MyGO Theme v3.2.1 tokens, 9-band accents, font stack.
 */
import { describe, expect, it } from 'vitest';

import {
  BRIDGE_APPEND_OFFSET,
  BRIDGE_HEADER_BYTES,
  BRIDGE_PIPE_FLAG_DEDUP,
  BridgeFrameKind,
  CAMERA_DISTANCE_ZOOM,
  CAMERA_DURATIONS,
  EMOTION_ICONS,
  GBP_EFFECT_TYPES,
  GBP_EFFECT_TYPE_INFO,
  decodeBridgeHeader,
} from '../../src/common/index.js';

import {
  BinaryFrameSender,
  encodeChunkedFramePackets,
  encodePipeFramePacket,
  encodeRepeatFramePacket,
  encodeWriteFilePacket,
  withBridgeToken,
} from '../../src/renderer/capture/bridgeClient.js';

import {
  CameraController,
  FOCUS_CLOSE_PAN,
  FOCUS_MOVE,
  FOCUS_PAN,
  FOCUS_PUSH,
  FOCUS_RETURN,
  TRACK_DEFAULT,
  DOLLY_DEFAULT,
  SHAKE_DEFAULT,
  applyEase,
  autoFocusDuration,
  closeSafeHalfWidth,
  computeCloseSafeFraming,
  createShot,
  distanceZoom,
  isInFrame,
  resolveCameraDuration,
  shouldForceBlocking,
  slotWorldX,
} from '../../src/renderer/camera/cameraController.js';

import {
  EFFECT_DESCRIPTORS,
  EFFECT_KINDS,
  EMOTION_ICON_SPECS,
  EffectController,
  anamorphicUnSqueeze,
  emotionIconFrame,
  mygoMoodFadeDuration,
  resolveEffectDuration,
} from '../../src/renderer/effects/effectController.js';

import {
  SAME_FRAME_TIMER_CAP,
  VirtualClock,
  createMessageChannelYield,
  framesForSeconds,
  msToFrameCount,
  storyMillis,
} from '../../src/renderer/engine/virtualClock.js';

import {
  BLINK_24H_BUG_MS,
  BLINK_DURATION_MS,
  BLINK_INTERVAL_MAX_MS,
  BLINK_INTERVAL_MIN_MS,
  DUO_SLOTS,
  FIVE_SLOT_LAYOUT,
  FIVE_SLOT_NAMES,
  IDENTITY_REACTION,
  LISTENER_BRIGHTNESS,
  SOLO_SLOTS,
  SPEAKER_BRIGHTNESS,
  TRIO_SLOTS,
  TRIO_SLOT_OFFSETS,
  blinkAmountAt,
  blinkIntervals,
  computeStageLayout,
  createBlinkSchedule,
  defaultSlotsForCast,
  isMouthClosedMode,
  mouthOpenValue,
  resolveBgmPlayback,
  resolveTrioOffsets,
  sampleBlink,
  sampleBreathing,
  sampleReaction,
  slotX,
} from '../../src/renderer/live2d/stageLayout.js';

import {
  BAND_ACCENTS,
  BAND_ACCENT_LIST,
  CHOICE_RIBBON_1080,
  CHOICE_RIBBON_720,
  COLOR_TOKENS,
  DEFAULT_ACCENT,
  DIALOGUE_BOX_1080,
  DIALOGUE_BOX_720,
  FONT_STACK,
  HALFTONE_MOTIF,
  METEOR_MOTIF,
  NAMEPLATE_1080,
  NAMEPLATE_720,
  NAMEPLATE_GRADIENT_ANGLE_DEG,
  NAMEPLATE_GRADIENT_SPLIT_PCT,
  NAMEPLATE_SKEW_DEG,
  SHOOTING_STAR_MOTIF,
  STAGE_ASPECT,
  THEME_VERSION,
  accentCssVars,
  accentForBand,
  applyBandAccent,
  choiceEnterProgress,
  continueIndicatorPose,
  resolveThemeLayout,
  stageCssVars,
  svgDataUri,
  typewriterVisibleChars,
} from '../../src/renderer/theme/tokens.js';

function must<T>(value: T | undefined | null, label = 'value'): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// stageLayout — 5-slot, duo/solo/trio, dimming, lip sync, silence, blink
// ---------------------------------------------------------------------------

describe('stageLayout — GBP 5-slot staging', () => {
  it('defines the five named slots left→right as slots 1, 3, 4, 7, 5', () => {
    expect(FIVE_SLOT_NAMES).toEqual(['Left', 'LeftInside', 'Center', 'RightInside', 'Right']);
    const slots = FIVE_SLOT_NAMES.map((name) => FIVE_SLOT_LAYOUT[name].slot);
    expect(slots).toEqual([1, 3, 4, 7, 5]);
    expect(FIVE_SLOT_LAYOUT.Center.xRatio).toBe(0.5);
    expect(FIVE_SLOT_LAYOUT.Left.xRatio + FIVE_SLOT_LAYOUT.Right.xRatio).toBeCloseTo(1, 6);
    expect(FIVE_SLOT_LAYOUT.LeftInside.xRatio + FIVE_SLOT_LAYOUT.RightInside.xRatio).toBeCloseTo(
      1,
      6,
    );
    expect(FIVE_SLOT_LAYOUT.Left.x).toBeCloseTo(0.166 * 1280, 4);
    expect(FIVE_SLOT_LAYOUT.Right.x).toBeCloseTo(0.834 * 1280, 4);
  });

  it('assigns solo (4,), duo (3, 7) and trio (3, 4, 7)', () => {
    expect(defaultSlotsForCast(1)).toEqual(SOLO_SLOTS);
    expect(defaultSlotsForCast(1)).toEqual([4]);
    expect(defaultSlotsForCast(2)).toEqual(DUO_SLOTS);
    expect(defaultSlotsForCast(2)).toEqual([3, 7]);
    expect(defaultSlotsForCast(3)).toEqual(TRIO_SLOTS);
    expect(defaultSlotsForCast(3)).toEqual([3, 4, 7]);
    expect(defaultSlotsForCast(5)).toEqual([1, 3, 4, 7, 5]);
  });

  it('applies the ev346 trio ±95 px widening only to a {3, 4, 7} cast', () => {
    expect(TRIO_SLOT_OFFSETS).toEqual({ 3: -95, 4: 0, 7: 95 });
    expect(resolveTrioOffsets([3, 4, 7])).toEqual({ 3: -95, 4: 0, 7: 95 });
    expect(resolveTrioOffsets([3, 7])).toEqual({});
    expect(resolveTrioOffsets([4])).toEqual({});

    const layout = computeStageLayout(
      [
        { characterId: 1, slot: 3 },
        { characterId: 2, slot: 4 },
        { characterId: 3, slot: 7 },
      ],
      { speakerId: 2 },
    );
    const left = must(layout.find((entry) => entry.characterId === 1));
    const center = must(layout.find((entry) => entry.characterId === 2));
    const right = must(layout.find((entry) => entry.characterId === 3));

    expect(left.offsetX).toBe(-95);
    expect(center.offsetX).toBe(0);
    expect(right.offsetX).toBe(95);
    expect(left.x).toBeCloseTo(slotX(3) - 95, 6);
    expect(right.x).toBeCloseTo(slotX(7) + 95, 6);
    expect(left.slotName).toBe('LeftInside');
    expect(center.slotName).toBe('Center');
    expect(right.slotName).toBe('RightInside');
  });

  it('does not widen a duo (3, 7) cast', () => {
    const duo = computeStageLayout(
      [
        { characterId: 36, slot: 3 },
        { characterId: 37, slot: 7 },
      ],
      { speakerId: 36 },
    );
    expect(duo.map((entry) => entry.offsetX)).toEqual([0, 0]);
    expect(duo[0]?.x).toBeCloseTo(slotX(3), 6);
    expect(duo[1]?.x).toBeCloseTo(slotX(7), 6);
  });

  it('highlights the speaker and dims listeners (brightness + alpha + z lift)', () => {
    const duo = computeStageLayout(
      [
        { characterId: 36, slot: 3 },
        { characterId: 37, slot: 7 },
      ],
      { speakerId: 36 },
    );
    const speaker = must(duo.find((entry) => entry.characterId === 36));
    const listener = must(duo.find((entry) => entry.characterId === 37));

    expect(speaker.isSpeaker).toBe(true);
    expect(speaker.dimmed).toBe(false);
    expect(speaker.brightness).toBe(SPEAKER_BRIGHTNESS);
    expect(speaker.alpha).toBe(1);

    expect(listener.isSpeaker).toBe(false);
    expect(listener.isListener).toBe(true);
    expect(listener.dimmed).toBe(true);
    expect(listener.brightness).toBe(LISTENER_BRIGHTNESS);
    expect(listener.brightness).toBeLessThan(speaker.brightness);
    expect(listener.alpha).toBeLessThan(speaker.alpha);
    expect(speaker.zIndex).toBeGreaterThan(listener.zIndex);
  });

  it('highlights both actors for a duo joint reaction (speakerId 900000)', () => {
    const duo = computeStageLayout(
      [
        { characterId: 36, slot: 3 },
        { characterId: 37, slot: 7 },
      ],
      { speakerId: 900000, speakerCharacterIds: [36, 37] },
    );
    expect(duo.every((entry) => entry.isSpeaker && !entry.dimmed)).toBe(true);
  });

  it('leaves everyone undimmed for NPC / chorus speakers (speakerId 0)', () => {
    const chorus = computeStageLayout(
      [
        { characterId: 36, slot: 3 },
        { characterId: 37, slot: 7 },
      ],
      { speakerId: 0 },
    );
    expect(chorus.every((entry) => !entry.dimmed && entry.brightness === 1)).toBe(true);
  });
});

describe('stageLayout — lipSyncMode, silence, blink, breathing, reactions', () => {
  it('keeps the mouth closed for lipSyncMode 2 (internal monologue) and 0', () => {
    expect(isMouthClosedMode(2)).toBe(true);
    expect(isMouthClosedMode(0)).toBe(true);
    expect(isMouthClosedMode(1)).toBe(false);
    expect(mouthOpenValue(2, 0.9)).toBe(0);
    expect(mouthOpenValue(0, 0.9)).toBe(0);
    expect(mouthOpenValue(1, 0.9)).toBeCloseTo(0.9, 6);
    expect(mouthOpenValue(1, 2)).toBe(1);
    expect(mouthOpenValue(1, -1)).toBe(0);
  });

  it('resolves 00_Muon / null BGM as silence with zero volume', () => {
    expect(resolveBgmPlayback('00_Muon', 0.8)).toEqual({
      silent: true,
      bgmId: null,
      volume: 0,
    });
    expect(resolveBgmPlayback('00_muon', 1).silent).toBe(true);
    expect(resolveBgmPlayback(null, 1).silent).toBe(true);
    expect(resolveBgmPlayback(undefined, 1).silent).toBe(true);
    expect(resolveBgmPlayback('bgm_mygo_01', 0.8)).toEqual({
      silent: false,
      bgmId: 'bgm_mygo_01',
      volume: 0.8,
    });
  });

  it('schedules deterministic auto-blinks every 3–6 s (NOT 24 h)', () => {
    expect(BLINK_INTERVAL_MIN_MS).toBe(3000);
    expect(BLINK_INTERVAL_MAX_MS).toBe(6000);
    const intervals = blinkIntervals(7, 48);
    expect(intervals).toHaveLength(48);
    for (const gap of intervals) {
      expect(gap).toBeGreaterThanOrEqual(BLINK_INTERVAL_MIN_MS);
      expect(gap).toBeLessThanOrEqual(BLINK_INTERVAL_MAX_MS);
      expect(gap).toBeLessThan(BLINK_24H_BUG_MS / 1000);
    }
    expect(Math.max(...intervals)).toBeLessThan(60_000);
    expect(blinkIntervals(7, 48)).toEqual(intervals);
    expect(blinkIntervals(8, 48)).not.toEqual(intervals);
  });

  it('produces a close→open blink pulse at each scheduled start', () => {
    const schedule = createBlinkSchedule(7, 4);
    const start = must(schedule.startMs[0], 'first blink start');
    expect(blinkAmountAt(start - 1, 7)).toBe(0);
    expect(blinkAmountAt(start + BLINK_DURATION_MS / 2, 7)).toBeGreaterThan(0.95);
    expect(blinkAmountAt(start + BLINK_DURATION_MS + 1, 7)).toBe(0);
    expect(sampleBlink(start + BLINK_DURATION_MS / 2, 7).isBlinking).toBe(true);
    expect(sampleBlink(0, 7).amount).toBe(0);
  });

  it('samples deterministic breathing in [0, 1]', () => {
    const sample = sampleBreathing(1234, 3);
    expect(sample.paramBreath).toBeGreaterThanOrEqual(0);
    expect(sample.paramBreath).toBeLessThanOrEqual(1);
    expect(sample.periodMs).toBeGreaterThanOrEqual(3200);
    expect(sample.periodMs).toBeLessThanOrEqual(4200);
    expect(sampleBreathing(1234, 3)).toEqual(sample);
  });

  it('evaluates hop / shake / nod / tremble reaction curves with zero endpoints', () => {
    for (const kind of ['hop', 'shake', 'nod', 'tremble'] as const) {
      expect(sampleReaction(kind, 0, 500)).toEqual(IDENTITY_REACTION);
      expect(sampleReaction(kind, 500, 500)).toEqual(IDENTITY_REACTION);
      expect(sampleReaction(kind, 600, 500)).toEqual(IDENTITY_REACTION);
    }
    expect(sampleReaction('hop', 250, 500).offsetY).toBeLessThan(0);
    expect(sampleReaction('nod', 100, 400).offsetY).toBeGreaterThan(0);
    expect(Math.abs(sampleReaction('shake', 100, 500).offsetX)).toBeGreaterThan(0);
    expect(Math.abs(sampleReaction('tremble', 50, 500).offsetX)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// cameraController — smooth durations, explicit 0, fieldRotation, close-safe
// ---------------------------------------------------------------------------

describe('cameraController — smooth durations & explicit 0 hard cut', () => {
  it('locks the NotesTheater-derived duration constants', () => {
    expect(FOCUS_PUSH).toBe(0.35);
    expect(FOCUS_RETURN).toBe(0.55);
    expect(FOCUS_PAN).toBe(0.5);
    expect(FOCUS_CLOSE_PAN).toBe(0.4);
    expect(FOCUS_MOVE).toBe(0.5);
    expect(TRACK_DEFAULT).toBe(0.5);
    expect(DOLLY_DEFAULT).toBe(0.5);
    expect(SHAKE_DEFAULT).toBe(0.5);
    expect(CAMERA_DURATIONS.FOCUS_PUSH).toBe(0.35);
  });

  it('auto-selects push / return / pan / close-pan / move durations', () => {
    const full = createShot({ distance: 0 });
    const middle = createShot({ distance: 2 });
    const close = createShot({ distance: 4 });

    expect(autoFocusDuration(full, middle)).toBe(FOCUS_PUSH);
    expect(autoFocusDuration(close, middle)).toBe(FOCUS_RETURN);
    expect(autoFocusDuration(middle, { ...middle, x: 0.2 })).toBe(FOCUS_PAN);
    expect(autoFocusDuration(close, { ...close, x: 0.2 })).toBe(FOCUS_CLOSE_PAN);
    expect(autoFocusDuration(middle, middle)).toBe(FOCUS_MOVE);
  });

  it('keeps an explicit durationSec 0 as a hard cut and auto-fills undefined', () => {
    const full = createShot({ distance: 0 });
    const middle = createShot({ distance: 2 });

    const hard = resolveCameraDuration('Focus', 0, full, middle);
    expect(hard.durationSec).toBe(0);
    expect(hard.durationMs).toBe(0);
    expect(hard.hardCut).toBe(true);
    expect(hard.auto).toBe(false);

    const trackCut = resolveCameraDuration('Track', 0, middle, middle);
    expect(trackCut.durationSec).toBe(0);
    expect(trackCut.hardCut).toBe(true);

    const auto = resolveCameraDuration('Focus', undefined, full, middle);
    expect(auto.durationSec).toBe(FOCUS_PUSH);
    expect(auto.auto).toBe(true);
    expect(auto.hardCut).toBe(false);

    const explicit = resolveCameraDuration('Focus', 1.2, full, middle);
    expect(explicit.durationSec).toBe(1.2);
    expect(explicit.auto).toBe(false);
    expect(explicit.hardCut).toBe(false);
  });

  it('hard-cuts immediately when durationSec === 0', () => {
    const controller = new CameraController();
    const result = controller.execute(
      { command: 'Focus', distance: 4, targetSlot: 4, durationSec: 0 },
      1000,
    );
    expect(result.hardCut).toBe(true);
    expect(result.durationMs).toBe(0);
    expect(controller.shot.distance).toBe(4);
    expect(controller.activeTransition).toBeNull();
    const frame = controller.sample(1000);
    expect(frame.transitioning).toBe(false);
    expect(frame.zoom).toBeCloseTo(CAMERA_DISTANCE_ZOOM[4], 6);
  });

  it('samples a smooth 0.35 s Focus push with easing', () => {
    const controller = new CameraController();
    const result = controller.execute({ command: 'Focus', distance: 2, targetSlot: 4 }, 0);
    expect(result.durationSec).toBe(FOCUS_PUSH);
    expect(result.ease).toBe('OutQuad');

    const mid = controller.sample(175);
    expect(mid.transitioning).toBe(true);
    expect(mid.progress).toBeCloseTo(0.5, 5);
    expect(mid.zoom).toBeGreaterThan(1);
    expect(mid.zoom).toBeLessThan(CAMERA_DISTANCE_ZOOM[2]);

    const done = controller.sample(350);
    expect(done.transitioning).toBe(false);
    expect(done.zoom).toBeCloseTo(CAMERA_DISTANCE_ZOOM[2], 6);
  });

  it('supports all six eases with fixed endpoints', () => {
    for (const ease of [
      'OutQuad',
      'OutSine',
      'Linear',
      'OutQuint',
      'InOutSine',
      'InOutQuad',
    ] as const) {
      expect(applyEase(ease, 0)).toBeCloseTo(0, 6);
      expect(applyEase(ease, 1)).toBeCloseTo(1, 6);
      expect(applyEase(ease, 0.5)).toBeGreaterThan(0);
    }
    expect(applyEase('Linear', 0.25)).toBeCloseTo(0.25, 6);
  });
});

describe('cameraController — fieldRotation reset & syncCloseSafeFraming', () => {
  it('resets fieldRotation Y on every Focus (hard cut and smooth)', () => {
    const controller = new CameraController();
    controller.execute({ command: 'PanV2', panAngleDeg: 12, durationSec: 0 }, 0);
    expect(controller.fieldRotationState.character.y).toBeCloseTo(12, 6);
    expect(controller.fieldRotationState.background.y).toBeCloseTo(12, 6);

    controller.execute({ command: 'Focus', targetSlot: 4, durationSec: 0 }, 100);
    expect(controller.fieldRotationState.character.y).toBe(0);
    expect(controller.fieldRotationState.background.y).toBe(0);

    controller.execute({ command: 'PanV2', panAngleDeg: 8, durationSec: 0 }, 200);
    expect(controller.fieldRotationState.character.y).toBeCloseTo(8, 6);
    controller.execute({ command: 'Focus', distance: 2, targetSlot: 4 }, 300);
    expect(controller.fieldRotationState.character.y).toBe(0);
    expect(controller.fieldRotationState.background.y).toBe(0);
  });

  it('nudges adjacent actors outward at close-ups and restores offsets on pull-back', () => {
    const actors = [
      { characterId: 1, worldX: slotWorldX(3) },
      { characterId: 2, worldX: slotWorldX(4) },
      { characterId: 3, worldX: slotWorldX(7) },
    ];
    const close = computeCloseSafeFraming({
      distance: 4,
      focusX: slotWorldX(4),
      zoomMul: 1,
      actors,
      focusedCharacterIds: [2],
    });
    const left = must(close.find((entry) => entry.characterId === 1));
    const focused = must(close.find((entry) => entry.characterId === 2));
    const right = must(close.find((entry) => entry.characterId === 3));
    expect(left.offset).toBeLessThan(0);
    expect(right.offset).toBeGreaterThan(0);
    expect(focused.offset).toBe(0);

    const restored = computeCloseSafeFraming({
      distance: 2,
      focusX: slotWorldX(4),
      zoomMul: 1,
      actors,
      focusedCharacterIds: [2],
    });
    expect(restored.every((entry) => entry.offset === 0)).toBe(true);

    expect(closeSafeHalfWidth(CAMERA_DISTANCE_ZOOM[4], 1, 0)).toBeCloseTo(1 / 2.8, 6);
  });

  it('syncCloseSafeFraming follows the controller shot distance', () => {
    const controller = new CameraController();
    const actors = [
      { characterId: 1, worldX: slotWorldX(3) },
      { characterId: 2, worldX: slotWorldX(4) },
      { characterId: 3, worldX: slotWorldX(7) },
    ];
    controller.execute({ command: 'Focus', distance: 4, targetSlot: 4, durationSec: 0 }, 0);
    const offsets = controller.syncCloseSafeFraming(actors, [2]);
    expect(must(offsets.find((entry) => entry.characterId === 3)).offset).toBeGreaterThan(0);
    expect(must(offsets.find((entry) => entry.characterId === 2)).offset).toBe(0);

    controller.execute({ command: 'Focus', distance: 2, targetSlot: 4, durationSec: 0 }, 100);
    const restored = controller.syncCloseSafeFraming(actors, [2]);
    expect(restored.every((entry) => entry.offset === 0)).toBe(true);
  });
});

describe('cameraController — blocking off-screen pull-back & commands', () => {
  it('forces blocking for off-frame speakers / pull-backs even when noWait is true', () => {
    const closeZoom = distanceZoom(4, 1);
    const farLeft = slotWorldX(1);
    expect(isInFrame(farLeft, 0, closeZoom)).toBe(false);

    expect(
      shouldForceBlocking({
        durationMs: 350,
        noWait: true,
        fromDistance: 4,
        toDistance: 4,
        cameraX: 0,
        cameraZoom: closeZoom,
        nextSpeakerX: farLeft,
      }),
    ).toBe(true);

    expect(
      shouldForceBlocking({
        durationMs: 550,
        noWait: true,
        fromDistance: 4,
        toDistance: 2,
        cameraX: 0,
        cameraZoom: distanceZoom(2, 1),
      }),
    ).toBe(true);

    expect(
      shouldForceBlocking({
        durationMs: 350,
        noWait: true,
        fromDistance: 0,
        toDistance: 2,
        cameraX: 0,
        cameraZoom: distanceZoom(2, 1),
        nextSpeakerX: 0,
      }),
    ).toBe(false);

    expect(
      shouldForceBlocking({
        durationMs: 0,
        noWait: true,
        fromDistance: 4,
        toDistance: 2,
        cameraX: 0,
        cameraZoom: distanceZoom(2, 1),
      }),
    ).toBe(false);
  });

  it('reports blocking from execute() for a noWait pull-back with an off-frame speaker', () => {
    const controller = new CameraController({ initialDistance: 4 });
    const result = controller.execute(
      { command: 'Focus', distance: 2, durationSec: 0.55, noWait: true },
      0,
      { nextSpeakerX: slotWorldX(1) },
    );
    expect(result.blocking).toBe(true);
  });

  it('handles Zoom / Track / Shake / Dolly commands deterministically', () => {
    const controller = new CameraController();
    const zoom = controller.execute({ command: 'Zoom', zoomMul: 2, durationSec: 0 }, 0);
    expect(zoom.to.zoomMul).toBe(2);
    expect(controller.sample(0).zoom).toBeCloseTo(2, 6);

    const shake = controller.execute({ command: 'Shake', shakeStrength: 1, durationSec: 0.5 }, 100);
    expect(shake.durationSec).toBe(0.5);
    const shakeFrame = controller.sample(350);
    expect(Math.abs(shakeFrame.shakeX) + Math.abs(shakeFrame.shakeY)).toBeGreaterThan(0);
    expect(controller.sample(700).shakeX).toBe(0);

    const dolly = controller.execute(
      { command: 'Dolly', dollyStrength: 0.2, durationSec: 0.5 },
      1000,
    );
    expect(dolly.durationSec).toBe(0.5);

    const track = controller.execute({ command: 'Track', trackX: 0.1 }, 2000);
    expect(track.durationSec).toBe(TRACK_DEFAULT);
    expect(track.to.x).toBeCloseTo(0.1, 6);
  });
});

// ---------------------------------------------------------------------------
// effectController — all 16 GBP effect types, emotion icons, anamorphic BG
// ---------------------------------------------------------------------------

describe('effectController — all 16 GBP specialEffectData types', () => {
  it('describes all 16 types with the official kinds', () => {
    expect(GBP_EFFECT_TYPES).toHaveLength(16);
    expect(EFFECT_KINDS).toHaveLength(16);
    expect(Object.keys(EFFECT_DESCRIPTORS)).toHaveLength(16);
    for (const effectType of GBP_EFFECT_TYPES) {
      expect(EFFECT_DESCRIPTORS[effectType].effectType).toBe(effectType);
      expect(EFFECT_DESCRIPTORS[effectType].kind).toBe(GBP_EFFECT_TYPE_INFO[effectType].kind);
    }
    expect(EFFECT_KINDS).toEqual(GBP_EFFECT_TYPES.map((t) => GBP_EFFECT_TYPE_INFO[t].kind));
  });

  it('triggers every one of the 16 effect types without throwing', () => {
    const controller = new EffectController();
    for (const effectType of GBP_EFFECT_TYPES) {
      const runtime = controller.trigger(
        {
          effectType,
          stringVal: effectType === 15 ? 'snow01' : effectType === 7 ? 'bg/scenario100' : '',
          stringValSub: effectType === 7 ? 'bg01000' : '',
          animationTriggerName: '',
          durationSec: 0.5,
        },
        effectType * 1000,
      );
      expect(runtime.effectType).toBe(effectType);
      expect(runtime.kind).toBe(GBP_EFFECT_TYPE_INFO[effectType].kind);
    }
  });

  it('resolves GBP default durations and MyGO mood fades (1.5 s)', () => {
    expect(resolveEffectDuration(1)).toBe(0.5);
    expect(resolveEffectDuration(8)).toBe(2.4);
    expect(resolveEffectDuration(1, 0)).toBe(0);
    expect(resolveEffectDuration(1, 2)).toBe(2);
    expect(mygoMoodFadeDuration(1)).toBe(1.5);
    expect(mygoMoodFadeDuration(2)).toBe(1.5);
    expect(mygoMoodFadeDuration(8)).toBe(2.4);
  });

  it('fades blackIn / blackOut and whiteIn / whiteOut deterministically', () => {
    const controller = new EffectController();
    controller.trigger({ effectType: 2, durationSec: 1 }, 0);
    expect(controller.sample(500).blackAlpha).toBeCloseTo(0.5, 6);
    expect(controller.sample(1000).blackAlpha).toBe(1);
    controller.trigger({ effectType: 1, durationSec: 1 }, 2000);
    expect(controller.sample(2500).blackAlpha).toBeCloseTo(0.5, 6);
    expect(controller.sample(3000).blackAlpha).toBe(0);

    controller.trigger({ effectType: 4, durationSec: 1 }, 4000);
    expect(controller.sample(4500).whiteAlpha).toBeCloseTo(0.5, 6);
    expect(controller.sample(5000).whiteAlpha).toBe(1);
    controller.trigger({ effectType: 3, durationSec: 1 }, 6000);
    expect(controller.sample(6500).whiteAlpha).toBeCloseTo(0.5, 6);
    expect(controller.sample(7000).whiteAlpha).toBe(0);
  });

  it('shakes the screen / window with deterministic offsets', () => {
    const controller = new EffectController();
    controller.trigger({ effectType: 5, strength: 1, durationSec: 0.5 }, 0);
    const screen = controller.sample(100);
    expect(screen.screenShake.active).toBe(true);
    expect(Math.abs(screen.screenShake.x) + Math.abs(screen.screenShake.y)).toBeGreaterThan(0);
    expect(controller.sample(600).screenShake.active).toBe(false);

    controller.trigger({ effectType: 6, strength: 1, durationSec: 0.5 }, 1000);
    expect(controller.sample(1100).windowShake.active).toBe(true);
    expect(controller.sample(1600).windowShake.active).toBe(false);
  });

  it('swaps the background, shows a telop, and runs the flashback frame', () => {
    const controller = new EffectController();
    controller.trigger(
      { effectType: 7, stringVal: 'bg/scenario100', stringValSub: 'bg01000', durationSec: 0.5 },
      0,
    );
    const bg = controller.sample(250).backgroundChange;
    expect(bg).toEqual({ bundle: 'bg/scenario100', bgId: 'bg01000', progress: 0.5 });

    controller.trigger({ effectType: 8, stringVal: '月ノ森女子学園', durationSec: 2.4 }, 1000);
    const telop = controller.sample(2200).telop;
    expect(telop?.visible).toBe(true);
    expect(telop?.text).toBe('月ノ森女子学園');
    expect(telop?.alpha).toBeCloseTo(1, 5);
    expect(controller.sample(1100).telop?.alpha).toBeCloseTo(0.25, 5);
    expect(controller.sample(3400).telop).toBeNull();

    controller.trigger({ effectType: 9, durationSec: 0.5 }, 4000);
    expect(controller.sample(4250).flashbackAmount).toBeCloseTo(0.5, 6);
    expect(controller.sample(5000).flashback).toBe(true);
    controller.trigger({ effectType: 10, durationSec: 0.5 }, 5000);
    expect(controller.sample(5250).flashbackAmount).toBeCloseTo(0.5, 6);
    expect(controller.sample(6000).flashback).toBe(false);
  });

  it('handles reserved11, transitionClear, transitionReset and sceneOverlayReset', () => {
    const controller = new EffectController();
    controller.trigger({ effectType: 2, durationSec: 0.5 }, 0);
    expect(controller.sample(600).blackAlpha).toBe(1);
    controller.trigger({ effectType: 12 }, 700);
    expect(controller.sample(700).blackAlpha).toBe(0);
    expect(controller.sample(700).transitionClearCount).toBe(1);

    controller.trigger({ effectType: 13 }, 800);
    expect(controller.sample(800).transitionResetCount).toBe(1);

    controller.trigger({ effectType: 15, stringVal: 'snow01' }, 900);
    expect(controller.sample(900).prefabs).toContain('snow01');
    controller.trigger({ effectType: 14 }, 1000);
    expect(controller.sample(1000).prefabs).toEqual([]);
    expect(controller.sample(1000).sceneOverlayResetCount).toBe(1);

    controller.trigger({ effectType: 15, stringVal: 'lyrics_01' }, 1100);
    expect(controller.sample(1100).prefabs).toContain('lyrics_01');
    controller.trigger({ effectType: 16, stringVal: 'lyrics_01' }, 1200);
    expect(controller.sample(1200).prefabs).not.toContain('lyrics_01');

    controller.trigger({ effectType: 11 }, 1300);
    expect(controller.sample(1300).blackAlpha).toBe(0);
  });
});

describe('effectController — emotion icons & anamorphic background un-squeeze', () => {
  it('provides specs for all 10 emotion icons with deterministic frames', () => {
    expect(EMOTION_ICONS).toHaveLength(10);
    for (const icon of EMOTION_ICONS) {
      const spec = EMOTION_ICON_SPECS[icon];
      expect(spec.icon).toBe(icon);
      expect(spec.svgPath.length).toBeGreaterThan(5);
      expect(spec.color).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
    const mid = emotionIconFrame('heart', 500, 1000);
    expect(mid.visible).toBe(true);
    expect(mid.opacity).toBe(1);
    expect(mid.scale).toBeGreaterThan(0.9);
    expect(emotionIconFrame('heart', 0, 1000).visible).toBe(true);
    expect(emotionIconFrame('heart', 1000, 1000).visible).toBe(false);
    expect(emotionIconFrame('heart', -1, 1000).visible).toBe(false);
  });

  it('un-squeezes 1024×1024 anamorphic backgrounds to 16:9 (720p & 1080p)', () => {
    const at720 = anamorphicUnSqueeze({ viewportWidth: 1280, viewportHeight: 720 });
    expect(at720.stretchX).toBeCloseTo(16 / 9, 6);
    expect(at720.scaleX).toBeCloseTo(1.25, 6);
    expect(at720.scaleY).toBeCloseTo(0.703125, 6);
    expect(at720.displayWidth).toBeCloseTo(1280, 5);
    expect(at720.displayHeight).toBeCloseTo(720, 5);
    expect(at720.offsetX).toBeCloseTo(0, 5);
    expect(at720.offsetY).toBeCloseTo(0, 5);

    const at1080 = anamorphicUnSqueeze({ viewportWidth: 1920, viewportHeight: 1080 });
    expect(at1080.scaleX).toBeCloseTo(1.875, 6);
    expect(at1080.scaleY).toBeCloseTo(1080 / 1024, 6);
    expect(at1080.displayWidth).toBeCloseTo(1920, 5);
    expect(at1080.displayHeight).toBeCloseTo(1080, 5);
  });

  it('keeps non-anamorphic 16:9 textures unstretched', () => {
    const plain = anamorphicUnSqueeze({
      textureWidth: 1920,
      textureHeight: 1080,
      anamorphic: false,
      viewportWidth: 1280,
      viewportHeight: 720,
    });
    expect(plain.stretchX).toBe(1);
    expect(plain.scaleX).toBeCloseTo(1280 / 1920, 6);
    expect(plain.scaleY).toBeCloseTo(720 / 1080, 6);
  });
});

// ---------------------------------------------------------------------------
// virtualClock — 60 Hz determinism, Unity f32 math, heap bypass, cap, yields
// ---------------------------------------------------------------------------

describe('virtualClock — 60 Hz fixed-step determinism', () => {
  it('advances exactly 1/60 s per step with rounded story milliseconds', () => {
    const clock = new VirtualClock({ yieldFn: async () => {} });
    expect(clock.frameIndex).toBe(0);
    expect(clock.nowMs).toBe(0);
    clock.step();
    expect(clock.frameIndex).toBe(1);
    expect(clock.nowMs).toBe(17);
    clock.advanceFrames(29);
    expect(clock.frameIndex).toBe(30);
    expect(clock.nowMs).toBe(500);
    clock.advanceFrames(30);
    expect(clock.nowMs).toBe(1000);
    expect(storyMillis(30)).toBe(500);
  });

  it('reproduces the Unity float32 WaitForSeconds frame math', () => {
    expect(framesForSeconds(0.2)).toBe(12);
    expect(framesForSeconds(0.5)).toBe(30);
    expect(framesForSeconds(0.75)).toBe(46);
    expect(framesForSeconds(2)).toBe(121);
    expect(framesForSeconds(30)).toBe(1801);
    expect(VirtualClock.framesFor(0.75)).toBe(46);
    expect(msToFrameCount(500)).toBe(30);
    expect(VirtualClock.millisAtFrame(30)).toBe(500);
  });

  it('fires timers deterministically at their due frames', () => {
    const run = () => {
      const clock = new VirtualClock({ yieldFn: async () => {} });
      const log: Array<[number, number]> = [];
      clock.schedule((nowMs) => {
        log.push([0, nowMs]);
        clock.schedule((nested) => log.push([1, nested]), 100);
      }, 250);
      clock.schedule((nowMs) => log.push([2, nowMs]), 500);
      clock.advanceFrames(60);
      return log;
    };
    const first = run();
    const second = run();
    expect(first).toEqual(second);
    expect(first[0]).toEqual([0, 250]);
    expect(first).toContainEqual([1, 350]);
    expect(first).toContainEqual([2, 500]);
    expect(first).toHaveLength(3);
  });

  it('bypasses the heap scan when no timer is due', () => {
    const clock = new VirtualClock({ yieldFn: async () => {} });
    clock.advanceFrames(10);
    expect(clock.profile.heapScanBypasses).toBe(10);
    expect(clock.profile.timerFires).toBe(0);
    expect(clock.pendingTimers).toBe(0);
  });

  it('caps same-frame timer continuations at SAME_FRAME_TIMER_CAP', () => {
    const clock = new VirtualClock({ yieldFn: async () => {} });
    let count = 0;
    const tick = () => {
      count += 1;
      clock.schedule(tick, 0);
    };
    clock.schedule(tick, 0);
    clock.step();
    expect(SAME_FRAME_TIMER_CAP).toBe(1024);
    expect(count).toBe(SAME_FRAME_TIMER_CAP);
    expect(clock.profile.sameFrameCapHits).toBe(1);
  });

  it('cancels pending timers lazily', () => {
    const clock = new VirtualClock({ yieldFn: async () => {} });
    let called = 0;
    const handle = clock.schedule(() => {
      called += 1;
    }, 100);
    expect(clock.pendingTimers).toBe(1);
    clock.cancel(handle);
    clock.advanceFrames(30);
    expect(called).toBe(0);
    expect(clock.pendingTimers).toBe(0);
  });

  it('supports seconds-based schedules through the Unity f32 accumulator', () => {
    const clock = new VirtualClock({ yieldFn: async () => {} });
    let firedAt = -1;
    clock.scheduleSeconds(() => {
      firedAt = clock.nowMs;
    }, 0.75);
    clock.advanceFrames(45);
    expect(firedAt).toBe(-1);
    clock.step();
    expect(firedAt).toBe(storyMillis(46));
  });

  it('yields through MessageChannel in stepAsync / advanceFramesAsync', async () => {
    const yieldFn = createMessageChannelYield();
    await yieldFn();
    const clock = new VirtualClock();
    let fired = 0;
    clock.schedule(() => {
      fired += 1;
    }, 50);
    await clock.advanceFramesAsync(10);
    expect(fired).toBe(1);
    expect(clock.frameIndex).toBe(10);
    expect(clock.nowMs).toBe(167);
  });
});

// ---------------------------------------------------------------------------
// bridgeClient — 16-byte LE binary frame sender (kinds 1–4)
// ---------------------------------------------------------------------------

describe('bridgeClient — /bridge/rs-stream binary framing', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5]);

  it('encodes kind 2 pipe frames with a 16-byte LE header', () => {
    const packet = encodePipeFramePacket(7, payload, true);
    expect(packet.byteLength).toBe(BRIDGE_HEADER_BYTES + payload.byteLength);
    const header = decodeBridgeHeader(packet, 0);
    expect(header.streamId).toBe(7);
    expect(header.kind).toBe(BridgeFrameKind.PipeFrame);
    expect(header.flags).toBe(BRIDGE_PIPE_FLAG_DEDUP);
    expect(header.reserved).toBe(0);
    expect(header.offsetOrCountOrSeq).toBe(1n);
    expect(Array.from(packet.subarray(BRIDGE_HEADER_BYTES))).toEqual([1, 2, 3, 4, 5]);

    // Little-endian u32 streamId at bytes 0..4.
    expect(packet[0]).toBe(7);
    expect(packet[1]).toBe(0);
    expect(packet[2]).toBe(0);
    expect(packet[3]).toBe(0);
    expect(packet[4]).toBe(BridgeFrameKind.PipeFrame);
    expect(packet[5]).toBe(BRIDGE_PIPE_FLAG_DEDUP);
    expect(packet[6]).toBe(0);
    expect(packet[7]).toBe(0);
  });

  it('encodes kind 3 repeat frames as a 16-byte header with the repeat count', () => {
    const repeat = encodeRepeatFramePacket(9, 3);
    expect(repeat.byteLength).toBe(BRIDGE_HEADER_BYTES);
    const header = decodeBridgeHeader(repeat);
    expect(header.streamId).toBe(9);
    expect(header.kind).toBe(BridgeFrameKind.RepeatFrame);
    expect(header.flags).toBe(0);
    expect(header.reserved).toBe(0);
    expect(header.offsetOrCountOrSeq).toBe(3n);
    expect(repeat[8]).toBe(3);
    expect(repeat[9]).toBe(0);
  });

  it('encodes kind 1 write-file packets at an explicit or append offset', () => {
    const append = encodeWriteFilePacket(2, BRIDGE_APPEND_OFFSET, payload);
    const header = decodeBridgeHeader(append);
    expect(header.kind).toBe(BridgeFrameKind.WriteFileAt);
    expect(header.streamId).toBe(2);
    expect(header.offsetOrCountOrSeq).toBe(0xffff_ffff_ffff_ffffn);
    expect(Array.from(append.subarray(BRIDGE_HEADER_BYTES))).toEqual([1, 2, 3, 4, 5]);

    const atOffset = encodeWriteFilePacket(2, 4096n, payload);
    expect(decodeBridgeHeader(atOffset).offsetOrCountOrSeq).toBe(4096n);
    expect(atOffset[8]).toBe(0);
    expect(atOffset[9]).toBe(16);
  });

  it('encodes kind 4 chunked frames with FIRST/LAST flags and sequence numbers', () => {
    const big = new Uint8Array(1000);
    for (let i = 0; i < big.length; i += 1) big[i] = i % 251;

    const packets = encodeChunkedFramePackets(5, big, 256);
    expect(packets).toHaveLength(4);

    const reassembled = new Uint8Array(1000);
    let offset = 0;
    packets.forEach((packet, seq) => {
      const header = decodeBridgeHeader(packet);
      expect(header.streamId).toBe(5);
      expect(header.kind).toBe(BridgeFrameKind.PipeFrameChunk);
      expect(header.reserved).toBe(0);
      expect(header.offsetOrCountOrSeq).toBe(BigInt(seq));
      expect(header.flags).toBe(seq === 0 ? 0x01 : seq === packets.length - 1 ? 0x02 : 0);
      const body = packet.subarray(BRIDGE_HEADER_BYTES);
      reassembled.set(body, offset);
      offset += body.byteLength;
    });
    expect(offset).toBe(1000);
    expect(Array.from(reassembled)).toEqual(Array.from(big));

    const single = encodeChunkedFramePackets(5, payload, 256);
    expect(single).toHaveLength(1);
    expect(decodeBridgeHeader(must(single[0])).flags).toBe(0x03);
  });

  it('sends kind 2 / 4 / 3 / 1 packets through BinaryFrameSender with stats', () => {
    const sent: Uint8Array[] = [];
    const sender = new BinaryFrameSender(
      (packet) => {
        sent.push(packet);
      },
      { streamId: 11, chunkBytes: 256, dedup: true },
    );

    expect(sender.sendFrame(new Uint8Array(100))).toBe(1);
    expect(sender.sendFrame(new Uint8Array(600))).toBe(3);
    expect(sender.sendRepeat(5)).toBe(1);
    expect(sender.sendWriteFile(BRIDGE_APPEND_OFFSET, new Uint8Array([9, 9]))).toBe(1);

    expect(sent).toHaveLength(6);
    expect(sent.map((packet) => decodeBridgeHeader(packet).kind)).toEqual([
      BridgeFrameKind.PipeFrame,
      BridgeFrameKind.PipeFrameChunk,
      BridgeFrameKind.PipeFrameChunk,
      BridgeFrameKind.PipeFrameChunk,
      BridgeFrameKind.RepeatFrame,
      BridgeFrameKind.WriteFileAt,
    ]);
    expect(decodeBridgeHeader(must(sent[0])).flags).toBe(BRIDGE_PIPE_FLAG_DEDUP);
    expect(decodeBridgeHeader(must(sent[1])).offsetOrCountOrSeq).toBe(0n);
    expect(decodeBridgeHeader(must(sent[3])).offsetOrCountOrSeq).toBe(2n);
    expect(decodeBridgeHeader(must(sent[4])).offsetOrCountOrSeq).toBe(5n);

    const stats = sender.stats;
    expect(stats.frames).toBe(2);
    expect(stats.chunks).toBe(3);
    expect(stats.repeatPackets).toBe(1);
    expect(stats.repeatedFrames).toBe(5);
    expect(stats.writeFilePackets).toBe(1);
    expect(stats.packets).toBe(6);
    expect(stats.bytes).toBeGreaterThan(0);
  });

  it('rejects invalid stream ids and appends the bridge token', () => {
    expect(() => new BinaryFrameSender(() => undefined, { streamId: -1 })).toThrow(RangeError);
    expect(withBridgeToken('ws://127.0.0.1:1/bridge/rs-stream', 'abcd')).toBe(
      'ws://127.0.0.1:1/bridge/rs-stream?token=abcd',
    );
    expect(withBridgeToken('ws://127.0.0.1:1/bridge/rs-stream?x=1', 'abcd')).toBe(
      'ws://127.0.0.1:1/bridge/rs-stream?x=1&token=abcd',
    );
  });
});

// ---------------------------------------------------------------------------
// theme/tokens — MyGO Theme v3.2.1 tokens, 9-band accents, font stack
// ---------------------------------------------------------------------------

describe('theme tokens — MyGO Theme v3.2.1', () => {
  it('locks the MyGO palette and 16:9 reference geometry', () => {
    expect(THEME_VERSION).toBe('3.2.1');
    expect(STAGE_ASPECT).toBeCloseTo(16 / 9, 10);
    expect(COLOR_TOKENS.brandPinkPrimary).toBe('#FF3B72');
    expect(COLOR_TOKENS.brandPinkHighlight).toBe('#FF5081');
    expect(COLOR_TOKENS.dialogueText).toBe('#505050');
    expect(COLOR_TOKENS.halftoneDot).toBe('#BEBEBE');
    expect(DEFAULT_ACCENT.primary).toBe('#FF3B72');
    expect(DEFAULT_ACCENT.highlight).toBe('#FF5081');

    expect(DIALOGUE_BOX_1080).toMatchObject({
      w: 1566,
      h: 223,
      x: 177,
      bottom: 57,
      radius: 32,
      padY: 38,
      padX: 43,
      border: 1.5,
      shadowY: 4,
      fontSize: 41,
      lineHeight: 51,
    });
    expect(DIALOGUE_BOX_720).toMatchObject({
      w: 1044,
      h: 149,
      x: 118,
      bottom: 38,
      radius: 22,
      padY: 25,
      padX: 29,
      border: 1,
      shadowY: 3,
      fontSize: 28,
      lineHeight: 34,
    });
    expect(DIALOGUE_BOX_720.w / DIALOGUE_BOX_1080.w).toBeCloseTo(2 / 3, 3);
  });

  it('locks the diagonal nameplate pill and tilted ±1° double-pill choices', () => {
    expect(NAMEPLATE_SKEW_DEG).toBe(0);
    expect(NAMEPLATE_GRADIENT_ANGLE_DEG).toBe(135);
    expect(NAMEPLATE_GRADIENT_SPLIT_PCT).toBe(20);
    expect(NAMEPLATE_1080).toMatchObject({
      h: 71,
      minW: 475,
      maxW: 760,
      offsetX: -5,
      offsetTop: -62,
      border: 3.5,
      padLeft: 32,
      padRight: 81,
      fontSize: 48,
      textStroke: 4,
    });
    expect(NAMEPLATE_720.h).toBe(47);
    expect(NAMEPLATE_720.minW).toBe(317);

    expect(CHOICE_RIBBON_1080).toMatchObject({
      outerH: 102,
      innerH: 75,
      padX: 54,
      fontSize: 38,
      enterSlideX: 225,
      outerRotateDeg: -1,
      innerCounterRotateDeg: 1,
    });
    expect(CHOICE_RIBBON_720).toMatchObject({
      outerH: 68,
      innerH: 50,
      padX: 36,
      fontSize: 26,
      enterSlideX: 150,
      outerRotateDeg: -1,
      innerCounterRotateDeg: 1,
    });
  });

  it('themes all 9 bands dynamically via CSS variables', () => {
    expect(BAND_ACCENT_LIST).toHaveLength(9);
    expect(Object.keys(BAND_ACCENTS)).toHaveLength(9);
    // Band 45 (MyGO!!!!!) resolves to its canonical band accent (#3388BB); the
    // #FF3B72 / #FF5081 DEFAULT_ACCENT stays the UI fallback when no band is given.
    expect(accentForBand(45)).toEqual(BAND_ACCENTS[45]);
    expect(accentForBand(45).primary).toBe('#3388BB');
    expect(accentForBand(45).highlight).toBe('#FF5081');
    expect(accentForBand(undefined)).toBe(DEFAULT_ACCENT);
    expect(accentForBand(null)).toBe(DEFAULT_ACCENT);
    expect(accentForBand(999_999)).toBe(DEFAULT_ACCENT);
    for (const accent of BAND_ACCENT_LIST) {
      expect(accent.primary).toMatch(/^#[0-9A-F]{6}$/);
      expect(accent.highlight).toMatch(/^#[0-9A-F]{6}$/);
      expect(accent.textStroke).toMatch(/^#[0-9A-F]{6}$/);
      expect(accent.bandId).toBeGreaterThan(0);
    }

    const vars = accentCssVars(DEFAULT_ACCENT);
    expect(vars['--bt-accent-primary']).toBe('#FF3B72');
    expect(vars['--bt-accent-highlight']).toBe('#FF5081');
    expect(vars['--bt-choice-outer-bg']).toBe('rgba(255, 59, 114, 0.9)');

    const written = new Map<string, string>();
    const target = {
      style: {
        setProperty: (name: string, value: string) => {
          written.set(name, value);
        },
      },
    };
    applyBandAccent(target, 45);
    expect(written.get('--bt-accent-primary')).toBe('#3388BB');
    expect(written.get('--bt-accent-highlight')).toBe('#FF5081');
    applyBandAccent(target, undefined);
    expect(written.get('--bt-accent-primary')).toBe('#FF3B72');
    expect(written.get('--bt-accent-highlight')).toBe('#FF5081');
  });

  it('resolves 1920×1080 and 1280×720 token sets + CSS variables', () => {
    const at1080 = resolveThemeLayout(1920, 1080);
    expect(at1080.kind).toBe('1080p');
    expect(at1080.scale).toBe(1);
    expect(at1080.dialogueBox).toEqual(DIALOGUE_BOX_1080);
    expect(at1080.nameplate).toEqual(NAMEPLATE_1080);
    expect(at1080.choiceRibbon).toEqual(CHOICE_RIBBON_1080);

    const at720 = resolveThemeLayout(1280, 720);
    expect(at720.kind).toBe('720p');
    expect(at720.scale).toBe(0.5);
    expect(at720.dialogueBox).toEqual(DIALOGUE_BOX_720);

    const custom = resolveThemeLayout(960, 540);
    expect(custom.kind).toBe('custom');
    expect(custom.scale).toBeCloseTo(0.5, 6);
    expect(custom.dialogueBox.w).toBeCloseTo(1566 * 0.5, 2);

    const vars1080 = stageCssVars(at1080);
    expect(vars1080['--bt-box-w']).toBe('1566px');
    expect(vars1080['--bt-box-h']).toBe('223px');
    expect(vars1080['--bt-nameplate-h']).toBe('71px');
    expect(vars1080['--bt-choice-outer-h']).toBe('102px');
    const vars720 = stageCssVars(at720);
    expect(vars720['--bt-box-w']).toBe('1044px');
    expect(vars720['--bt-nameplate-h']).toBe('47px');
  });

  it('uses only SIL OFL font families (never OPPOSans-R)', () => {
    expect(FONT_STACK).toContain('JiangChengYuanTi 500W');
    expect(FONT_STACK).toContain('Resource Han Rounded CN');
    expect(FONT_STACK).toContain('Source Han Serif CN');
    expect(FONT_STACK).toContain('sans-serif');
    expect(FONT_STACK).not.toContain('OPPOSans');
  });

  it('ships halftone / meteor / shooting-star SVG motifs and deterministic curves', () => {
    expect(HALFTONE_MOTIF.markup).toContain('<circle');
    expect(HALFTONE_MOTIF.markup).toContain('#BEBEBE');
    expect(METEOR_MOTIF.markup).toContain('<svg');
    expect(METEOR_MOTIF.markup).toContain('#FFFFFF');
    expect(SHOOTING_STAR_MOTIF.markup).toContain('<svg');
    expect(svgDataUri(HALFTONE_MOTIF).startsWith('url("data:image/svg+xml,')).toBe(true);

    expect(continueIndicatorPose(0)).toMatchObject({
      scaleX: 3.2,
      scaleY: 3,
      translateY: 0,
      rotateDeg: 0,
    });
    expect(continueIndicatorPose(500).translateY).toBeCloseTo(-6, 5);
    expect(continueIndicatorPose(500).rotateDeg).toBeCloseTo(20, 5);
    expect(continueIndicatorPose(1000)).toEqual(continueIndicatorPose(0));

    expect(choiceEnterProgress(0, 350)).toBe(0);
    expect(choiceEnterProgress(350, 350)).toBe(1);
    expect(choiceEnterProgress(175, 350)).toBeGreaterThan(0);

    expect(typewriterVisibleChars(10, 0)).toBe(0);
    expect(typewriterVisibleChars(10, 36)).toBe(2);
    expect(typewriterVisibleChars(10, 108, 108)).toBe(2);
    expect(typewriterVisibleChars(10, 99_999)).toBe(10);
  });
});
