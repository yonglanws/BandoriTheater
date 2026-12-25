/**
 * Deterministic GBP special-effect + emotion-icon + background transform math.
 *
 * Covers all 16 official `specialEffectData` types (`GBP_EFFECT_TYPES`), the
 * 10 `EMOTION_ICONS`, and the 1024×1024 → 16:9 anamorphic un-squeeze transform
 * for GBP backgrounds. Pure TS: no PixiJS / DOM dependencies so the controller
 * runs identically in headless tests and in the renderer.
 */
import {
  EMOTION_ICONS,
  GBP_EFFECT_MYGO_MOOD_FADE_SEC,
  GBP_EFFECT_TYPE_INFO,
  GBP_EFFECT_TYPES,
  type EmotionIcon,
  type GbpEffectKind,
  type GbpEffectType,
} from '../../common/storySchema.js';
import { clamp01, shakeOffset } from '../camera/cameraController.js';

export const EFFECT_MYGO_MOOD_FADE_SEC = GBP_EFFECT_MYGO_MOOD_FADE_SEC;

/** Every official effect kind in `effectType` order. */
export const EFFECT_KINDS: readonly GbpEffectKind[] = GBP_EFFECT_TYPES.map(
  (effectType) => GBP_EFFECT_TYPE_INFO[effectType].kind,
);

export type EffectLayer =
  'fade' | 'shake' | 'background' | 'banner' | 'flashback' | 'transition' | 'prefab' | 'noop';

export interface EffectDescriptor {
  readonly effectType: GbpEffectType;
  readonly kind: GbpEffectKind;
  readonly layer: EffectLayer;
  readonly defaultDurationSec: number;
  readonly blocking: boolean;
  readonly usesStringVal: boolean;
  readonly usesStringValSub: boolean;
  readonly usesAnimationTrigger: boolean;
  readonly description: string;
}

const EFFECT_LAYER: Readonly<Record<GbpEffectKind, EffectLayer>> = {
  blackIn: 'fade',
  blackOut: 'fade',
  whiteIn: 'fade',
  whiteOut: 'fade',
  shakeScreen: 'shake',
  shakeWindow: 'shake',
  changeBackground: 'background',
  telop: 'banner',
  flashbackIn: 'flashback',
  flashbackOut: 'flashback',
  reserved11: 'noop',
  transitionClear: 'transition',
  transitionReset: 'transition',
  sceneOverlayReset: 'transition',
  startEffectPrefab: 'prefab',
  stopEffectPrefab: 'prefab',
};

const EFFECT_BLOCKING_KINDS: ReadonlySet<GbpEffectKind> = new Set<GbpEffectKind>([
  'blackIn',
  'blackOut',
  'whiteIn',
  'whiteOut',
  'changeBackground',
  'flashbackIn',
  'flashbackOut',
]);

/** Descriptor table for all 16 GBP special-effect types. */
export const EFFECT_DESCRIPTORS: Readonly<Record<GbpEffectType, EffectDescriptor>> = Object.freeze(
  Object.fromEntries(
    GBP_EFFECT_TYPES.map((effectType) => {
      const info = GBP_EFFECT_TYPE_INFO[effectType];
      const descriptor: EffectDescriptor = Object.freeze({
        effectType,
        kind: info.kind,
        layer: EFFECT_LAYER[info.kind],
        defaultDurationSec: info.defaultDurationSec,
        blocking: EFFECT_BLOCKING_KINDS.has(info.kind),
        usesStringVal: info.usesStringVal,
        usesStringValSub: info.usesStringValSub,
        usesAnimationTrigger: info.usesAnimationTrigger,
        description: info.description,
      });
      return [effectType, descriptor];
    }),
  ),
) as Readonly<Record<GbpEffectType, EffectDescriptor>>;

export function isGbpEffectType(value: number): value is GbpEffectType {
  return Number.isInteger(value) && value >= 1 && value <= 16;
}

export function effectDescriptor(effectType: GbpEffectType): EffectDescriptor {
  return EFFECT_DESCRIPTORS[effectType];
}

/**
 * Resolve an effect's duration: `undefined` / NaN → the official GBP default;
 * an explicit `0` stays `0` (instant, e.g. `changeBackground` or prefab cues).
 */
export function resolveEffectDuration(effectType: GbpEffectType, durationSec?: number): number {
  if (durationSec === undefined || Number.isNaN(durationSec)) {
    return GBP_EFFECT_TYPE_INFO[effectType].defaultDurationSec;
  }
  if (!Number.isFinite(durationSec)) {
    return GBP_EFFECT_TYPE_INFO[effectType].defaultDurationSec;
  }
  return Math.max(0, durationSec);
}

/** MyGO mood fades (blackIn/blackOut) use 1.5 s instead of the classic 0.5 s. */
export function mygoMoodFadeDuration(effectType: GbpEffectType): number {
  const kind = GBP_EFFECT_TYPE_INFO[effectType].kind;
  if (kind === 'blackIn' || kind === 'blackOut') return EFFECT_MYGO_MOOD_FADE_SEC;
  return GBP_EFFECT_TYPE_INFO[effectType].defaultDurationSec;
}

// ---------------------------------------------------------------------------
// Emotion icons (all 10 `EMOTION_ICONS`)
// ---------------------------------------------------------------------------

export interface EmotionIconSpec {
  readonly icon: EmotionIcon;
  /** Unicode fallback glyph for the DOM overlay. */
  readonly glyph: string;
  readonly color: string;
  readonly accent: string;
  /** Clean-room 24×24 vector path (stroke/fill) rendered by the overlay SVG. */
  readonly svgPath: string;
  /** Anchor offset in logical 1280×720 px relative to the actor head. */
  readonly anchorDx: number;
  readonly anchorDy: number;
}

export const EMOTION_ICON_SPECS: Readonly<Record<EmotionIcon, EmotionIconSpec>> = {
  sweat: {
    icon: 'sweat',
    glyph: '💧',
    color: '#7FD4FF',
    accent: '#E9F8FF',
    svgPath: 'M12 2 C12 2 5 10 5 15 A7 7 0 0 0 19 15 C19 10 12 2 12 2 Z',
    anchorDx: 74,
    anchorDy: -128,
  },
  exclaim: {
    icon: 'exclaim',
    glyph: '！',
    color: '#FF3B72',
    accent: '#FFEE55',
    svgPath: 'M10 2 H14 L13 15 H11 Z M10 18 H14 V22 H10 Z',
    anchorDx: 82,
    anchorDy: -146,
  },
  question: {
    icon: 'question',
    glyph: '？',
    color: '#6C8CFF',
    accent: '#FFFFFF',
    svgPath: 'M7 8 A5 5 0 1 1 14 12 C12.5 13 12 14 12 16 M10 19 H14 V22 H10 Z',
    anchorDx: 78,
    anchorDy: -150,
  },
  heart: {
    icon: 'heart',
    glyph: '♥',
    color: '#FF5081',
    accent: '#FFD1E0',
    svgPath: 'M12 21 C12 21 3 14 3 8 A5 5 0 0 1 12 5 A5 5 0 0 1 21 8 C21 14 12 21 12 21 Z',
    anchorDx: 80,
    anchorDy: -138,
  },
  anger: {
    icon: 'anger',
    glyph: '💢',
    color: '#FF4D3B',
    accent: '#FFE08A',
    svgPath: 'M4 4 L10 10 M10 4 L4 10 M14 4 L20 10 M20 4 L14 10 M6 16 H18',
    anchorDx: 84,
    anchorDy: -140,
  },
  sparkle: {
    icon: 'sparkle',
    glyph: '✨',
    color: '#FFEE55',
    accent: '#FFFFFF',
    svgPath: 'M12 2 L14.5 9.5 L22 12 L14.5 14.5 L12 22 L9.5 14.5 L2 12 L9.5 9.5 Z',
    anchorDx: 88,
    anchorDy: -152,
  },
  music: {
    icon: 'music',
    glyph: '♪',
    color: '#33DDAA',
    accent: '#E4FFF7',
    svgPath:
      'M9 18 V5 L20 3 V16 M9 18 A3 3 0 1 1 3 18 A3 3 0 0 1 9 18 M20 16 A3 3 0 1 1 14 16 A3 3 0 0 1 20 16',
    anchorDx: 86,
    anchorDy: -148,
  },
  gloom: {
    icon: 'gloom',
    glyph: '☁',
    color: '#8A93B5',
    accent: '#D7DBEF',
    svgPath: 'M5 9 C5 5 8 3 12 3 C16 3 19 5 19 9 V14 H5 Z M8 17 V21 M12 17 V21 M16 17 V21',
    anchorDx: 70,
    anchorDy: -150,
  },
  idea: {
    icon: 'idea',
    glyph: '💡',
    color: '#FFC93C',
    accent: '#FFF6C9',
    svgPath: 'M9 18 H15 M10 21 H14 M12 2 A7 7 0 0 0 8 15 V17 H16 V15 A7 7 0 0 0 12 2 Z',
    anchorDx: 76,
    anchorDy: -156,
  },
  dots: {
    icon: 'dots',
    glyph: '…',
    color: '#A9A9B8',
    accent: '#FFFFFF',
    svgPath: 'M4 10 H7 V14 H4 Z M10.5 10 H13.5 V14 H10.5 Z M17 10 H20 V14 H17 Z',
    anchorDx: 72,
    anchorDy: -132,
  },
};

export interface EmotionIconFrame {
  readonly icon: EmotionIcon;
  readonly visible: boolean;
  readonly scale: number;
  readonly opacity: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly rotationDeg: number;
}

const EMOTION_POP_IN_MS = 120;
const EMOTION_FADE_OUT_MS = 150;
const EMOTION_BOB_PERIOD_MS = 600;

/** Deterministic pop-in / bob / fade-out animation for an emotion icon. */
export function emotionIconFrame(
  icon: EmotionIcon,
  elapsedMs: number,
  durationMs: number,
): EmotionIconFrame {
  const spec = EMOTION_ICON_SPECS[icon];
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
    return {
      icon,
      visible: false,
      scale: 0,
      opacity: 0,
      offsetX: spec.anchorDx,
      offsetY: spec.anchorDy,
      rotationDeg: 0,
    };
  }
  if (elapsedMs < 0 || elapsedMs >= durationMs) {
    return {
      icon,
      visible: false,
      scale: 0,
      opacity: 0,
      offsetX: spec.anchorDx,
      offsetY: spec.anchorDy,
      rotationDeg: 0,
    };
  }
  const popIn = clamp01(elapsedMs / EMOTION_POP_IN_MS);
  const overshoot = popIn < 1 ? 0.6 + 0.55 * Math.sin(Math.PI * popIn) : 1;
  const fadeOut = clamp01((durationMs - elapsedMs) / EMOTION_FADE_OUT_MS);
  const bob = Math.sin((elapsedMs / EMOTION_BOB_PERIOD_MS) * Math.PI * 2) * 4;
  const tilt = Math.sin((elapsedMs / EMOTION_BOB_PERIOD_MS) * Math.PI * 2) * 6;
  return {
    icon,
    visible: true,
    scale: Math.max(0, overshoot),
    opacity: fadeOut,
    offsetX: spec.anchorDx,
    offsetY: spec.anchorDy + bob,
    rotationDeg: tilt,
  };
}

// ---------------------------------------------------------------------------
// Background 1024×1024 → 16:9 anamorphic un-squeeze
// ---------------------------------------------------------------------------

export const BACKGROUND_TEXTURE_SIZE = 1024;
export const BACKGROUND_DISPLAY_ASPECT = 16 / 9;

export interface AnamorphicUnSqueezeParams {
  /** Source texture width (GBP full backgrounds are 1024). */
  readonly textureWidth?: number;
  readonly textureHeight?: number;
  /** `true` → the square texture stores a horizontally squeezed 16:9 image. */
  readonly anamorphic?: boolean;
  readonly displayAspectRatio?: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface AnamorphicTransform {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
  /** Horizontal un-squeeze stretch factor (`16/9` for 1024×1024 anamorphic). */
  readonly stretchX: number;
  readonly aspect: number;
}

/**
 * Compute the cover-fit un-squeeze transform for a GBP background.
 *
 * 1024×1024 anamorphic → 1280×720 gives `scaleX = 1.25`, `scaleY = 0.703125`
 * (a 16:9 quad exactly filling the viewport, no cropping).
 */
export function anamorphicUnSqueeze(params: AnamorphicUnSqueezeParams): AnamorphicTransform {
  const tw = params.textureWidth ?? BACKGROUND_TEXTURE_SIZE;
  const th = params.textureHeight ?? BACKGROUND_TEXTURE_SIZE;
  const anamorphic = params.anamorphic ?? true;
  const targetAspect = params.displayAspectRatio ?? BACKGROUND_DISPLAY_ASPECT;
  const sourceAspect = tw / th;
  const stretchX = anamorphic ? targetAspect / sourceAspect : 1;
  const naturalWidth = tw * stretchX;
  const naturalHeight = th;
  const cover = Math.max(
    params.viewportWidth / Math.max(1e-4, naturalWidth),
    params.viewportHeight / Math.max(1e-4, naturalHeight),
  );
  const scaleX = cover * stretchX;
  const scaleY = cover;
  const displayWidth = tw * scaleX;
  const displayHeight = th * scaleY;
  return {
    scaleX,
    scaleY,
    displayWidth,
    displayHeight,
    offsetX: (params.viewportWidth - displayWidth) / 2,
    offsetY: (params.viewportHeight - displayHeight) / 2,
    stretchX,
    aspect: anamorphic ? targetAspect : sourceAspect,
  };
}

// ---------------------------------------------------------------------------
// EffectController
// ---------------------------------------------------------------------------

export interface EffectTrigger {
  readonly effectType: GbpEffectType;
  readonly stringVal?: string;
  readonly stringValSub?: string;
  readonly animationTriggerName?: string;
  /** `undefined` → GBP default; explicit `0` → instant. */
  readonly durationSec?: number;
  readonly strength?: number;
  readonly seed?: number;
}

export interface ActiveEffectRuntime {
  readonly id: number;
  readonly effectType: GbpEffectType;
  readonly kind: GbpEffectKind;
  readonly startMs: number;
  readonly durationMs: number;
  readonly stringVal: string;
  readonly stringValSub: string;
  readonly animationTriggerName: string;
  readonly strength: number;
  readonly seed: number;
}

export interface EffectShakeState {
  readonly x: number;
  readonly y: number;
  readonly strength: number;
  readonly active: boolean;
}

export interface EffectTelopState {
  readonly text: string;
  readonly progress: number;
  readonly alpha: number;
  readonly visible: boolean;
}

export interface EffectBackgroundState {
  readonly bundle: string;
  readonly bgId: string;
  readonly progress: number;
}

export interface EffectSample {
  readonly nowMs: number;
  readonly blackAlpha: number;
  readonly whiteAlpha: number;
  readonly flashback: boolean;
  readonly flashbackAmount: number;
  readonly screenShake: EffectShakeState;
  readonly windowShake: EffectShakeState;
  readonly backgroundChange: EffectBackgroundState | null;
  readonly telop: EffectTelopState | null;
  readonly prefabs: readonly string[];
  readonly transitionClearCount: number;
  readonly transitionResetCount: number;
  readonly sceneOverlayResetCount: number;
  readonly active: readonly ActiveEffectRuntime[];
  readonly blocking: boolean;
}

type FadeMode = 'clear' | 'in' | 'out';

interface FadeChannel {
  mode: FadeMode;
  startMs: number;
  durationMs: number;
}

interface FlashbackChannel {
  mode: 'off' | 'in' | 'out' | 'on';
  startMs: number;
  durationMs: number;
}

const EMPTY_SHAKE: EffectShakeState = Object.freeze({
  x: 0,
  y: 0,
  strength: 0,
  active: false,
});

const TELOP_FADE_IN_MS = 400;
const TELOP_FADE_OUT_MS = 400;

function fadeAlpha(channel: FadeChannel, nowMs: number): number {
  if (channel.mode === 'clear') return 0;
  const progress =
    channel.durationMs <= 0 ? 1 : clamp01((nowMs - channel.startMs) / channel.durationMs);
  return channel.mode === 'in' ? 1 - progress : progress;
}

function flashbackAmount(channel: FlashbackChannel, nowMs: number): number {
  switch (channel.mode) {
    case 'off':
      return 0;
    case 'on':
      return 1;
    case 'in':
      return channel.durationMs <= 0 ? 1 : clamp01((nowMs - channel.startMs) / channel.durationMs);
    case 'out': {
      if (channel.durationMs <= 0) return 0;
      return 1 - clamp01((nowMs - channel.startMs) / channel.durationMs);
    }
    default:
      return 0;
  }
}

/**
 * Deterministic state machine for all 16 GBP special effects. Feed it
 * `trigger()` calls from the timeline player and sample `sample(nowMs)` once
 * per 60 Hz frame.
 */
export class EffectController {
  private nextId = 1;
  private active: ActiveEffectRuntime[] = [];
  private black: FadeChannel = { mode: 'clear', startMs: 0, durationMs: 0 };
  private white: FadeChannel = { mode: 'clear', startMs: 0, durationMs: 0 };
  private flashback: FlashbackChannel = { mode: 'off', startMs: 0, durationMs: 0 };
  private background: {
    bundle: string;
    bgId: string;
    startMs: number;
    durationMs: number;
  } | null = null;
  private telop: { text: string; startMs: number; durationMs: number } | null = null;
  private readonly prefabs = new Set<string>();
  private transitionClearCount = 0;
  private transitionResetCount = 0;
  private sceneOverlayResetCount = 0;

  /** Trigger one effect at virtual time `nowMs`; returns its runtime record. */
  trigger(trigger: EffectTrigger, nowMs: number): ActiveEffectRuntime {
    if (!isGbpEffectType(trigger.effectType)) {
      throw new RangeError(`Unknown GBP effectType: ${String(trigger.effectType)}`);
    }
    const effectType = trigger.effectType;
    const kind = GBP_EFFECT_TYPE_INFO[effectType].kind;
    const durationSec = resolveEffectDuration(effectType, trigger.durationSec);
    const runtime: ActiveEffectRuntime = {
      id: this.nextId,
      effectType,
      kind,
      startMs: nowMs,
      durationMs: durationSec * 1000,
      stringVal: trigger.stringVal ?? '',
      stringValSub: trigger.stringValSub ?? '',
      animationTriggerName: trigger.animationTriggerName ?? '',
      strength: trigger.strength ?? 1,
      seed: trigger.seed ?? effectType,
    };
    this.nextId += 1;
    this.active.push(runtime);

    const durationMs = runtime.durationMs;
    switch (kind) {
      case 'blackIn':
        this.black = { mode: 'in', startMs: nowMs, durationMs };
        break;
      case 'blackOut':
        this.black = { mode: 'out', startMs: nowMs, durationMs };
        break;
      case 'whiteIn':
        this.white = { mode: 'in', startMs: nowMs, durationMs };
        break;
      case 'whiteOut':
        this.white = { mode: 'out', startMs: nowMs, durationMs };
        break;
      case 'shakeScreen':
      case 'shakeWindow':
      case 'reserved11':
        break;
      case 'changeBackground':
        this.background = {
          bundle: runtime.stringVal,
          bgId: runtime.stringValSub,
          startMs: nowMs,
          durationMs,
        };
        break;
      case 'telop':
        this.telop = {
          text: runtime.stringVal || runtime.stringValSub,
          startMs: nowMs,
          durationMs:
            durationMs > 0 ? durationMs : GBP_EFFECT_TYPE_INFO[8].defaultDurationSec * 1000,
        };
        break;
      case 'flashbackIn':
        this.flashback = { mode: 'in', startMs: nowMs, durationMs };
        break;
      case 'flashbackOut':
        this.flashback = { mode: 'out', startMs: nowMs, durationMs };
        break;
      case 'transitionClear':
        this.black = { mode: 'clear', startMs: nowMs, durationMs: 0 };
        this.white = { mode: 'clear', startMs: nowMs, durationMs: 0 };
        this.transitionClearCount += 1;
        break;
      case 'transitionReset':
        this.black = { mode: 'clear', startMs: nowMs, durationMs: 0 };
        this.white = { mode: 'clear', startMs: nowMs, durationMs: 0 };
        this.flashback = { mode: 'off', startMs: nowMs, durationMs: 0 };
        this.telop = null;
        this.transitionResetCount += 1;
        break;
      case 'sceneOverlayReset':
        this.telop = null;
        this.flashback = { mode: 'off', startMs: nowMs, durationMs: 0 };
        this.background = null;
        this.prefabs.clear();
        this.sceneOverlayResetCount += 1;
        break;
      case 'startEffectPrefab': {
        const name = runtime.stringVal || runtime.stringValSub;
        if (name.length > 0) this.prefabs.add(name);
        break;
      }
      case 'stopEffectPrefab': {
        const name = runtime.stringVal || runtime.stringValSub;
        if (name.length > 0) this.prefabs.delete(name);
        break;
      }
      default:
        break;
    }
    return runtime;
  }

  private isRuntimeActive(runtime: ActiveEffectRuntime, nowMs: number): boolean {
    if (runtime.durationMs <= 0) return nowMs <= runtime.startMs;
    return nowMs < runtime.startMs + runtime.durationMs;
  }

  private sampleShake(
    kind: 'shakeScreen' | 'shakeWindow',
    nowMs: number,
    active: readonly ActiveEffectRuntime[],
  ): EffectShakeState {
    let latest: ActiveEffectRuntime | null = null;
    for (const runtime of active) {
      if (runtime.kind === kind && (latest === null || runtime.startMs >= latest.startMs)) {
        latest = runtime;
      }
    }
    if (latest === null) return EMPTY_SHAKE;
    const elapsed = nowMs - latest.startMs;
    if (elapsed < 0 || elapsed >= latest.durationMs) return EMPTY_SHAKE;
    const offset = shakeOffset(latest.seed, elapsed, latest.durationMs, latest.strength);
    return { x: offset.x, y: offset.y, strength: latest.strength, active: true };
  }

  private sampleTelop(nowMs: number): EffectTelopState | null {
    const telop = this.telop;
    if (telop === null) return null;
    const elapsed = nowMs - telop.startMs;
    if (elapsed < 0 || elapsed >= telop.durationMs) return null;
    const fadeIn = clamp01(elapsed / TELOP_FADE_IN_MS);
    const fadeOut = clamp01((telop.durationMs - elapsed) / TELOP_FADE_OUT_MS);
    return {
      text: telop.text,
      progress: clamp01(elapsed / telop.durationMs),
      alpha: Math.min(fadeIn, fadeOut),
      visible: true,
    };
  }

  /** Sample the full effect state at `nowMs`. */
  sample(nowMs: number): EffectSample {
    this.active = this.active.filter((runtime) => this.isRuntimeActive(runtime, nowMs));
    const active = [...this.active];
    const background = this.background;
    const backgroundProgress =
      background === null
        ? 1
        : background.durationMs <= 0
          ? 1
          : clamp01((nowMs - background.startMs) / background.durationMs);
    const flashbackAmountValue = flashbackAmount(this.flashback, nowMs);
    const blocking = active.some(
      (runtime) => EFFECT_DESCRIPTORS[runtime.effectType].blocking && runtime.durationMs > 0,
    );
    return {
      nowMs,
      blackAlpha: clamp01(fadeAlpha(this.black, nowMs)),
      whiteAlpha: clamp01(fadeAlpha(this.white, nowMs)),
      flashback: flashbackAmountValue > 0.001,
      flashbackAmount: flashbackAmountValue,
      screenShake: this.sampleShake('shakeScreen', nowMs, active),
      windowShake: this.sampleShake('shakeWindow', nowMs, active),
      backgroundChange:
        background === null
          ? null
          : { bundle: background.bundle, bgId: background.bgId, progress: backgroundProgress },
      telop: this.sampleTelop(nowMs),
      prefabs: [...this.prefabs],
      transitionClearCount: this.transitionClearCount,
      transitionResetCount: this.transitionResetCount,
      sceneOverlayResetCount: this.sceneOverlayResetCount,
      active,
      blocking,
    };
  }

  /** Scene-boundary closure: clear every dangling overlay and transition. */
  reset(): void {
    this.active = [];
    this.black = { mode: 'clear', startMs: 0, durationMs: 0 };
    this.white = { mode: 'clear', startMs: 0, durationMs: 0 };
    this.flashback = { mode: 'off', startMs: 0, durationMs: 0 };
    this.background = null;
    this.telop = null;
    this.prefabs.clear();
    this.transitionClearCount = 0;
    this.transitionResetCount = 0;
    this.sceneOverlayResetCount = 0;
  }
}

/** Convenience: every emotion icon id in canonical order. */
export function listEmotionIcons(): readonly EmotionIcon[] {
  return EMOTION_ICONS;
}
