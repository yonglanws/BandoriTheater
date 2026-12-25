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

export interface Live2dLoadOptions {
  /** Force the clean-room placeholder (tests / missing SDK). */
  readonly forcePlaceholder?: boolean;
  readonly baseScale?: number;
  readonly onWarning?: (message: string) => void;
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
  baseX: number;
  baseY: number;
  baseScale: number;
  alpha: number;
  brightness: number;
  dimFilter?: { matrix: number[] } | null;
  hookAttached?: boolean;
  lastMotionGroup?: string;
  lastExpressionName?: string;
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
  // Real GBP dims listeners with color multiplication (not alpha translucency,
  // which makes bright backgrounds bleed through faces like a ghost).
  model.alpha = actor.placeholder ? actor.alpha : 1;
  if (typeof model.scale.set === 'function') {
    model.scale.set(actor.baseScale, actor.baseScale);
  } else {
    model.scale.x = actor.baseScale;
    model.scale.y = actor.baseScale;
  }
  if (!actor.placeholder) {
    const filterable = model as unknown as {
      filters?: unknown[] | null;
      zIndex?: number;
      tint?: number;
    };
    if (actor.brightness >= 0.99) {
      filterable.filters = null;
      filterable.tint = 0xffffff;
    } else if (actor.dimFilter !== undefined && actor.dimFilter !== null) {
      const b = Math.max(0, Math.min(1, actor.brightness));
      actor.dimFilter.matrix = [b, 0, 0, 0, 0, 0, b, 0, 0, 0, 0, 0, b, 0, 0, 0, 0, 0, 1, 0];
      filterable.filters = [actor.dimFilter];
    } else {
      const ch = Math.max(0, Math.min(255, Math.round(actor.brightness * 255)));
      filterable.tint = (ch << 16) | (ch << 8) | ch;
    }
    filterable.zIndex = actor.brightness >= 0.99 ? 20 : 10;
  }
}

export class Live2dStageRuntime {
  private readonly actors = new Map<number, Live2dActorState>();
  private readonly loadOptions: Live2dLoadOptions;
  private lastFrameMs: number | null = null;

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
    const internalModel = (
      result.model as unknown as {
        internalModel?: {
          on?: (event: string, fn: () => void) => void;
          eyeBlink?: unknown;
          updateNaturalMovements?: () => void;
          motionManager?: {
            groups?: { idle?: string };
            definitions?: Record<string, unknown>;
            queueManager?: { startMotion?: (motion: unknown) => unknown };
            _startMotion?: (motion: unknown, onFinish?: () => void) => unknown;
          };
        };
      }
    ).internalModel;
    if (!result.placeholder && internalModel !== undefined) {
      // Stop built-in random blink & sine-wave bobbing from fighting `.mtn`.
      internalModel.eyeBlink = undefined;
      if (typeof internalModel.updateNaturalMovements === 'function') {
        internalModel.updateNaturalMovements = () => undefined;
      }
      // GBP names idle clips `idle01` (not `idle`); bind it so finished
      // gestures ease into natural breathing instead of snapping to T-pose.
      const mm = internalModel.motionManager;
      if (mm !== undefined) {
        if (mm.groups !== undefined && mm.definitions !== undefined && 'idle01' in mm.definitions) {
          mm.groups.idle = 'idle01';
        }
        // Smooth crossfade: let MotionQueueManager blend previous -> next
        // over fadeOut/fadeIn instead of abruptly calling stopAllMotions().
        if (mm.queueManager !== undefined && typeof mm.queueManager.startMotion === 'function') {
          const queueManager = mm.queueManager;
          mm._startMotion = (motion: unknown, onFinish?: () => void) => {
            if (motion !== null && typeof motion === 'object') {
              const m = motion as {
                onFinishHandler?: () => void;
                setFadeIn?: (ms: number) => void;
                setFadeOut?: (ms: number) => void;
              };
              m.onFinishHandler = onFinish;
              m.setFadeIn?.(350);
              m.setFadeOut?.(350);
            }
            return queueManager.startMotion?.(motion);
          };
        }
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
          const mouth = mouthOpenValue(live.lipSyncMode, live.rms);
          if (blink.isBlinking) {
            const eyeOpen = 1 - blink.amount;
            setCoreParam(live.model, isC2 ? BLINK_PARAM_LEFT_C2 : BLINK_PARAM_LEFT_C4, eyeOpen);
            setCoreParam(live.model, isC2 ? BLINK_PARAM_RIGHT_C2 : BLINK_PARAM_RIGHT_C4, eyeOpen);
          }
          setCoreParam(live.model, isC2 ? MOUTH_PARAM_C2 : MOUTH_PARAM_C4, mouth);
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
      baseX: 0,
      baseY: 0,
      baseScale: this.loadOptions.baseScale ?? 1,
      alpha: 1,
      brightness: 1,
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
      baseX: 0,
      baseY: 0,
      baseScale: this.loadOptions.baseScale ?? 1,
      alpha: 1,
      brightness: 1,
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
  }

  /** Apply a computed `StageLayoutEntry` (logical 1280×720 px coordinates). */
  applyLayout(entries: readonly StageLayoutEntry[]): void {
    const visibleIds = new Set<number>();
    for (const entry of entries) {
      visibleIds.add(entry.characterId);
      const actor = this.actors.get(entry.characterId);
      if (actor === undefined) continue;
      // Exact official GBP CN waist-up framing (calibrated against event190-01):
      // scale 1.32× matches real Rui/Tae/Kasumi torso span (497 px vs 494 px @ 720p);
      // baseY = -42 lifts crown to ~2.5–12% H and belt line right above the dialogue box (~71–74% H).
      let fittedScale = entry.scale;
      if (!actor.placeholder) {
        const internal = actor.model.internalModel as
          { originalHeight?: number; height?: number } | undefined;
        const rawHeight = internal?.originalHeight || internal?.height || 0;
        if (rawHeight > 0) {
          fittedScale = (720 * 1.32 * entry.scale) / rawHeight;
        }
        const anchor = (actor.model as unknown as { anchor?: { set(x: number, y: number): void } })
          .anchor;
        anchor?.set?.(0.5, 0.0);
      }
      actor.baseX = entry.x;
      actor.baseY = actor.placeholder ? entry.y : -42;
      actor.baseScale = fittedScale;
      actor.alpha = entry.alpha;
      actor.brightness = entry.brightness;
      actor.model.visible = true;
      applyModelTransform(actor);
    }
    for (const [id, actor] of this.actors.entries()) {
      if (!visibleIds.has(id)) {
        actor.model.visible = false;
      }
    }
  }

  /** Set per-actor lip-sync inputs (mode 2 keeps the mouth closed). */
  setLipSync(characterId: number, mode: LipSyncMode, rms: number): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined) return;
    actor.lipSyncMode = mode;
    actor.rms = rms;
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

  /** Drive deterministic blink / breathing / mouth parameters with 60 Hz substeps. */
  updateFrame(nowMs: number): void {
    const startMs = this.lastFrameMs === null ? nowMs - FIXED_STEP_MS : this.lastFrameMs;
    const totalDelta = Math.max(0, Math.min(200, nowMs - startMs));
    this.lastFrameMs = nowMs;

    // Substep Live2D in fixed 16.67 ms ticks so physics & motions never jitter
    // when capture advances multiple 60 Hz story frames at once.
    const substeps = Math.max(1, Math.round(totalDelta / FIXED_STEP_MS));
    const stepDt = totalDelta > 0 ? totalDelta / substeps : FIXED_STEP_MS;
    const hasVisibleRealActor = [...this.actors.values()].some(
      (actor) => actor.model.visible && !actor.placeholder,
    );

    if (hasVisibleRealActor) {
      for (let s = 1; s <= substeps; s += 1) {
        const substepNow = startMs + stepDt * s;
        setLive2dVirtualClock(substepNow);
        for (const actor of this.actors.values()) {
          if (!actor.model.visible || actor.placeholder) continue;
          const updatable = actor.model as unknown as { update?: (deltaMs: number) => void };
          updatable.update?.(stepDt);
        }
      }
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
        setCoreParam(actor.model, isC2 ? MOUTH_PARAM_C2 : MOUTH_PARAM_C4, mouth);
        setCoreParam(actor.model, isC2 ? BREATH_PARAM_C2 : BREATH_PARAM_C4, breathing.paramBreath);
      }
      if (actor.placeholder) {
        actor.model.y = actor.baseY + breathing.headOffsetY;
      }
    }
  }

  /**
   * Play a motion group on a loaded model (no-op for placeholders).
   * Uses `MotionPriority.FORCE` (3) so new gestures actually preempt an active
   * `NORMAL` clip, while deduping identical consecutive requests (`layout` -> `say`).
   */
  playMotion(characterId: number, group: string, index = 0, force = false): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined || group.length === 0) return;
    if (!force && actor.lastMotionGroup === group) return;
    actor.lastMotionGroup = group;
    try {
      const m = actor.model.motion?.(group, index, 3);
      if (m && typeof (m as Promise<unknown>).catch === 'function') {
        void (m as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Missing motion groups are non-fatal.
    }
  }

  /** Apply an expression (no-op for placeholders; dedups identical active clip). */
  setExpression(characterId: number, expression: string, force = false): void {
    const actor = this.actors.get(characterId);
    if (actor === undefined || expression.length === 0) return;
    if (!force && actor.lastExpressionName === expression) return;
    actor.lastExpressionName = expression;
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
