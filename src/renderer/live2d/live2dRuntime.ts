/**
 * Live2D runtime loader + deterministic per-frame model driving.
 *
 * - Cubism 2.1 is the primary path: `pixi-live2d-display-lipsyncpatch/cubism2`
 *   is imported **dynamically** only after `window.Live2D` exists (that module
 *   throws at module scope when the SDK is missing — a static import would
 *   crash the whole renderer).
 * - Cubism 4 is an optional adapter, gated independently on
 *   `window.Live2DCubismCore` (never on Cubism 2 loading).
 * - When `live2d.min.js` is absent the runtime returns a clean-room bust
 *   placeholder (PixiJS Graphics when available, pure headless stub otherwise)
 *   so headless tests never crash.
 *
 * Model parameters are driven from the pure math in `stageLayout.ts`
 * (blink 3–6 s, breathing, lipSyncMode 2 closed mouth).
 */
import type { ResolvedCharacterAsset } from '../../common/bridgeProtocol.js';
import type { LipSyncMode } from '../../common/storySchema.js';
import { isCubism2SdkLoaded, isCubism4SdkLoaded } from '../capture/runtimeLoaders.js';
import {
  mouthOpenValue,
  sampleBlink,
  sampleBreathing,
  type StageLayoutEntry,
} from './stageLayout.js';

export type Live2dRuntimeKind = 'cubism2' | 'cubism4' | 'placeholder';

/** Structural subset of a PixiJS Container / Live2DModel used by the runtime. */
export interface StageModelNode {
  visible: boolean;
  x: number;
  y: number;
  alpha: number;
  rotation?: number;
  scale: { x: number; y: number; set?: (x: number, y: number) => void };
  width?: number;
  height?: number;
  destroy?: (options?: unknown) => void;
  motion?: (group: string, index?: number, priority?: number) => unknown;
  expression?: (id?: number | string) => unknown;
  internalModel?: {
    coreModel?: {
      getParamFloat?: (id: string) => number;
      setParamFloat?: (id: string, value: number, weight?: number) => unknown;
    };
  };
}

export interface Cubism2ModuleLike {
  readonly Live2DModel: {
    from(
      source: string | Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
}

export interface Cubism4ModuleLike {
  readonly Live2DModel: {
    from(
      source: string | Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
}

/** Optional telemetry hook for runtime motion start failures (non-breaking extension). */
export interface MotionRuntimeEvent {
  readonly type: 'motion-load-failed';
  readonly characterId: number;
  readonly group: string;
  readonly index: number;
  readonly message: string;
}

export interface Live2dLoadOptions {
  /** Force the clean-room placeholder (tests / missing SDK). */
  readonly forcePlaceholder?: boolean;
  readonly baseScale?: number;
  readonly onWarning?: (message: string) => void;
  readonly onMotionEvent?: (event: MotionRuntimeEvent) => void;
}

export interface Live2dLoadResult {
  readonly runtime: Live2dRuntimeKind;
  readonly model: StageModelNode;
  readonly placeholder: boolean;
  readonly characterId: number;
  readonly source: string;
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Guarded dynamic module loaders
// ---------------------------------------------------------------------------

let cubism2ModulePromise: Promise<Cubism2ModuleLike | null> | null = null;
let cubism4ModulePromise: Promise<Cubism4ModuleLike | null> | null = null;

/**
 * Dynamically import the Cubism 2.1 plugin only when `window.Live2D` exists.
 * Returns `null` (never throws) when the SDK is missing or the import fails.
 */
export function loadCubism2Module(): Promise<Cubism2ModuleLike | null> {
  if (!isCubism2SdkLoaded()) return Promise.resolve(null);
  if (cubism2ModulePromise === null) {
    cubism2ModulePromise = import('pixi-live2d-display-lipsyncpatch/cubism2')
      .then((module) => module as unknown as Cubism2ModuleLike)
      .catch(() => {
        cubism2ModulePromise = null;
        return null;
      });
  }
  return cubism2ModulePromise;
}

/** Optional Cubism 4 adapter (gated on `window.Live2DCubismCore` only). */
export function loadCubism4Module(): Promise<Cubism4ModuleLike | null> {
  if (!isCubism4SdkLoaded()) return Promise.resolve(null);
  if (cubism4ModulePromise === null) {
    cubism4ModulePromise = import('pixi-live2d-display-lipsyncpatch/cubism4')
      .then((module) => module as unknown as Cubism4ModuleLike)
      .catch(() => {
        cubism4ModulePromise = null;
        return null;
      });
  }
  return cubism4ModulePromise;
}

// ---------------------------------------------------------------------------
// Clean-room placeholder portrait / bust
// ---------------------------------------------------------------------------

/** Pure headless stub — safe to construct in Node (no PixiJS, no DOM). */
export class HeadlessPlaceholderModel implements StageModelNode {
  visible = true;
  x = 0;
  y = 0;
  alpha = 1;
  rotation = 0;
  width = 320;
  height = 640;
  readonly scale = {
    x: 1,
    y: 1,
    set: (sx: number, sy: number) => {
      this.scale.x = sx;
      this.scale.y = sy;
    },
  };
  readonly characterId: number;
  readonly accentColor: string;

  constructor(characterId: number, accentColor = '#FF3B72') {
    this.characterId = characterId;
    this.accentColor = accentColor;
  }

  motion(): undefined {
    return undefined;
  }

  expression(): undefined {
    return undefined;
  }

  destroy(): void {
    this.visible = false;
  }
}

function parseHexColor(hex: string, fallback = 0xff3b72): number {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match?.[1]) return fallback;
  return Number.parseInt(match[1], 16);
}

export interface PlaceholderPortraitOptions {
  readonly characterId: number;
  readonly accentColor?: string;
}

/**
 * Clean-room bust silhouette used when no Live2D model is available.
 * Uses PixiJS Graphics when the DOM bundle is present, otherwise a headless stub.
 */
export async function createPlaceholderPortrait(
  options: PlaceholderPortraitOptions,
): Promise<StageModelNode> {
  const accent = options.accentColor ?? '#FF3B72';
  try {
    const pixi = await import('pixi.js');
    const container = new pixi.Container();
    const graphic = new pixi.Graphics();
    // Head
    graphic.beginFill(0xffffff, 0.92);
    graphic.drawCircle(0, -150, 62);
    graphic.endFill();
    // Shoulders / bust
    graphic.beginFill(0xffffff, 0.86);
    graphic.drawRoundedRect(-120, -80, 240, 250, 64);
    graphic.endFill();
    // Accent band (band colour)
    graphic.beginFill(parseHexColor(accent), 0.95);
    graphic.drawRoundedRect(-104, 44, 208, 22, 11);
    graphic.endFill();
    container.addChild(graphic);
    container.name = `placeholder-${options.characterId}`;
    return container as unknown as StageModelNode;
  } catch {
    return new HeadlessPlaceholderModel(options.characterId, accent);
  }
}

// ---------------------------------------------------------------------------
// Model loading
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load a resolved Live2D character asset:
 * Cubism 2.1 → optional Cubism 4 → clean placeholder fallback.
 */
export async function loadLive2dModel(
  asset: ResolvedCharacterAsset,
  options: Live2dLoadOptions = {},
): Promise<Live2dLoadResult> {
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };
  const source = asset.modelJsonUrl;

  if (options.forcePlaceholder === true) {
    const model = await createPlaceholderPortrait({
      characterId: asset.characterId,
      accentColor: asset.accentColor,
    });
    return {
      runtime: 'placeholder',
      model,
      placeholder: true,
      characterId: asset.characterId,
      source,
      warnings,
    };
  }

  const tryModule = async (
    runtime: 'cubism2' | 'cubism4',
    module: Cubism2ModuleLike | Cubism4ModuleLike | null,
  ): Promise<StageModelNode | null> => {
    if (module === null) return null;
    try {
      const model = await module.Live2DModel.from(source, {
        autoHitTest: false,
        autoFocus: false,
        autoUpdate: false,
        motionPreload: 'NONE',
      });
      return model as unknown as StageModelNode;
    } catch (error) {
      warn(`${runtime} model load failed for ${source}: ${describeError(error)}`);
      return null;
    }
  };

  if (asset.runtime === 'cubism2') {
    const module = await loadCubism2Module();
    if (module === null) {
      warn('Cubism 2.1 SDK (live2d.min.js) not loaded — using placeholder portrait');
    } else {
      const model = await tryModule('cubism2', module);
      if (model !== null) {
        return {
          runtime: 'cubism2',
          model,
          placeholder: false,
          characterId: asset.characterId,
          source,
          warnings,
        };
      }
    }
    // Optional Cubism 4 adapter must not be gated on Cubism 2 success.
    const cubism4 = await loadCubism4Module();
    const fallback4 = await tryModule('cubism4', cubism4);
    if (fallback4 !== null) {
      return {
        runtime: 'cubism4',
        model: fallback4,
        placeholder: false,
        characterId: asset.characterId,
        source,
        warnings,
      };
    }
  } else {
    const module = await loadCubism4Module();
    if (module === null) {
      warn('Cubism 4 Core (live2dcubismcore.min.js) not loaded — using placeholder portrait');
    } else {
      const model = await tryModule('cubism4', module);
      if (model !== null) {
        return {
          runtime: 'cubism4',
          model,
          placeholder: false,
          characterId: asset.characterId,
          source,
          warnings,
        };
      }
    }
  }

  const placeholder = await createPlaceholderPortrait({
    characterId: asset.characterId,
    accentColor: asset.accentColor,
  });
  return {
    runtime: 'placeholder',
    model: placeholder,
    placeholder: true,
    characterId: asset.characterId,
    source,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Live2dStageRuntime — per-actor model registry + deterministic parameter drive
// ---------------------------------------------------------------------------

export interface Live2dActorState {
  readonly characterId: number;
  readonly model: StageModelNode;
  readonly runtime: Live2dRuntimeKind;
  readonly placeholder: boolean;
  readonly seed: number;
  lipSyncMode: LipSyncMode;
  rms: number;
  /** When true, `beforeModelUpdate` writes the mouth param directly (no 2nd EMA); otherwise mouth is left to `.mtn`/expressions. */
  mouthActive: boolean;
  baseX: number;
  baseY: number;
  baseScale: number;
  alpha: number;
  brightness: number;
  fadeAlpha: number;
  fadeFrom: number;
  fadeTarget: number;
  fadeStartMs: number;
  fadeDurationMs: number;
  dimFilter?: { matrix: number[] } | null;
  hookAttached?: boolean;
  instantNextMotion?: boolean;
  /** Last CONFIRMED started motion cue on the runtime's virtual clock (never pre-written on failure). */
  lastMotionCue?: { group: string; index: number; startedAtMs: number };
  lastExpressionName?: string;
  /** Virtual-clock ms until which a gesture motion/crossfade tail is still animating the model. */
  motionBusyUntilMs?: number;
  /** Virtual-clock ms when the current expression last started crossfading. */
  expressionChangedAtMs?: number;
}

interface MotionLike {
  onFinishHandler?: () => void;
  setFadeIn?: (ms: number) => void;
  setFadeOut?: (ms: number) => void;
  getFadeIn?: () => number;
  getFadeOut?: () => number;
  getDurationMSec?: () => number;
  setLoop?: (loop: boolean) => void;
  updateParamExe?: (model: unknown, timeMSec: number, weight: number, entry: unknown) => void;
}

interface ExpressionParamLike {
  id: string;
  val: number;
  calc?: string;
}

interface ExpressionLike {
  setFadeIn?: (ms: number) => void;
  setFadeOut?: (ms: number) => void;
  params?: ExpressionParamLike[];
  updateParamExe?: (coreModel: unknown, timeMSec: number, weight: number, entry: unknown) => void;
}

interface InternalMotionManagerLike {
  groups?: { idle?: string };
  definitions?: Record<string, unknown>;
  motionGroups?: Record<string, Array<MotionLike | null | undefined>>;
  playing?: boolean;
  state?: {
    start?: (motion: unknown, group: string, index: number, priority: number) => boolean;
    shouldRequestIdleMotion?: () => boolean;
  };
  queueManager?: { startMotion?: (motion: unknown) => unknown };
  createMotion?: (data: ArrayBuffer, group: string, definition: unknown) => MotionLike;
  _startMotion?: (motion: unknown, onFinish?: () => void) => unknown;
  loadMotion?: (group: string, index: number) => Promise<unknown>;
  expressionManager?: {
    definitions?: Array<{ name?: string; Name?: string }>;
    loadExpression?: (index: number) => Promise<unknown>;
    createExpression?: (data: unknown, definition: unknown) => ExpressionLike;
  };
}

interface InternalModelLike {
  on?: (event: string, fn: () => void) => void;
  eyeBlink?: unknown;
  updateNaturalMovements?: () => void;
  update?: (dt: number, now: number) => void;
  originalHeight?: number;
  height?: number;
  motionManager?: InternalMotionManagerLike;
}

export interface Live2dFrameDrive {
  readonly lipSyncMode: LipSyncMode;
  readonly rms: number;
}

const BLINK_PARAM_LEFT_C4 = 'ParamEyeLOpen';
const BLINK_PARAM_RIGHT_C4 = 'ParamEyeROpen';
const MOUTH_PARAM_C4 = 'ParamMouthOpenY';
const BREATH_PARAM_C4 = 'ParamBreath';
const BLINK_PARAM_LEFT_C2 = 'PARAM_EYE_L_OPEN';
const BLINK_PARAM_RIGHT_C2 = 'PARAM_EYE_R_OPEN';
const MOUTH_PARAM_C2 = 'PARAM_MOUTH_OPEN_Y';
const BREATH_PARAM_C2 = 'PARAM_BREATH';

/** Fixed 60 Hz substep duration (ms) for deterministic Live2D motion/physics. */
const FIXED_STEP_MS = 1000 / 60;

/**
 * Calm gesture playback speed calibrated for BanG Dream! CN storytelling.
 * Native `.mtn` clips run 3.5–4.9 s; 0.78× keeps head/arm gestures graceful
 * and cohesive instead of feeling rushed or jerky during rapid dialogue cuts.
 * Kept as the default multiplier; an explicit `speed` passed to `playMotion`
 * (or motion cue data) overrides it per motion instance without changing this constant.
 */
export const DEFAULT_MOTION_SPEED = 0.78;

/** Scale elapsed `.mtn` playback time by `speed` (default `DEFAULT_MOTION_SPEED`). */
export function scaleMotionElapsedMs(
  elapsedMs: number,
  speed: number = DEFAULT_MOTION_SPEED,
): number {
  const mult = Number.isFinite(speed) && speed > 0 ? speed : DEFAULT_MOTION_SPEED;
  return Math.max(0, elapsedMs) * mult;
}

/**
 * Shared virtual clock read by Cubism 2.1's `UtSystem.getUserTimeMSec()`.
 *
 * `pixi-live2d-display`'s `MotionQueueManager` ignores its `now` parameter and
 * calls `UtSystem.getUserTimeMSec()` (wall-clock `Date.now()`). During headless
 * SwiftShader capture (~250 ms/frame), wall clock jumps blast right past the
 * end of 3.7 s `.mtn` clips in < 0.7 s of video time, causing violent snaps.
 */
let live2dVirtualNowMs = 0;
let utSystemPatched = false;

function setLive2dVirtualClock(nowMs: number): void {
  live2dVirtualNowMs = Math.max(0, nowMs);
  if (utSystemPatched) return;
  const g = globalThis as { UtSystem?: { getUserTimeMSec?: () => number } };
  if (g.UtSystem !== undefined && typeof g.UtSystem.getUserTimeMSec === 'function') {
    g.UtSystem.getUserTimeMSec = () => Math.round(live2dVirtualNowMs);
    utSystemPatched = true;
  }
}

/** Parse `$fadein=` / `$fadeout=` (ms) directly from a Cubism 2.1 `.mtn` header. */
function parseMtnFadeDurations(data: ArrayBuffer): { fadeIn?: number; fadeOut?: number } {
  if (typeof TextDecoder === 'undefined') return {};
  try {
    const headLen = Math.min(data.byteLength, 512);
    const text = new TextDecoder('ascii').decode(new Uint8Array(data, 0, headLen));
    const fiMatch = /^\$fadein=(\d+)/m.exec(text);
    const foMatch = /^\$fadeout=(\d+)/m.exec(text);
    return {
      fadeIn: fiMatch?.[1] !== undefined ? Number.parseInt(fiMatch[1], 10) : undefined,
      fadeOut: foMatch?.[1] !== undefined ? Number.parseInt(foMatch[1], 10) : undefined,
    };
  } catch {
    return {};
  }
}

function getCoreParam(model: StageModelNode, id: string): number | undefined {
  const coreModel = model.internalModel?.coreModel;
  if (coreModel !== undefined && typeof coreModel.getParamFloat === 'function') {
    return coreModel.getParamFloat(id);
  }
  return undefined;
}

function setCoreParam(model: StageModelNode, id: string, value: number): void {
  const coreModel = model.internalModel?.coreModel;
  if (coreModel !== undefined && typeof coreModel.setParamFloat === 'function') {
    coreModel.setParamFloat(id, value);
  }
}

let cachedColorMatrixCtor:
  | (new () => {
      matrix: number[];
    })
  | null
  | undefined;

async function ensureColorMatrixFilterCtor(): Promise<(new () => { matrix: number[] }) | null> {
  if (cachedColorMatrixCtor !== undefined) return cachedColorMatrixCtor;
  try {
    const pixi = await import('pixi.js');
    cachedColorMatrixCtor =
      (pixi.ColorMatrixFilter as unknown as new () => { matrix: number[] }) ?? null;
  } catch {
    cachedColorMatrixCtor = null;
  }
  return cachedColorMatrixCtor;
}

function applyModelTransform(actor: Live2dActorState): void {
  const model = actor.model;
  model.x = actor.baseX;
  model.y = actor.baseY;
  const effectiveAlpha = Math.max(0, Math.min(1, actor.fadeAlpha));
  if (typeof model.scale.set === 'function') {
    model.scale.set(actor.baseScale, actor.baseScale);
  } else {
    model.scale.x = actor.baseScale;
    model.scale.y = actor.baseScale;
  }
  if (actor.placeholder) {
    model.alpha = actor.alpha * effectiveAlpha;
    return;
  }
  // Never attach PixiJS Filters (AlphaFilter / ColorMatrixFilter) directly to
  // a Live2DModel: Cubism 2.1's `clipManager` + `renderer.state.reset()`
  // corrupts PixiJS's FilterSystem render-target stack. StoryPlayer composites
  // fading actors via an offscreen RenderTexture sprite instead.
  model.alpha = 1;
  const filterable = model as unknown as {
    filters?: unknown[] | null;
    zIndex?: number;
    tint?: number;
  };
  filterable.filters = null;
  if (actor.brightness >= 0.99) {
    filterable.tint = 0xffffff;
  } else {
    const ch = Math.max(0, Math.min(255, Math.round(actor.brightness * 255)));
    filterable.tint = (ch << 16) | (ch << 8) | ch;
  }
  filterable.zIndex = actor.brightness >= 0.99 ? 20 : 10;
}

export class Live2dStageRuntime {
  private readonly actors = new Map<number, Live2dActorState>();
  private readonly loadOptions: Live2dLoadOptions;
  private lastFrameMs: number | null = null;
  /** Deterministic per-runtime virtual clock (ms), never wall-clock Date.now/performance.now. */
  private clockNowMs = 0;
  private motionStartSeq = 0;
  private readonly latestMotionTokenByChar = new Map<number, number>();
  private readonly motionSpeeds = new WeakMap<object, number>();
  private readonly motionMeta = new WeakMap<object, { durationMs: number }>();
  private readonly pendingSpeedByKey = new Map<string, number>();

  constructor(options: Live2dLoadOptions = {}) {
    this.loadOptions = options;
  }

  get size(): number {
    return this.actors.size;
  }

  get(characterId: number): Live2dActorState | undefined {
    return this.actors.get(characterId);
  }

  list(): Live2dActorState[] {
    return [...this.actors.values()];
  }

  /** Load (or reuse) the model for a resolved character asset. */
  async ensureModel(
    asset: ResolvedCharacterAsset,
    options: Live2dLoadOptions = {},
  ): Promise<Live2dActorState> {
    const existing = this.actors.get(asset.characterId);
    if (existing !== undefined) return existing;
    const result = await loadLive2dModel(asset, { ...this.loadOptions, ...options });
    // Stay hidden until `applyLayout()` positions & scales the actor onstage.
    result.model.visible = false;
    let dimFilter: { matrix: number[] } | null = null;
    if (!result.placeholder) {
      const FilterCtor = await ensureColorMatrixFilterCtor();
      if (FilterCtor !== null) dimFilter = new FilterCtor();
    }
    // Lock Cubism 2.1's internal wall-clock time source onto the virtual clock
    // and neutralize built-in random eyeBlink / sine-wave natural movements so
    // nothing fights GBP `.mtn` clips or our deterministic blink/lip-sync hook.
    setLive2dVirtualClock(this.lastFrameMs ?? 0);
    let hookAttached = false;
    const internalModel = (result.model as unknown as { internalModel?: InternalModelLike })
      .internalModel;
    if (!result.placeholder && internalModel !== undefined) {
      // Stop built-in random blink & sine-wave bobbing from fighting `.mtn`.
      internalModel.eyeBlink = undefined;
      if (typeof internalModel.updateNaturalMovements === 'function') {
        internalModel.updateNaturalMovements = () => undefined;
      }
      // Run fixed 60 Hz substeps strictly inside `_render()` (calling
      // `internalModel.update()` outside `_render()` lets Cubism 2.1's
      // clipManager corrupt PixiJS GL state -> GL_INVALID_OPERATION).
      if (typeof internalModel.update === 'function') {
        const origUpdate = internalModel.update.bind(internalModel);
        internalModel.update = (dt: number, _now: number) => {
          const totalDt = Math.max(0, Math.min(200, dt));
          const substeps = Math.max(1, Math.round(totalDt / FIXED_STEP_MS));
          const stepDt = totalDt > 0 ? totalDt / substeps : FIXED_STEP_MS;
          const endNow = live2dVirtualNowMs;
          const startNow = endNow - totalDt;
          for (let s = 1; s <= substeps; s += 1) {
            const substepNow = startNow + stepDt * s;
            setLive2dVirtualClock(substepNow);
            origUpdate(stepDt, substepNow);
          }
          setLive2dVirtualClock(endNow);
        };
      }
      // GBP names idle clips `idle01` (not `idle`); bind it so finished
      // gestures ease into natural breathing instead of dropping back to `idle01`.
      const mm = internalModel.motionManager;
      if (mm !== undefined) {
        this.attachMotionManagerHooks(mm, asset.characterId);
      }
      if (typeof internalModel.on === 'function') {
        hookAttached = true;
        internalModel.on('beforeModelUpdate', () => {
          const live = this.actors.get(asset.characterId);
          if (live === undefined || !live.model.visible) return;
          const isC2 = live.runtime === 'cubism2';
          const nowMs = live2dVirtualNowMs;
          const blink = sampleBlink(nowMs, live.seed);
          const breathing = sampleBreathing(nowMs, live.seed);
          const eyeId = isC2 ? BLINK_PARAM_LEFT_C2 : BLINK_PARAM_LEFT_C4;
          const currentEye = getCoreParam(live.model, eyeId);
          // Do not fight or double-close eyes that `.mtn` keyframes already shut.
          if (blink.isBlinking && (currentEye === undefined || currentEye > 0.35)) {
            const eyeOpen = 1 - blink.amount;
            setCoreParam(live.model, eyeId, eyeOpen);
            setCoreParam(live.model, isC2 ? BLINK_PARAM_RIGHT_C2 : BLINK_PARAM_RIGHT_C4, eyeOpen);
          }
          // Only touch the mouth while this actor's voice is actively driving it.
          // Smoothing is precomputed in the 60 Hz track (stateless value); when
          // `mouthActive === false` leave mouth curves to `.mtn` / expressions.
          if (live.mouthActive === true) {
            setCoreParam(
              live.model,
              isC2 ? MOUTH_PARAM_C2 : MOUTH_PARAM_C4,
              mouthOpenValue(live.lipSyncMode, live.rms),
            );
          }
          setCoreParam(live.model, isC2 ? BREATH_PARAM_C2 : BREATH_PARAM_C4, breathing.paramBreath);
        });
      }
    }
    const actor: Live2dActorState = {
      characterId: asset.characterId,
      model: result.model,
      runtime: result.runtime,
      placeholder: result.placeholder,
      seed: (asset.characterId * 2654435761) >>> 0,
      lipSyncMode: 1,
      rms: 0,
      mouthActive: false,
      baseX: 0,
      baseY: 0,
      baseScale: this.loadOptions.baseScale ?? 1,
      alpha: 1,
      brightness: 1,
      fadeAlpha: 1,
      fadeFrom: 1,
      fadeTarget: 1,
      fadeStartMs: 0,
      fadeDurationMs: 0,
      dimFilter,
      hookAttached,
    };
    this.actors.set(asset.characterId, actor);
    return actor;
  }

  /** Create a clean-room placeholder actor without a resolved Live2D asset. */
  async ensurePlaceholder(characterId: number, accentColor?: string): Promise<Live2dActorState> {
    const existing = this.actors.get(characterId);
    if (existing !== undefined) return existing;
    const model = await createPlaceholderPortrait({ characterId, accentColor });
    model.visible = false;
    const actor: Live2dActorState = {
      characterId,
      model,
      runtime: 'placeholder',
      placeholder: true,
      seed: (characterId * 2654435761) >>> 0,
      lipSyncMode: 1,
      rms: 0,
      mouthActive: false,
      baseX: 0,
      baseY: 0,
      baseScale: this.loadOptions.baseScale ?? 1,
      alpha: 1,
      brightness: 1,
      fadeAlpha: 1,
      fadeFrom: 1,
      fadeTarget: 1,
      fadeStartMs: 0,
      fadeDurationMs: 0,
    };
    this.actors.set(characterId, actor);
    return actor;
  }

  remove(characterId: number): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined) return;
    actor.model.destroy?.();
    this.actors.delete(characterId);
  }

  clear(): void {
    for (const actor of this.actors.values()) {
      actor.model.destroy?.();
    }
    this.actors.clear();
    this.latestMotionTokenByChar.clear();
    this.pendingSpeedByKey.clear();
  }

  /** Apply a computed `StageLayoutEntry` (logical 1280×720 px coordinates). */
  applyLayout(entries: readonly StageLayoutEntry[]): void {
    const visibleIds = new Set<number>();
    for (const entry of entries) {
      visibleIds.add(entry.characterId);
      const actor = this.actors.get(entry.characterId);
      if (actor === undefined) continue;
      // Exact official GBP CN waist-up framing (pixel-fitted against event190-01):
      // Classic (1..35): scale 1.20×, baseY = -33 @ 720p (±2.6 px error across crown/eyes/chin/bow/belt!).
      // Modern 2023-era MyGO!!!!! / Ave Mujica (36..40, 337..341) rigs pack a larger head-to-canvas
      // ratio, so 0.88× scale (1.056×) & baseY = -24 matches official head size and eyeline.
      const isModernHeadRig =
        (entry.characterId >= 36 && entry.characterId <= 40) || entry.characterId >= 337;
      const heightFactor = isModernHeadRig ? 1.056 : 1.2;
      const logicalBaseY = isModernHeadRig ? -24 : -33;
      let fittedScale = entry.scale;
      if (!actor.placeholder) {
        const internal = actor.model.internalModel as
          { originalHeight?: number; height?: number } | undefined;
        const rawHeight = internal?.originalHeight || internal?.height || 0;
        if (rawHeight > 0) {
          fittedScale = (720 * heightFactor * entry.scale) / rawHeight;
        }
        const anchor = (actor.model as unknown as { anchor?: { set(x: number, y: number): void } })
          .anchor;
        anchor?.set?.(0.5, 0.0);
      }
      actor.baseX = entry.x;
      actor.baseY = actor.placeholder ? entry.y : logicalBaseY;
      actor.baseScale = fittedScale;
      actor.alpha = entry.alpha;
      actor.brightness = entry.brightness;
      actor.model.visible = true;
      applyModelTransform(actor);
    }
    for (const [id, actor] of this.actors.entries()) {
      if (!visibleIds.has(id) && !this.isFadingOut(id)) {
        actor.model.visible = false;
      }
    }
  }

  /** Start a smooth fade-in (`0 -> 1`, ease-out cubic) on character appearance. */
  beginFadeIn(characterId: number, nowMs: number, durationMs = 280): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined) return;
    setLive2dVirtualClock(nowMs);
    actor.fadeFrom = 0;
    actor.fadeAlpha = 0;
    actor.fadeTarget = 1;
    actor.fadeStartMs = nowMs;
    actor.fadeDurationMs = Math.max(0, durationMs);
    actor.model.visible = true;
    applyModelTransform(actor);
  }

  /** Start a smooth fade-out (`alpha -> 0`, ease-in quadratic) on character hide. */
  beginFadeOut(characterId: number, nowMs: number, durationMs = 240): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined || !actor.model.visible) return;
    if (actor.fadeTarget === 0 && actor.fadeDurationMs > 0) return;
    actor.fadeFrom = actor.fadeAlpha;
    actor.fadeTarget = 0;
    actor.fadeStartMs = nowMs;
    actor.fadeDurationMs = Math.max(0, durationMs);
    applyModelTransform(actor);
  }

  isFadingOut(characterId: number): boolean {
    const actor = this.actors.get(characterId);
    return actor !== undefined && actor.fadeTarget === 0 && actor.fadeDurationMs > 0;
  }

  /** Set per-actor lip-sync inputs (mode 2 keeps the mouth closed). */
  setLipSync(characterId: number, mode: LipSyncMode, rms: number, mouthActive?: boolean): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined) return;
    actor.lipSyncMode = mode;
    actor.rms = rms;
    if (mouthActive !== undefined) actor.mouthActive = mouthActive;
  }

  /**
   * Preload referenced `.mtn` motions and `.exp.json` expressions before frame 0
   * so gestures never fetch late and snap mid-sentence during capture.
   */
  async preloadClips(
    characterId: number,
    motionGroups: readonly string[],
    expressionNames: readonly string[],
  ): Promise<void> {
    const actor = this.actors.get(characterId);
    if (actor === undefined || actor.placeholder) return;
    const mm = (
      actor.model as unknown as {
        internalModel?: {
          motionManager?: {
            loadMotion?: (group: string, index: number) => Promise<unknown>;
            expressionManager?: {
              definitions?: Array<{ name?: string; Name?: string }>;
              loadExpression?: (index: number) => Promise<unknown>;
            };
          };
        };
      }
    ).internalModel?.motionManager;
    if (mm === undefined) return;
    const tasks: Array<Promise<unknown>> = [];
    for (const group of new Set(motionGroups)) {
      if (group.length > 0 && typeof mm.loadMotion === 'function') {
        tasks.push(mm.loadMotion(group, 0).catch(() => undefined));
      }
    }
    const em = mm.expressionManager;
    if (em !== undefined && typeof em.loadExpression === 'function' && em.definitions) {
      for (const name of new Set(expressionNames)) {
        const idx = em.definitions.findIndex((d) => (d.name ?? d.Name) === name);
        if (idx >= 0) tasks.push(em.loadExpression(idx).catch(() => undefined));
      }
    }
    await Promise.all(tasks);
  }

  /**
   * Attach motion/expression crossfade, fade-duration and per-motion `speed`
   * scaling hooks onto a Cubism 2 motion manager (called by `ensureModel`;
   * extracted so unit tests can verify speed scaling without a GL context).
   */
  attachMotionManagerHooks(mm: InternalMotionManagerLike, characterId: number): void {
    const idleGroup =
      mm.definitions !== undefined && 'idle01' in mm.definitions ? 'idle01' : undefined;
    if (mm.groups !== undefined && idleGroup !== undefined) {
      mm.groups.idle = idleGroup;
    }
    // Real GBP holds a gesture's final keyframe (blink + breathing + lip-sync)
    // until the next motion cue arrives instead of dropping back to `idle01`.
    if (mm.state !== undefined) {
      mm.state.shouldRequestIdleMotion = () => false;
    }
    const em = mm.expressionManager;
    if (em !== undefined && typeof em.createExpression === 'function') {
      const origCreateExpr = em.createExpression.bind(em);
      em.createExpression = (data: unknown, definition: unknown) => {
        const expr = origCreateExpr(data, definition);
        expr.setFadeIn?.(500);
        expr.setFadeOut?.(500);
        if (Array.isArray(expr.params)) {
          const exprParams = expr.params;
          expr.updateParamExe = (coreModel, _timeMSec, weight) => {
            const cm = coreModel as {
              getParamFloat?: (id: string) => number;
              setParamFloat?: (id: string, value: number) => void;
              addToParamFloat?: (id: string, value: number) => void;
              multParamFloat?: (id: string, value: number) => void;
            };
            if (typeof cm.setParamFloat !== 'function') return;
            for (const param of exprParams) {
              if (param.calc === 'mult') {
                const factor = 1 + (param.val - 1) * weight;
                if (typeof cm.multParamFloat === 'function') {
                  cm.multParamFloat(param.id, factor);
                } else if (typeof cm.getParamFloat === 'function') {
                  cm.setParamFloat(param.id, cm.getParamFloat(param.id) * factor);
                }
              } else if (param.calc === 'set') {
                const cur =
                  typeof cm.getParamFloat === 'function' ? cm.getParamFloat(param.id) : param.val;
                cm.setParamFloat(param.id, cur + (param.val - cur) * weight);
              } else if (typeof cm.addToParamFloat === 'function') {
                cm.addToParamFloat(param.id, param.val * weight);
              } else if (typeof cm.getParamFloat === 'function') {
                cm.setParamFloat(param.id, cm.getParamFloat(param.id) + param.val * weight);
              }
            }
          };
        }
        return expr;
      };
    }
    if (typeof mm.createMotion === 'function') {
      const origCreate = mm.createMotion.bind(mm);
      mm.createMotion = (data: ArrayBuffer, group: string, definition: unknown) => {
        const motion = origCreate(data, group, definition);
        if (motion === null || typeof motion !== 'object') return motion;
        const native = parseMtnFadeDurations(data);
        const isIdle = group === (mm.groups?.idle ?? 'idle01');
        const parsedIn =
          native.fadeIn !== undefined && native.fadeIn >= 120 ? native.fadeIn : undefined;
        const parsedOut =
          native.fadeOut !== undefined && native.fadeOut >= 120 ? native.fadeOut : undefined;
        const fadeIn = isIdle ? Math.max(parsedIn ?? 0, 1200) : Math.max(parsedIn ?? 1000, 850);
        const fadeOut = isIdle
          ? Math.max(parsedOut ?? 1000, 1000)
          : Math.max(parsedOut ?? 1000, 850);
        motion.setFadeIn?.(fadeIn);
        motion.setFadeOut?.(fadeOut);
        const keyByGroupIndex = typeof definition === 'number' ? `${group}:${definition}` : group;
        const initialSpeed =
          this.pendingSpeedByKey.get(`${group}:${String(definition)}`) ??
          this.pendingSpeedByKey.get(keyByGroupIndex) ??
          this.pendingSpeedByKey.get(group) ??
          DEFAULT_MOTION_SPEED;
        this.motionSpeeds.set(motion, initialSpeed);
        if (!isIdle) {
          const realDurationMs = motion.getDurationMSec?.() ?? -1;
          this.motionMeta.set(motion, { durationMs: realDurationMs });
          if (realDurationMs > 0 && typeof motion.updateParamExe === 'function') {
            const origExec = motion.updateParamExe.bind(motion);
            const entryStartMs = new WeakMap<object, number>();
            const holdElapsedMs = Math.max(0, realDurationMs - 40);
            motion.setLoop?.(false);
            motion.getDurationMSec = () => -1;
            motion.updateParamExe = (coreModel, timeMSec, weight, entry) => {
              let scaledTime = timeMSec;
              if (entry !== null && typeof entry === 'object') {
                let start = entryStartMs.get(entry);
                if (start === undefined) {
                  start = timeMSec;
                  entryStartMs.set(entry, start);
                }
                const elapsed = Math.max(0, timeMSec - start);
                const spd = this.motionSpeeds.get(motion) ?? DEFAULT_MOTION_SPEED;
                const held = Math.min(scaleMotionElapsedMs(elapsed, spd), holdElapsedMs);
                scaledTime = start + held;
              }
              origExec(coreModel, scaledTime, weight, entry);
            };
          }
        }
        return motion;
      };
    }
    if (mm.queueManager !== undefined && typeof mm.queueManager.startMotion === 'function') {
      const queueManager = mm.queueManager;
      mm._startMotion = (motion: unknown, onFinish?: () => void) => {
        const live = this.actors.get(characterId);
        if (motion !== null && typeof motion === 'object') {
          const m = motion as MotionLike;
          m.onFinishHandler = onFinish;
          if (live?.instantNextMotion === true) {
            live.instantNextMotion = false;
            const savedFadeIn = m.getFadeIn?.();
            m.setFadeIn?.(0);
            const started = queueManager.startMotion?.(motion);
            if (savedFadeIn !== undefined && savedFadeIn > 0) m.setFadeIn?.(savedFadeIn);
            return started;
          }
        }
        return queueManager.startMotion?.(motion);
      };
    }
  }

  /** Set deterministic virtual clock time (ms) used by motion dedup windows. */
  setVirtualTimeMs(nowMs: number): void {
    if (!Number.isFinite(nowMs)) return;
    this.clockNowMs = Math.max(0, nowMs);
    setLive2dVirtualClock(this.clockNowMs);
  }

  /** Drive deterministic fades, blink / breathing / mouth parameters with 60 Hz substeps. */
  updateFrame(nowMs: number): void {
    const startMs = this.lastFrameMs === null ? nowMs - FIXED_STEP_MS : this.lastFrameMs;
    const totalDelta = Math.max(0, Math.min(200, nowMs - startMs));
    this.lastFrameMs = nowMs;
    this.clockNowMs = Math.max(0, nowMs);

    // Advance smooth character appearance/exit fades (matching real GBP CN).
    for (const actor of this.actors.values()) {
      if (actor.fadeDurationMs > 0) {
        const t = Math.max(0, Math.min(1, (nowMs - actor.fadeStartMs) / actor.fadeDurationMs));
        const eased = actor.fadeTarget > actor.fadeFrom ? 1 - (1 - t) ** 3 : t ** 2;
        actor.fadeAlpha = actor.fadeFrom + (actor.fadeTarget - actor.fadeFrom) * eased;
        if (t >= 1) {
          actor.fadeAlpha = actor.fadeTarget;
          actor.fadeDurationMs = 0;
          if (actor.fadeTarget <= 0.005) {
            actor.model.visible = false;
            actor.lastMotionCue = undefined;
            actor.lastExpressionName = undefined;
          }
        }
        applyModelTransform(actor);
      }
    }

    // Advance Live2D model timers on the virtual clock; our wrapped
    // `internalModel.update` performs true 60 Hz substepping safely inside `_render()`.
    setLive2dVirtualClock(nowMs);
    for (const actor of this.actors.values()) {
      if (!actor.model.visible || actor.placeholder) continue;
      const m = actor.model as unknown as { update?: (deltaMs: number) => void };
      m.update?.(totalDelta > 0 ? totalDelta : FIXED_STEP_MS);
    }

    setLive2dVirtualClock(nowMs);
    for (const actor of this.actors.values()) {
      if (!actor.model.visible) continue;
      const breathing = sampleBreathing(nowMs, actor.seed);
      if (!actor.hookAttached) {
        const blink = sampleBlink(nowMs, actor.seed);
        const mouth = mouthOpenValue(actor.lipSyncMode, actor.rms);
        const eyeOpen = 1 - blink.amount;
        const isC2 = actor.runtime === 'cubism2';
        setCoreParam(actor.model, isC2 ? BLINK_PARAM_LEFT_C2 : BLINK_PARAM_LEFT_C4, eyeOpen);
        setCoreParam(actor.model, isC2 ? BLINK_PARAM_RIGHT_C2 : BLINK_PARAM_RIGHT_C4, eyeOpen);
        if (actor.mouthActive === true) {
          setCoreParam(actor.model, isC2 ? MOUTH_PARAM_C2 : MOUTH_PARAM_C4, mouth);
        }
        setCoreParam(actor.model, isC2 ? BREATH_PARAM_C2 : BREATH_PARAM_C4, breathing.paramBreath);
      }
      if (actor.placeholder) {
        actor.model.y = actor.baseY + breathing.headOffsetY;
      }
    }
  }

  /**
   * Play a motion group on a loaded model (no-op for placeholders).
   *
   * Semantics:
   * - Non-`force` dedup suppresses ONLY the same `(group, index)` within
   *   `min(2500, clipDurationMs ?? 2500)` ms of its last CONFIRMED start on the
   *   deterministic virtual clock (`nowMs` when supplied, else runtime clock).
   * - `force` bypasses the short dedup window (used by explicit layout cues and
   *   same-frame merged delayed dispatch). `instant` uses 0 fade-in.
   * - `lastMotionCue` is NEVER pre-written: sync cached starts record on immediate
   *   success; async `model.motion` records in `.then` only when its token is still
   *   the actor's latest start token. Failures leave `lastMotionCue` untouched so
   *   the next non-force request can retry, and emit `onMotionEvent`/`onWarning` once.
   * - `speed` (optional positive multiplier) overrides `DEFAULT_MOTION_SPEED`
   *   (0.78) for this motion instance.
   */
  playMotion(
    characterId: number,
    group: string,
    index = 0,
    force = false,
    instant = false,
    speed?: number,
    nowMs?: number,
  ): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined || group.length === 0 || actor.placeholder) return;
    if (nowMs !== undefined && Number.isFinite(nowMs)) this.setVirtualTimeMs(nowMs);
    const currentMs = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNowMs;

    const mm = (actor.model as unknown as { internalModel?: InternalModelLike }).internalModel
      ?.motionManager;
    const cached = mm?.motionGroups?.[group]?.[index];
    let clipDurationMs: number | undefined;
    if (cached !== null && cached !== undefined) {
      const metaDur = this.motionMeta.get(cached)?.durationMs;
      const rawDur =
        metaDur !== undefined && metaDur > 0 ? metaDur : (cached.getDurationMSec?.() ?? 0);
      if (rawDur > 0) clipDurationMs = rawDur;
    }
    const windowMs = Math.min(2500, clipDurationMs ?? 2500);
    const prev = actor.lastMotionCue;
    if (
      !force &&
      prev !== undefined &&
      prev.group === group &&
      prev.index === index &&
      currentMs - prev.startedAtMs < windowMs
    ) {
      return;
    }

    const motionSpeed =
      speed !== undefined && Number.isFinite(speed) && speed > 0 ? speed : DEFAULT_MOTION_SPEED;
    const token = ++this.motionStartSeq;
    this.latestMotionTokenByChar.set(characterId, token);

    const reportFailure = (err: unknown): void => {
      const detail = err instanceof Error ? err.message : String(err);
      const message = `motion load failed for character ${characterId} (${group}[${index}]): ${detail}`;
      this.loadOptions.onMotionEvent?.({
        type: 'motion-load-failed',
        characterId,
        group,
        index,
        message,
      });
      this.loadOptions.onWarning?.(message);
    };

    try {
      if (
        cached !== null &&
        cached !== undefined &&
        mm?.state?.start !== undefined &&
        mm._startMotion !== undefined
      ) {
        this.motionSpeeds.set(cached, motionSpeed);
        if (mm.state.start(cached, group, index, 3)) {
          if (instant) actor.instantNextMotion = true;
          mm.playing = true;
          const started = mm._startMotion(cached);
          if (started !== false) {
            actor.lastMotionCue = { group, index, startedAtMs: currentMs };
            const durMs = (clipDurationMs ?? 2_000) / motionSpeed;
            actor.motionBusyUntilMs = Math.max(
              actor.motionBusyUntilMs ?? 0,
              currentMs + Math.max(500, durMs) + 600,
            );
            return;
          }
          if (this.latestMotionTokenByChar.get(characterId) === token) {
            actor.instantNextMotion = false;
          }
          reportFailure(new Error('motion queue manager rejected start'));
          return;
        }
        // `state.start` returned false -> fall through to `model.motion` path below.
      }

      if (typeof actor.model.motion !== 'function') {
        reportFailure(new Error('model.motion is not available'));
        return;
      }
      this.pendingSpeedByKey.set(`${group}:${index}`, motionSpeed);
      this.pendingSpeedByKey.set(group, motionSpeed);
      if (instant) actor.instantNextMotion = true;
      const m = actor.model.motion(group, index, 3);
      if (
        m !== null &&
        typeof m === 'object' &&
        typeof (m as PromiseLike<unknown>).then === 'function'
      ) {
        void Promise.resolve(m as Promise<unknown>).then(
          (result) => {
            if (result === false) {
              if (this.latestMotionTokenByChar.get(characterId) === token) {
                actor.instantNextMotion = false;
              }
              reportFailure(new Error('model.motion resolved false (motion not started)'));
              return;
            }
            if (this.latestMotionTokenByChar.get(characterId) !== token) return; // stale late resolve
            actor.lastMotionCue = { group, index, startedAtMs: this.clockNowMs };
            const durMs = (clipDurationMs ?? 2_000) / motionSpeed;
            actor.motionBusyUntilMs = Math.max(
              actor.motionBusyUntilMs ?? 0,
              this.clockNowMs + Math.max(500, durMs) + 600,
            );
          },
          (err: unknown) => {
            if (this.latestMotionTokenByChar.get(characterId) === token) {
              actor.instantNextMotion = false;
            }
            reportFailure(err);
          },
        );
      } else {
        if (this.latestMotionTokenByChar.get(characterId) === token) {
          actor.instantNextMotion = false;
        }
        reportFailure(new Error('model.motion returned no async completion handle'));
      }
    } catch (err) {
      if (this.latestMotionTokenByChar.get(characterId) === token) {
        actor.instantNextMotion = false;
      }
      reportFailure(err);
    }
  }

  /** Apply an expression (no-op for placeholders; dedups identical active clip). */
  setExpression(characterId: number, expression: string, force = false): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined || expression.length === 0) return;
    if (!force && actor.lastExpressionName === expression) return;
    actor.lastExpressionName = expression;
    actor.expressionChangedAtMs = this.clockNowMs;
    try {
      const e = actor.model.expression?.(expression);
      if (e && typeof (e as Promise<unknown>).catch === 'function') {
        void (e as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Missing expression names are non-fatal.
    }
  }

  destroyAll(): void {
    this.clear();
  }
}
