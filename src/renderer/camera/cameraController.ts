/**
 * Pure-TS smooth camera controller for the BandoriTheater 16:9 stage.
 *
 * Coordinates are centered "stage-width units": the full 16:9 stage spans
 * `[-0.5, +0.5]` horizontally at zoom 1.0, so a zoom of `z` shows a visible
 * half-width of `0.5 / z`.
 *
 * Implements the NotesTheater-derived rules from doc 00 §3.1:
 *  - auto smooth durations: FOCUS_PUSH 0.35 s, FOCUS_RETURN 0.55 s,
 *    FOCUS_PAN 0.5 s, FOCUS_CLOSE_PAN 0.4 s, FOCUS_MOVE 0.5 s, TRACK 0.5 s,
 *  - an explicit `durationSec === 0` is a hard cut and is NEVER substituted,
 *  - blocking off-screen pull-back (even when `noWait: true`),
 *  - `syncCloseSafeFraming` neighbor clearance (distance >= close),
 *  - every `Focus` resets `fieldRotation.{character,background}.y = 0`,
 *  - Focus / Zoom / PanV2 / Track / Shake / Dolly commands.
 */
import {
  CAMERA_DISTANCE_ZOOM,
  CAMERA_DURATIONS,
  easeFor,
  isHardCut,
  normalizeDuration,
  type CameraCommand,
  type CameraDistance,
  type EaseName,
  type StageSlot,
} from '../../common/storySchema.js';
import {
  FIVE_SLOT_LAYOUT,
  LOGICAL_STAGE_WIDTH,
  mulberry32,
  slotToWorldX,
  slotXRatio,
} from '../live2d/stageLayout.js';

// ---------------------------------------------------------------------------
// Public duration constants (re-exported for tests / docs)
// ---------------------------------------------------------------------------

export const FOCUS_MOVE = CAMERA_DURATIONS.FOCUS_MOVE;
export const FOCUS_PUSH = CAMERA_DURATIONS.FOCUS_PUSH;
export const FOCUS_RETURN = CAMERA_DURATIONS.FOCUS_RETURN;
export const FOCUS_PAN = CAMERA_DURATIONS.FOCUS_PAN;
export const FOCUS_CLOSE_PAN = CAMERA_DURATIONS.FOCUS_CLOSE_PAN;
export const TRACK_DEFAULT = CAMERA_DURATIONS.TRACK_DEFAULT;
export const DOLLY_DEFAULT = CAMERA_DURATIONS.DOLLY_DEFAULT;
export const SHAKE_DEFAULT = CAMERA_DURATIONS.SHAKE_DEFAULT;

/** Distance index at which close-up framing rules kick in (`close = 4`). */
export const CLOSE_DISTANCE: CameraDistance = 4;
/** Neighbor clearance margin (slot-spacing units) from doc 02 §3.1. */
export const CLOSE_SAFE_NEIGHBOR_MARGIN = 0.95;
/** `isInFrame` threshold as a fraction of the visible half-width. */
export const IN_FRAME_THRESHOLD = 0.7;
/** World width of one 5-slot spacing step (`LeftInside → Center`). */
export const CHARACTER_SPACING_WORLD =
  FIVE_SLOT_LAYOUT.Center.xRatio - FIVE_SLOT_LAYOUT.LeftInside.xRatio;

const EPSILON = 1e-6;

// ---------------------------------------------------------------------------
// Basic math helpers
// ---------------------------------------------------------------------------

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Effective zoom multiplier for a distance preset + explicit `zoomMul`. */
export function distanceZoom(distance: CameraDistance, zoomMul = 1): number {
  const mul = Number.isFinite(zoomMul) && zoomMul > 0 ? zoomMul : 1;
  return CAMERA_DISTANCE_ZOOM[distance] * mul;
}

/** Visible half-width in stage-width units at a given zoom. */
export function visibleHalfWidth(zoom: number): number {
  return 0.5 / Math.max(1e-4, zoom);
}

/** True when a world x is inside the camera frame (`|dx| <= 0.7 * halfWidth`). */
export function isInFrame(
  worldX: number,
  cameraX: number,
  zoom: number,
  threshold: number = IN_FRAME_THRESHOLD,
): boolean {
  return Math.abs(worldX - cameraX) <= threshold * visibleHalfWidth(zoom);
}

/** Easing curves for the six `CAMERA_EASES` names (deterministic). */
export function applyEase(ease: EaseName, t: number): number {
  const x = clamp01(t);
  switch (ease) {
    case 'OutQuad':
      return 1 - (1 - x) * (1 - x);
    case 'OutSine':
      return Math.sin((x * Math.PI) / 2);
    case 'Linear':
      return x;
    case 'OutQuint':
      return 1 - (1 - x) ** 5;
    case 'InOutSine':
      return -(Math.cos(Math.PI * x) - 1) / 2;
    case 'InOutQuad':
      return x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;
    default:
      return x;
  }
}

// ---------------------------------------------------------------------------
// Shots, transitions, field rotation
// ---------------------------------------------------------------------------

export interface CameraShotSpec {
  readonly distance: CameraDistance;
  /** Centered stage-width-normalized x (`-0.5 … +0.5`). */
  readonly x: number;
  readonly y: number;
  readonly zoomMul: number;
}

export function createShot(overrides: Partial<CameraShotSpec> = {}): CameraShotSpec {
  return {
    distance: overrides.distance ?? 0,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    zoomMul: overrides.zoomMul ?? 1,
  };
}

export interface FieldRotation {
  readonly character: { readonly x: number; readonly y: number; readonly z: number };
  readonly background: { readonly x: number; readonly y: number; readonly z: number };
}

export function createFieldRotation(): FieldRotation {
  return {
    character: { x: 0, y: 0, z: 0 },
    background: { x: 0, y: 0, z: 0 },
  };
}

/** Return a copy with both Y rotations zeroed (Focus always calls this). */
export function resetFieldRotationY(rotation: FieldRotation): FieldRotation {
  return {
    character: { ...rotation.character, y: 0 },
    background: { ...rotation.background, y: 0 },
  };
}

export interface CameraCommandInput {
  readonly command: CameraCommand;
  readonly targetCharacterId?: number;
  readonly targetSlot?: StageSlot;
  readonly distance?: CameraDistance;
  readonly zoomMul?: number;
  readonly panX?: number;
  readonly panAngleDeg?: number;
  readonly trackX?: number;
  readonly dollyStrength?: number;
  readonly shakeStrength?: number;
  /** `undefined` → auto duration; explicit `0` → hard cut (never substituted). */
  readonly durationSec?: number;
  readonly ease?: EaseName;
  readonly noWait?: boolean;
  readonly sharpBg?: boolean;
}

export interface ExecuteContext {
  /** World x of the next `say` speaker (for off-screen blocking checks). */
  readonly nextSpeakerX?: number;
  readonly layoutChanged?: boolean;
  readonly newlyStagedWorldX?: readonly number[];
}

export interface CameraTransition {
  readonly command: CameraCommand;
  readonly from: CameraShotSpec;
  readonly to: CameraShotSpec;
  readonly startMs: number;
  readonly durationMs: number;
  readonly ease: EaseName;
  readonly hardCut: boolean;
  readonly panAngleDeg: number;
  readonly shakeStrength: number;
  readonly dollyStrength: number;
  readonly sharpBg: boolean;
}

export interface CameraCommandResult {
  readonly command: CameraCommand;
  readonly durationSec: number;
  readonly durationMs: number;
  readonly hardCut: boolean;
  readonly autoDuration: boolean;
  readonly ease: EaseName;
  readonly blocking: boolean;
  readonly from: CameraShotSpec;
  readonly to: CameraShotSpec;
}

export interface CameraFrame {
  readonly command: CameraCommand | 'Idle';
  readonly distance: CameraDistance;
  readonly zoom: number;
  readonly zoomMul: number;
  readonly x: number;
  readonly y: number;
  readonly panX: number;
  readonly panY: number;
  readonly fieldRotation: FieldRotation;
  readonly shakeX: number;
  readonly shakeY: number;
  readonly shakeStrength: number;
  readonly dolly: number;
  readonly panAngleDeg: number;
  readonly progress: number;
  readonly transitioning: boolean;
  readonly sharpBg: boolean;
}

// ---------------------------------------------------------------------------
// Auto-duration + explicit-0 resolution
// ---------------------------------------------------------------------------

/** Focus auto-duration: push 0.35 / return 0.55 / pan 0.5 / close pan 0.4 / move 0.5. */
export function autoFocusDuration(from: CameraShotSpec, to: CameraShotSpec): number {
  if (to.distance > from.distance) return FOCUS_PUSH;
  if (to.distance < from.distance) return FOCUS_RETURN;
  const moved = Math.abs(to.x - from.x) > EPSILON;
  if (moved) return to.distance >= CLOSE_DISTANCE ? FOCUS_CLOSE_PAN : FOCUS_PAN;
  return FOCUS_MOVE;
}

/** Auto-duration for any camera command. */
export function autoDurationFor(
  command: CameraCommand,
  from: CameraShotSpec,
  to: CameraShotSpec,
): number {
  switch (command) {
    case 'Focus':
      return autoFocusDuration(from, to);
    case 'Zoom': {
      const fromZoom = distanceZoom(from.distance, from.zoomMul);
      const toZoom = distanceZoom(to.distance, to.zoomMul);
      if (toZoom > fromZoom + EPSILON) return FOCUS_PUSH;
      if (toZoom < fromZoom - EPSILON) return FOCUS_RETURN;
      return FOCUS_MOVE;
    }
    case 'PanV2':
      return to.distance >= CLOSE_DISTANCE ? FOCUS_CLOSE_PAN : FOCUS_PAN;
    case 'Track':
      return TRACK_DEFAULT;
    case 'Shake':
      return SHAKE_DEFAULT;
    case 'Dolly':
      return DOLLY_DEFAULT;
    default:
      return FOCUS_MOVE;
  }
}

export interface ResolvedDuration {
  readonly durationSec: number;
  readonly durationMs: number;
  readonly auto: boolean;
  readonly hardCut: boolean;
}

/**
 * Resolve a camera transition duration.
 * `undefined` → auto fallback; explicit `0` → hard cut preserved verbatim.
 */
export function resolveCameraDuration(
  command: CameraCommand,
  durationSec: number | undefined,
  from: CameraShotSpec,
  to: CameraShotSpec,
): ResolvedDuration {
  const autoSec = autoDurationFor(command, from, to);
  if (durationSec === 0) {
    return { durationSec: 0, durationMs: 0, auto: false, hardCut: true };
  }
  if (durationSec === undefined || Number.isNaN(durationSec)) {
    const resolved = normalizeDuration(undefined, autoSec);
    return { durationSec: resolved, durationMs: resolved * 1000, auto: true, hardCut: false };
  }
  const resolved = normalizeDuration(durationSec, autoSec);
  return {
    durationSec: resolved,
    durationMs: resolved * 1000,
    auto: false,
    hardCut: isHardCut(durationSec),
  };
}

// ---------------------------------------------------------------------------
// Blocking off-screen pull-back
// ---------------------------------------------------------------------------

export interface BlockingContext {
  readonly durationMs: number;
  readonly noWait: boolean;
  readonly fromDistance: CameraDistance;
  readonly toDistance: CameraDistance;
  readonly cameraX: number;
  readonly cameraZoom: number;
  readonly nextSpeakerX?: number;
  readonly layoutChanged?: boolean;
  readonly newlyStagedWorldX?: readonly number[];
}

/**
 * Force `blocking` (even when `noWait: true`) when a timed move would leave
 * the next speaker off-frame, is a pull-back, or a layout change happens
 * during/into a close-up or stages a new actor off-frame.
 */
export function shouldForceBlocking(ctx: BlockingContext): boolean {
  if (ctx.durationMs <= 0) return false;
  if (ctx.nextSpeakerX !== undefined && !isInFrame(ctx.nextSpeakerX, ctx.cameraX, ctx.cameraZoom)) {
    return true;
  }
  if (ctx.toDistance < ctx.fromDistance) return true;
  if (ctx.layoutChanged) {
    if (ctx.fromDistance >= CLOSE_DISTANCE) return true;
    const newly = ctx.newlyStagedWorldX ?? [];
    if (newly.some((x) => !isInFrame(x, ctx.cameraX, ctx.cameraZoom))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// syncCloseSafeFraming
// ---------------------------------------------------------------------------

export interface CloseSafeActor {
  readonly characterId: number;
  /** World x in centered stage-width units. */
  readonly worldX: number;
  readonly depthZ?: number;
}

export interface CloseSafeFramingParams {
  readonly distance: CameraDistance;
  /** Focused world x (centered stage-width units). */
  readonly focusX: number;
  readonly zoomMul?: number;
  readonly actors: readonly CloseSafeActor[];
  readonly focusedCharacterIds?: readonly number[];
  readonly margin?: number;
}

export interface CloseSafeOffset {
  readonly characterId: number;
  /** World-unit offset to apply (0 for the focused actor and on pull-back). */
  readonly offset: number;
}

/**
 * Close-safe half width in slot-spacing units (1 unit = adjacent inner slot
 * spacing). Matches doc 02: `closeSafeHalfWidth(distZoom, min(1, zoomMul), z)`.
 */
export function closeSafeHalfWidth(distanceZoomValue: number, zoomMul = 1, depthZ = 0): number {
  const clampedMul = Math.min(1, Math.max(1e-4, zoomMul));
  const zoom = Math.max(1e-4, distanceZoomValue * clampedMul);
  return (1 / zoom) * (1 + Math.max(0, depthZ));
}

/**
 * `syncCloseSafeFraming`: during a single-character close-up
 * (`distance >= close`) nudge adjacent non-focused actors outward by
 * `minClearance - |delta|`; restore offsets to `0` on pull-back.
 */
export function computeCloseSafeFraming(params: CloseSafeFramingParams): CloseSafeOffset[] {
  const focused = new Set(params.focusedCharacterIds ?? []);
  const margin = params.margin ?? CLOSE_SAFE_NEIGHBOR_MARGIN;
  const closeUp = params.distance >= CLOSE_DISTANCE;
  const focusSlotUnits = params.focusX / CHARACTER_SPACING_WORLD;
  const clearance =
    closeSafeHalfWidth(CAMERA_DISTANCE_ZOOM[params.distance], params.zoomMul ?? 1, 0) + margin;

  return params.actors.map((actor) => {
    if (!closeUp || focused.has(actor.characterId)) {
      return { characterId: actor.characterId, offset: 0 };
    }
    const actorSlotUnits = actor.worldX / CHARACTER_SPACING_WORLD;
    const delta = actorSlotUnits - focusSlotUnits;
    const depth = Math.max(0, actor.depthZ ?? 0);
    const actorClearance =
      depth > 0
        ? closeSafeHalfWidth(CAMERA_DISTANCE_ZOOM[params.distance], params.zoomMul ?? 1, depth) +
          margin
        : clearance;
    const distance = Math.abs(delta);
    if (distance >= actorClearance) {
      return { characterId: actor.characterId, offset: 0 };
    }
    const direction = delta >= 0 ? 1 : -1;
    const push = (actorClearance - distance) * direction;
    return { characterId: actor.characterId, offset: push * CHARACTER_SPACING_WORLD };
  });
}

// ---------------------------------------------------------------------------
// Deterministic shake
// ---------------------------------------------------------------------------

export interface ShakeOffset {
  readonly x: number;
  readonly y: number;
}

/** Deterministic decaying shake (sinusoid + seeded phase; no Math.random). */
export function shakeOffset(
  seed: number,
  elapsedMs: number,
  durationMs: number,
  strength = 1,
): ShakeOffset {
  if (durationMs <= 0 || elapsedMs <= 0 || elapsedMs >= durationMs) return { x: 0, y: 0 };
  const progress = elapsedMs / durationMs;
  const decay = 1 - progress;
  const rng = mulberry32((seed >>> 0) ^ 0xa511e9b3);
  const phase = rng() * Math.PI * 2;
  const amplitude = Math.max(0, strength) * 18 * decay;
  const t = elapsedMs / 1000;
  return {
    x: amplitude * Math.sin(t * Math.PI * 2 * 11 + phase),
    y: amplitude * 0.6 * Math.sin(t * Math.PI * 2 * 13 + phase * 1.7),
  };
}

// ---------------------------------------------------------------------------
// CameraController
// ---------------------------------------------------------------------------

export interface CameraControllerOptions {
  readonly initialDistance?: CameraDistance;
  readonly initialX?: number;
  readonly initialZoomMul?: number;
}

export class CameraController {
  private current: CameraShotSpec;
  private transition: CameraTransition | null = null;
  private lastCommand: CameraCommand | 'Idle' = 'Idle';
  private panX = 0;
  private panY = 0;
  private fieldRotation: FieldRotation = createFieldRotation();
  private closeOffsets: CloseSafeOffset[] = [];
  private dolly = 0;
  private panAngleDeg = 0;
  private sharpBg = false;
  private lastShakeSeed = 1;

  constructor(options: CameraControllerOptions = {}) {
    this.current = createShot({
      distance: options.initialDistance ?? 0,
      x: options.initialX ?? 0,
      zoomMul: options.initialZoomMul ?? 1,
    });
  }

  /** Current logical shot (target of the active transition, else settled shot). */
  get shot(): CameraShotSpec {
    return this.current;
  }

  get activeTransition(): CameraTransition | null {
    return this.transition;
  }

  get closeSafeOffsets(): readonly CloseSafeOffset[] {
    return this.closeOffsets;
  }

  get fieldRotationState(): FieldRotation {
    return this.fieldRotation;
  }

  /** Build the target shot for a command without mutating state. */
  private resolveTarget(input: CameraCommandInput): CameraShotSpec {
    const from = this.current;
    let distance: CameraDistance = input.distance ?? from.distance;
    let zoomMul = input.zoomMul ?? from.zoomMul;
    let x = from.x;
    let y = from.y;

    if (input.targetSlot !== undefined) {
      x = slotToWorldX(input.targetSlot);
    } else if (input.panX !== undefined) {
      x = input.panX;
    }

    switch (input.command) {
      case 'Zoom':
        if (input.zoomMul === undefined && input.distance === undefined) {
          zoomMul = 1;
        }
        break;
      case 'PanV2':
        if (input.distance !== undefined) distance = input.distance;
        break;
      case 'Track':
        x = from.x + (input.trackX ?? 0);
        break;
      case 'Shake':
        break;
      case 'Dolly':
        zoomMul = from.zoomMul * (1 + (input.dollyStrength ?? 0.2));
        break;
      case 'Focus':
        if (
          distance === 0 &&
          input.targetSlot === undefined &&
          input.targetCharacterId === undefined &&
          input.panX === undefined
        ) {
          x = 0;
          y = 0;
          zoomMul = input.zoomMul ?? 1;
        }
        break;
      default:
        break;
    }
    return { distance, x, y, zoomMul };
  }

  /**
   * Execute one camera command at virtual time `nowMs`.
   * An explicit `durationSec === 0` applies a hard cut immediately.
   */
  execute(
    input: CameraCommandInput,
    nowMs: number,
    context: ExecuteContext = {},
  ): CameraCommandResult {
    const from = this.current;
    const to = this.resolveTarget(input);
    const resolved = resolveCameraDuration(input.command, input.durationSec, from, to);
    const ease = easeFor(input.command, resolved.durationSec, input.ease);
    const zoom = distanceZoom(to.distance, to.zoomMul);
    const forcedBlocking = shouldForceBlocking({
      durationMs: resolved.durationMs,
      noWait: input.noWait === true,
      fromDistance: from.distance,
      toDistance: to.distance,
      cameraX: to.x,
      cameraZoom: zoom,
      nextSpeakerX: context.nextSpeakerX,
      layoutChanged: context.layoutChanged,
      newlyStagedWorldX: context.newlyStagedWorldX,
    });
    const blocking = forcedBlocking || input.noWait !== true;

    if (input.command === 'Focus') {
      // Focus MUST reset the PanV2 Y rotation so angles never leak.
      this.fieldRotation = resetFieldRotationY(this.fieldRotation);
    }

    if (input.command === 'Shake') {
      this.lastShakeSeed = Math.max(1, Math.floor(nowMs) + input.command.length);
    }
    if (input.command === 'Dolly') {
      this.dolly = input.dollyStrength ?? 0.2;
    }
    if (input.command === 'PanV2') {
      this.panAngleDeg = input.panAngleDeg ?? 0;
    }
    if (input.command === 'Track') {
      this.panX += input.trackX ?? 0;
    }
    this.sharpBg = input.sharpBg === true;
    this.lastCommand = input.command;

    if (resolved.hardCut) {
      this.current = to;
      this.transition = null;
      if (input.command === 'PanV2') {
        this.fieldRotation = {
          character: { ...this.fieldRotation.character, y: this.panAngleDeg },
          background: { ...this.fieldRotation.background, y: this.panAngleDeg },
        };
      }
      return {
        command: input.command,
        durationSec: 0,
        durationMs: 0,
        hardCut: true,
        autoDuration: false,
        ease,
        blocking,
        from,
        to,
      };
    }

    this.transition = {
      command: input.command,
      from,
      to,
      startMs: nowMs,
      durationMs: resolved.durationMs,
      ease,
      hardCut: false,
      panAngleDeg: input.command === 'PanV2' ? (input.panAngleDeg ?? 0) : 0,
      shakeStrength: input.command === 'Shake' ? (input.shakeStrength ?? 1) : 0,
      dollyStrength: input.command === 'Dolly' ? (input.dollyStrength ?? 0.2) : 0,
      sharpBg: input.sharpBg === true,
    };
    // Zoom / PanV2 transitions interpolate toward the new shot; the logical
    // current shot becomes the target once the transition completes.
    this.current = to;
    return {
      command: input.command,
      durationSec: resolved.durationSec,
      durationMs: resolved.durationMs,
      hardCut: false,
      autoDuration: resolved.auto,
      ease,
      blocking,
      from,
      to,
    };
  }

  /** Sample the camera state at `nowMs` (pure, deterministic). */
  sample(nowMs: number): CameraFrame {
    const transition = this.transition;
    const target = this.current;
    if (transition === null) {
      const zoom = distanceZoom(target.distance, target.zoomMul);
      return {
        command: this.lastCommand,
        distance: target.distance,
        zoom,
        zoomMul: target.zoomMul,
        x: target.x,
        y: target.y,
        panX: this.panX,
        panY: this.panY,
        fieldRotation: this.fieldRotation,
        shakeX: 0,
        shakeY: 0,
        shakeStrength: 0,
        dolly: this.dolly,
        panAngleDeg: this.panAngleDeg,
        progress: 1,
        transitioning: false,
        sharpBg: this.sharpBg,
      };
    }

    const raw =
      transition.durationMs <= 0
        ? 1
        : clamp01((nowMs - transition.startMs) / transition.durationMs);
    const eased = applyEase(transition.ease, raw);
    const fromZoom = distanceZoom(transition.from.distance, transition.from.zoomMul);
    const toZoom = distanceZoom(transition.to.distance, transition.to.zoomMul);
    const zoom = lerp(fromZoom, toZoom, eased);
    const x = lerp(transition.from.x, transition.to.x, eased);
    const y = lerp(transition.from.y, transition.to.y, eased);

    let fieldRotation = this.fieldRotation;
    if (transition.command === 'PanV2') {
      const angle = transition.panAngleDeg * eased;
      fieldRotation = {
        character: { ...fieldRotation.character, y: angle },
        background: { ...fieldRotation.background, y: angle },
      };
    }

    let shakeX = 0;
    let shakeY = 0;
    let shakeStrength = 0;
    if (transition.shakeStrength > 0) {
      const offset = shakeOffset(
        this.lastShakeSeed,
        nowMs - transition.startMs,
        transition.durationMs,
        transition.shakeStrength,
      );
      shakeX = offset.x;
      shakeY = offset.y;
      shakeStrength = transition.shakeStrength;
    }

    if (raw >= 1) {
      this.transition = null;
      this.fieldRotation = fieldRotation;
      this.current = transition.to;
    }

    return {
      command: transition.command,
      distance: raw >= 1 ? transition.to.distance : transition.from.distance,
      zoom,
      zoomMul: lerp(transition.from.zoomMul, transition.to.zoomMul, eased),
      x,
      y,
      panX: this.panX,
      panY: this.panY,
      fieldRotation,
      shakeX,
      shakeY,
      shakeStrength,
      dolly: transition.dollyStrength > 0 ? transition.dollyStrength * eased : this.dolly,
      panAngleDeg: transition.panAngleDeg * eased,
      progress: raw,
      transitioning: raw < 1,
      sharpBg: transition.sharpBg,
    };
  }

  /**
   * Recompute close-safe neighbor offsets for the current shot.
   * Returns the offsets; callers apply them to the Live2D model x positions.
   */
  syncCloseSafeFraming(
    actors: readonly CloseSafeActor[],
    focusedCharacterIds: readonly number[],
    zoomMul?: number,
  ): CloseSafeOffset[] {
    const shot = this.current;
    const offsets = computeCloseSafeFraming({
      distance: shot.distance,
      focusX: shot.x,
      zoomMul: zoomMul ?? shot.zoomMul,
      actors,
      focusedCharacterIds,
    });
    this.closeOffsets = offsets;
    return offsets;
  }

  /** Deterministically reset to `full` / center and close all transient state. */
  reset(nowMs = 0): void {
    void nowMs;
    this.current = createShot({ distance: 0, x: 0, y: 0, zoomMul: 1 });
    this.transition = null;
    this.lastCommand = 'Idle';
    this.panX = 0;
    this.panY = 0;
    this.fieldRotation = createFieldRotation();
    this.closeOffsets = [];
    this.dolly = 0;
    this.panAngleDeg = 0;
    this.sharpBg = false;
  }

  /** Close dangling transitions at a scene boundary without moving the shot. */
  closeSceneBoundary(): void {
    this.transition = null;
    this.dolly = 0;
    this.closeOffsets = [];
  }
}

/** World x for a StageSlot (convenience re-export for callers/tests). */
export function slotWorldX(slot: StageSlot, offsetPx = 0): number {
  return slotXRatio(slot) - 0.5 + offsetPx / LOGICAL_STAGE_WIDTH;
}
