/**
 * Deterministic story timeline player.
 *
 * Executes the `StoryScript` IR beat-by-beat on the 60 Hz `VirtualClock`:
 *  - `say` (typewriter, lip-sync modes, speaker highlight),
 *  - `layout` (5-slot staging, trio ±95 px, appear/move/hide/motion),
 *  - `wait` / `sound` (BGM `00_Muon` silence),
 *  - `effect` (all 16 GBP specialEffectData types via `EffectController`),
 *  - `titleCard` / `telop` / `choice` / `emotionIcon` (DOM overlay),
 *  - `camera` (Focus / Zoom / PanV2 / Track / Shake / Dolly via `CameraController`).
 *
 * Also implements the `RenderDriver` consumed by `createTheaterBridge()`:
 * `init` → `loadStory` → `stepFrames` → `captureFrame` → `renderToEnd`.
 */
import {
  Assets,
  Container,
  Graphics,
  RenderTexture,
  Sprite,
  Texture,
  type Application,
} from 'pixi.js';
import { getCharacterProfile } from '../common/bandori/characters.js';
import type {
  BridgeInitOptions,
  BridgeInitResult,
  PreferredPixelFormat,
  RenderJobPayload,
  RenderSummary,
  RendererDiagnostics,
  RendererState,
  ResolvedAssetMap,
  ResolvedBackgroundAsset,
} from '../common/bridgeProtocol.js';
import {
  DUO_SPEAKER_ID,
  type CameraBeat,
  type EffectBeat,
  type EmotionIconBeat,
  type LayoutBeat,
  type SayBeat,
  type StageSlot,
  type StoryBeat,
  type StoryScript,
  type TelopBeat,
} from '../common/storySchema.js';
import {
  framesForSeconds,
  storyFrameForVideoFrame,
  storyMillis,
  storyStepsForVideoFrame,
  totalVideoFrames,
} from '../common/timing.js';
import { CameraController, type CameraFrame } from './camera/cameraController.js';
import { BinaryFrameSender, RsStreamClient, type RenderDriver } from './capture/bridgeClient.js';
import {
  isCubism2SdkLoaded,
  isCubism4SdkLoaded,
  loadCubism2Sdk,
  loadCubism4Sdk,
  loadUiFont,
} from './capture/runtimeLoaders.js';
import {
  EffectController,
  anamorphicUnSqueeze,
  resolveEffectDuration,
  type EffectSample,
} from './effects/effectController.js';
import {
  GpuYuv420Converter,
  describeWebglRenderer,
  isSupportedYuvDimensions,
  type GpuYuvFormat,
} from './engine/gpuYuv420.js';
import { VirtualClock } from './engine/virtualClock.js';
import { Live2dStageRuntime, type Live2dActorState } from './live2d/live2dRuntime.js';
import {
  LOGICAL_STAGE_HEIGHT,
  LOGICAL_STAGE_WIDTH,
  computeStageLayout,
  mouthOpenValue,
  resolveBgmPlayback,
  sampleBlink,
  sampleBreathing,
  slotX,
  type BgmPlaybackState,
  type StageCharacter,
  type StageLayoutEntry,
} from './live2d/stageLayout.js';
import { TIMINGS_MS, typewriterVisibleChars } from './theme/tokens.js';
import { StoryOverlay } from './ui/storyOverlay.js';

// ---------------------------------------------------------------------------
// Deterministic duration helpers (pure, exported for tests)
// ---------------------------------------------------------------------------

/** Fixed speech lead-in before the first character (seconds). */
export const SAY_BASE_SEC = 0.9;
/** Per-character typewriter cadence (108 ms/char, doc 03 §5.1). */
export const SAY_PER_CHAR_SEC = 0.108;
/** Figure enter / layout move settle time (seconds). */
export const LAYOUT_SETTLE_SEC = 0.3;

export function sayDurationFrames(beat: SayBeat): number {
  const bodyFrames = framesForSeconds(SAY_BASE_SEC + beat.body.length * SAY_PER_CHAR_SEC);
  const waitFrames = beat.waitAfterSec !== undefined ? framesForSeconds(beat.waitAfterSec) : 0;
  return Math.max(1, bodyFrames + waitFrames);
}

export function estimateBeatFrames(beat: StoryBeat): number {
  switch (beat.kind) {
    case 'say':
      return sayDurationFrames(beat);
    case 'layout':
      if (!beat.blocking && (beat.delaySec ?? 0) === 0) return 0;
      return framesForSeconds(LAYOUT_SETTLE_SEC + (beat.delaySec ?? 0));
    case 'wait':
      return framesForSeconds(beat.durationSec);
    case 'effect': {
      const durationSec =
        beat.durationSec > 0 ? beat.durationSec : resolveEffectDuration(beat.effectType, undefined);
      return framesForSeconds(durationSec);
    }
    case 'sound':
      return framesForSeconds(beat.durationSec);
    case 'titleCard':
      return 0;
    case 'telop':
      return framesForSeconds(beat.durationSec);
    case 'choice':
      return 0;
    case 'emotionIcon':
      return framesForSeconds(beat.durationSec);
    case 'camera': {
      if (beat.durationSec === 0) return 0;
      if (beat.durationSec !== undefined) return framesForSeconds(beat.durationSec);
      return framesForSeconds(0.5);
    }
    default:
      return 1;
  }
}

export function estimateStoryFrames(story: StoryScript): number {
  let total = 0;
  for (const beat of story.beats) total += estimateBeatFrames(beat);
  return Math.max(1, total);
}

/** Deterministic gentle syllable-like voice-RMS envelope for lip-sync mode 1. */
export function pseudoLipSyncRms(nowMs: number, seed = 1): number {
  const phase = (seed % 17) * 0.7;
  const syllable = 0.5 + 0.5 * Math.sin(nowMs * 0.0075 + phase);
  const cadence = 0.6 + 0.4 * Math.sin(nowMs * 0.003 + phase * 1.3);
  const pause = Math.sin(nowMs * 0.0018 + phase * 0.5) > -0.72 ? 1 : 0.06;
  return Math.max(0, Math.min(0.56, syllable * cadence * pause));
}

/** Collect every character id referenced anywhere in the script. */
export function collectCharacterIds(story: StoryScript): number[] {
  const ids = new Set<number>();
  for (const character of story.appearCharacters) ids.add(character.characterId);
  for (const beat of story.beats) {
    if (beat.kind === 'say') {
      if (beat.speakerId > 0 && beat.speakerId !== DUO_SPEAKER_ID) ids.add(beat.speakerId);
      for (const motion of beat.motions) ids.add(motion.characterId);
    } else if (beat.kind === 'layout') {
      ids.add(beat.characterId);
    } else if (beat.kind === 'emotionIcon') {
      ids.add(beat.characterId);
    } else if (beat.kind === 'camera' && beat.targetCharacterId !== undefined) {
      ids.add(beat.targetCharacterId);
    }
  }
  return [...ids];
}

// ---------------------------------------------------------------------------
// CPU RGBA → BT.709 limited-range YUV fallback (used when WebGL2 PBO is absent)
// ---------------------------------------------------------------------------

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value: number): number {
  return Math.max(-0.5, Math.min(0.5, value));
}

function lumaOf(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** CPU fallback: packed planar I420 (same byte layout as the GPU shader). */
export function rgbaToI420(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const ch = height >> 1;
  const out = new Uint8Array(ySize + cw * ch * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const luma = lumaOf(rgba[i] ?? 0, rgba[i + 1] ?? 0, rgba[i + 2] ?? 0);
      out[y * width + x] = clampByte(16 + (219 * luma) / 255);
    }
  }
  const uOffset = ySize;
  const vOffset = ySize + cw * ch;
  for (let cy = 0; cy < ch; cy += 1) {
    for (let cx = 0; cx < cw; cx += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          const i = ((cy * 2 + dy) * width + (cx * 2 + dx)) * 4;
          r += rgba[i] ?? 0;
          g += rgba[i + 1] ?? 0;
          b += rgba[i + 2] ?? 0;
        }
      }
      r /= 4;
      g /= 4;
      b /= 4;
      const luma = lumaOf(r, g, b);
      const u = clampUnit((b - luma) / (2 * (1 - 0.0722)));
      const v = clampUnit((r - luma) / (2 * (1 - 0.2126)));
      out[uOffset + cy * cw + cx] = clampByte(128 + 224 * u);
      out[vOffset + cy * cw + cx] = clampByte(128 + 224 * v);
    }
  }
  return out;
}

/** CPU fallback: semi-planar NV12 (Y plane + interleaved UV plane). */
export function rgbaToNv12(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const ch = height >> 1;
  const out = new Uint8Array(ySize + cw * ch * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const luma = lumaOf(rgba[i] ?? 0, rgba[i + 1] ?? 0, rgba[i + 2] ?? 0);
      out[y * width + x] = clampByte(16 + (219 * luma) / 255);
    }
  }
  let uv = ySize;
  for (let cy = 0; cy < ch; cy += 1) {
    for (let cx = 0; cx < cw; cx += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          const i = ((cy * 2 + dy) * width + (cx * 2 + dx)) * 4;
          r += rgba[i] ?? 0;
          g += rgba[i + 1] ?? 0;
          b += rgba[i + 2] ?? 0;
        }
      }
      r /= 4;
      g /= 4;
      b /= 4;
      const luma = lumaOf(r, g, b);
      out[uv] = clampByte(128 + 224 * clampUnit((b - luma) / (2 * (1 - 0.0722))));
      out[uv + 1] = clampByte(128 + 224 * clampUnit((r - luma) / (2 * (1 - 0.2126))));
      uv += 2;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// StoryPlayer
// ---------------------------------------------------------------------------

export interface StoryPlayerOptions {
  readonly app: Application;
  readonly overlayRoot: HTMLElement;
  readonly clock?: VirtualClock;
}

interface CastMember {
  readonly characterId: number;
  slot: StageSlot;
  offsetX: number;
  depthType: 0 | 1;
  moveFromSlot?: StageSlot;
  moveFromOffsetX?: number;
  moveStartMs?: number;
  moveDurationMs?: number;
}

interface BackgroundCrossfade {
  readonly bgId: string;
  readonly startMs: number;
  readonly durationMs: number;
}

interface ActiveEmotion {
  readonly beat: EmotionIconBeat;
  readonly x: number;
  readonly y: number;
}

export class StoryPlayer implements RenderDriver {
  private readonly app: Application;
  private readonly overlayRoot: HTMLElement;
  private readonly clock: VirtualClock;
  private readonly overlay: StoryOverlay;
  private readonly camera = new CameraController();
  private readonly effects = new EffectController();
  private readonly live2d = new Live2dStageRuntime();

  private readonly cameraRoot = new Container();
  private readonly backgroundLayer = new Container();
  private readonly characterLayer = new Container();
  private readonly screenFxLayer = new Container();
  private readonly bgCurrent = new Sprite();
  private readonly bgNext = new Sprite();
  private readonly blackRect = new Graphics();
  private readonly whiteRect = new Graphics();
  private readonly flashbackRect = new Graphics();

  private story: StoryScript | null = null;
  private resolvedAssets: ResolvedAssetMap | null = null;
  private readonly cast = new Map<number, CastMember>();
  private readonly fadeComposites = new Map<number, { rt: RenderTexture; sprite: Sprite }>();
  private readonly voiceEnvelopes = new Map<string, { fps: number; rms: number[] }>();
  private readonly backgroundTextures = new Map<string, Texture>();
  private backgroundAssetById = new Map<string, ResolvedBackgroundAsset>();
  private currentBackgroundId = '';
  private backgroundCrossfade: BackgroundCrossfade | null = null;

  private currentLayout: StageLayoutEntry[] = [];
  private currentSpeakerIds: number[] = [];
  private currentSpeakerId = 0;
  private dialogueVisible = false;
  private activeEmotion: ActiveEmotion | null = null;
  private bgmState: BgmPlaybackState = { silent: true, bgmId: null, volume: 0 };

  private beatIndex = 0;
  private beatFrame = 0;
  private beatDuration = 0;
  private finished = false;
  private phase: RendererState['phase'] = 'idle';
  private totalStoryFrames = 0;

  private initOptions: BridgeInitOptions | null = null;
  private webglRenderer = 'unavailable';
  private pixelFormat: PreferredPixelFormat = 'yuv420p';
  private pboRingSize = 4;
  private converter: GpuYuv420Converter | null = null;
  private captureRT: RenderTexture | null = null;
  private rsStream: RsStreamClient | null = null;
  private sender: BinaryFrameSender | null = null;

  private videoFrame = 0;
  private totalVideoFrames = 0;
  private renderedFrames = 0;
  private repeatedFrames = 0;
  private bytesSent = 0;
  private lastError: string | undefined;
  private lastSignature = '';
  private lastFrameBytes: Uint8Array | null = null;
  private lastCameraFrame: CameraFrame | null = null;
  private lastEffectSample: EffectSample | null = null;

  constructor(options: StoryPlayerOptions) {
    this.app = options.app;
    this.overlayRoot = options.overlayRoot;
    this.clock = options.clock ?? new VirtualClock();
    this.overlay = new StoryOverlay({
      root: options.overlayRoot,
      stageWidth: 1920,
      stageHeight: 1080,
    });

    this.bgCurrent.anchor.set(0.5);
    this.bgNext.anchor.set(0.5);
    this.bgCurrent.texture = Texture.WHITE;
    this.bgNext.texture = Texture.WHITE;
    this.bgNext.alpha = 0;
    this.bgCurrent.width = LOGICAL_STAGE_WIDTH;
    this.bgCurrent.height = LOGICAL_STAGE_HEIGHT;
    this.bgCurrent.x = LOGICAL_STAGE_WIDTH / 2;
    this.bgCurrent.y = LOGICAL_STAGE_HEIGHT / 2;
    this.bgNext.width = LOGICAL_STAGE_WIDTH;
    this.bgNext.height = LOGICAL_STAGE_HEIGHT;
    this.bgNext.x = LOGICAL_STAGE_WIDTH / 2;
    this.bgNext.y = LOGICAL_STAGE_HEIGHT / 2;
    this.characterLayer.sortableChildren = true;
    this.backgroundLayer.addChild(this.bgCurrent, this.bgNext);
    this.cameraRoot.addChild(this.backgroundLayer, this.characterLayer);

    const drawFull = (graphic: Graphics, color: number) => {
      graphic.beginFill(color, 1);
      graphic.drawRect(0, 0, LOGICAL_STAGE_WIDTH, LOGICAL_STAGE_HEIGHT);
      graphic.endFill();
      graphic.alpha = 0;
    };
    drawFull(this.blackRect, 0x000000);
    drawFull(this.whiteRect, 0xffffff);
    drawFull(this.flashbackRect, 0x8a6a3a);
    this.screenFxLayer.addChild(this.flashbackRect, this.blackRect, this.whiteRect);
    this.app.stage.addChild(this.cameraRoot, this.screenFxLayer);
  }

  // -------------------------------------------------------------------------
  // RenderDriver: init
  // -------------------------------------------------------------------------

  async init(options: BridgeInitOptions): Promise<BridgeInitResult> {
    this.initOptions = options;
    this.pixelFormat = options.preferredPixelFormat;
    this.pboRingSize = Math.max(2, Math.min(4, Math.round(options.pboRingSize || 4)));
    this.totalVideoFrames = 0;

    this.app.renderer.resize(options.width, options.height);
    this.app.stage.scale.set(
      options.width / LOGICAL_STAGE_WIDTH,
      options.height / LOGICAL_STAGE_HEIGHT,
    );
    this.overlay.setStageSize(options.width, options.height);
    if ((options as { cleanVideo?: boolean }).cleanVideo !== undefined) {
      this.overlay.setCleanVideo(Boolean((options as { cleanVideo?: boolean }).cleanVideo));
    }

    const gl = this.getWebGL2Context();
    this.webglRenderer = describeWebglRenderer(gl);

    const gpuFormat: GpuYuvFormat = options.preferredPixelFormat === 'nv12' ? 'nv12' : 'i420';
    if (
      gl !== null &&
      isSupportedYuvDimensions(options.width, options.height, gpuFormat) &&
      this.converter === null
    ) {
      try {
        this.converter = new GpuYuv420Converter({
          gl,
          width: options.width,
          height: options.height,
          format: gpuFormat,
          pboRingSize: this.pboRingSize,
          flipY: true,
        });
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.converter = null;
      }
    }

    await loadCubism2Sdk(options.cubism2SdkUrl);
    await loadCubism4Sdk(options.cubism4SdkUrl);
    await loadUiFont(options.fontUrl);

    if (options.rsStreamUrl) {
      try {
        const client = new RsStreamClient({
          url: options.rsStreamUrl,
          token: options.bridgeToken,
        });
        await client.connect();
        this.rsStream = client;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.rsStream = null;
      }
    }

    this.phase = 'ready';
    return {
      webglRenderer: this.webglRenderer,
      cubism2Loaded: isCubism2SdkLoaded(),
      cubism4Loaded: isCubism4SdkLoaded(),
    };
  }

  private getWebGL2Context(): WebGL2RenderingContext | null {
    if (typeof WebGL2RenderingContext === 'undefined') return null;
    const gl = (this.app.renderer as unknown as { gl?: unknown }).gl;
    return gl instanceof WebGL2RenderingContext ? gl : null;
  }

  /** Attach a binary frame sender (e.g. after host `open-pipe` allocates a stream). */
  attachFrameSender(streamId: number, sender?: BinaryFrameSender): BinaryFrameSender {
    const target =
      sender ??
      this.rsStream?.createSender(streamId, { dedup: true }) ??
      new BinaryFrameSender(() => undefined, { streamId });
    this.sender = target;
    return target;
  }

  // -------------------------------------------------------------------------
  // RenderDriver: loadStory
  // -------------------------------------------------------------------------

  async loadStory(
    story: StoryScript,
    resolvedAssets: ResolvedAssetMap,
  ): Promise<{ estimatedFrames: number }> {
    this.story = story;
    this.resolvedAssets = resolvedAssets;
    this.clock.reset(0);
    this.effects.reset();
    this.camera.reset(0);
    this.live2d.clear();
    this.cast.clear();
    this.clearFadeComposites();
    this.characterLayer.removeChildren();
    this.backgroundTextures.clear();
    this.backgroundAssetById = new Map(Object.entries(resolvedAssets.backgrounds));
    this.currentBackgroundId = '';
    this.backgroundCrossfade = null;
    this.currentLayout = [];
    this.currentSpeakerIds = [];
    this.currentSpeakerId = 0;
    this.dialogueVisible = false;
    this.activeEmotion = null;
    this.beatIndex = 0;
    this.beatFrame = 0;
    this.beatDuration = 0;
    this.finished = false;
    this.lastSignature = '';
    this.lastFrameBytes = null;
    this.renderedFrames = 0;
    this.repeatedFrames = 0;
    this.bytesSent = 0;
    this.lastError = undefined;
    this.videoFrame = 0;

    // Preload backgrounds (failures fall back to a white texture).
    const backgroundIds = new Set<string>([story.initial.bgId]);
    for (const beat of story.beats) {
      if (beat.kind === 'effect' && beat.effectType === 7 && beat.stringValSub) {
        backgroundIds.add(beat.stringValSub);
      }
    }
    await Promise.all(
      [...backgroundIds].map(async (bgId) => {
        const asset = resolvedAssets.backgrounds[bgId];
        if (!asset) return;
        try {
          const texture = await Assets.load<Texture>(asset.imageUrl);
          this.backgroundTextures.set(bgId, texture);
        } catch {
          this.backgroundTextures.set(bgId, Texture.WHITE);
        }
      }),
    );

    // Preload / place all referenced characters and all referenced motions/expressions.
    const motionMap = new Map<number, string[]>();
    const exprMap = new Map<number, string[]>();
    const pushClip = (map: Map<number, string[]>, id: number, name: string | undefined) => {
      if (!name) return;
      const list = map.get(id) ?? [];
      list.push(name);
      map.set(id, list);
    };
    for (const beat of story.beats) {
      if (beat.kind === 'layout') {
        pushClip(motionMap, beat.characterId, beat.motionName);
        pushClip(exprMap, beat.characterId, beat.expressionName);
      } else if (beat.kind === 'say') {
        for (const m of beat.motions) {
          pushClip(motionMap, m.characterId, m.motionName);
          pushClip(exprMap, m.characterId, m.expressionName);
        }
      }
    }
    await Promise.all(
      collectCharacterIds(story).map(async (characterId) => {
        await this.ensureActor(characterId);
        const motions = [...(motionMap.get(characterId) ?? []), 'idle01'];
        const exprs = [...(exprMap.get(characterId) ?? []), 'default'];
        await this.live2d.preloadClips(characterId, motions, exprs);
      }),
    );

    await this.setBackground(story.initial.bgId, 0);
    this.bgmState = resolveBgmPlayback(story.initial.bgm, story.initial.bgmVolume);

    this.totalStoryFrames = estimateStoryFrames(story);
    this.totalVideoFrames = 0;
    this.overlay.hideDialogue();
    this.overlay.hideTelop();
    this.overlay.setFlashbackLetterbox(false);
    this.overlay.clearEmotionIcon();

    this.enterBeat(0);
    this.updateVisuals(this.clock.nowMs);
    this.renderStage();
    this.phase = 'loaded';
    return { estimatedFrames: this.totalStoryFrames };
  }

  private async ensureActor(characterId: number): Promise<Live2dActorState | null> {
    let actor = this.live2d.get(characterId);
    if (actor === undefined) {
      const asset = this.resolvedAssets?.characters[String(characterId)];
      if (asset !== undefined) {
        actor = await this.live2d.ensureModel(asset);
      } else {
        const accent = getCharacterProfile(characterId)?.colorCode;
        actor = await this.live2d.ensurePlaceholder(characterId, accent);
      }
      const model = actor.model;
      if (model instanceof Container && model.parent === null) {
        this.characterLayer.addChild(model);
      }
    }
    return actor;
  }

  // -------------------------------------------------------------------------
  // Backgrounds (1024×1024 anamorphic un-squeeze)
  // -------------------------------------------------------------------------

  private applyBackgroundSprite(
    sprite: Sprite,
    texture: Texture,
    asset: ResolvedBackgroundAsset | undefined,
  ): void {
    const textureWidth = asset?.width ?? texture.width ?? 1024;
    const textureHeight = asset?.height ?? texture.height ?? 1024;
    const transform = anamorphicUnSqueeze({
      textureWidth,
      textureHeight,
      anamorphic: asset?.anamorphic ?? true,
      displayAspectRatio: asset?.displayAspectRatio ?? 16 / 9,
      viewportWidth: LOGICAL_STAGE_WIDTH,
      viewportHeight: LOGICAL_STAGE_HEIGHT,
    });
    sprite.texture = texture;
    sprite.anchor.set(0.5);
    sprite.width = transform.displayWidth;
    sprite.height = transform.displayHeight;
    sprite.x = LOGICAL_STAGE_WIDTH / 2 + transform.offsetX;
    sprite.y = LOGICAL_STAGE_HEIGHT / 2 + transform.offsetY;
    sprite.visible = true;
  }

  private async setBackground(bgId: string, crossfadeMs: number): Promise<void> {
    if (bgId === this.currentBackgroundId && this.backgroundCrossfade === null) return;
    let texture = this.backgroundTextures.get(bgId);
    if (texture === undefined) {
      const asset = this.backgroundAssetById.get(bgId);
      if (asset !== undefined) {
        try {
          texture = await Assets.load<Texture>(asset.imageUrl);
        } catch {
          texture = Texture.WHITE;
        }
      } else {
        texture = Texture.WHITE;
      }
      this.backgroundTextures.set(bgId, texture);
    }
    const asset = this.backgroundAssetById.get(bgId);
    this.applyBackgroundSprite(this.bgCurrent, texture, asset);
    this.bgCurrent.alpha = 1;
    this.bgNext.alpha = 0;
    this.currentBackgroundId = bgId;
    this.backgroundCrossfade = null;
    void crossfadeMs;
  }

  private beginBackgroundCrossfade(bgId: string, startMs: number, durationMs: number): void {
    const texture = this.backgroundTextures.get(bgId) ?? Texture.WHITE;
    const asset = this.backgroundAssetById.get(bgId);
    this.applyBackgroundSprite(this.bgNext, texture, asset);
    this.bgNext.alpha = 0;
    this.backgroundCrossfade = { bgId, startMs, durationMs };
  }

  private updateBackgroundCrossfade(sample: EffectSample): void {
    const crossfade = this.backgroundCrossfade;
    if (crossfade === null) return;
    const progress =
      crossfade.durationMs <= 0
        ? 1
        : Math.max(0, Math.min(1, (sample.nowMs - crossfade.startMs) / crossfade.durationMs));
    this.bgNext.alpha = progress;
    if (progress >= 1) {
      this.bgCurrent.texture = this.bgNext.texture;
      this.bgCurrent.width = this.bgNext.width;
      this.bgCurrent.height = this.bgNext.height;
      this.bgCurrent.position.copyFrom(this.bgNext.position);
      this.bgCurrent.alpha = 1;
      this.bgNext.alpha = 0;
      this.currentBackgroundId = crossfade.bgId;
      this.backgroundCrossfade = null;
    }
  }

  // -------------------------------------------------------------------------
  // Timeline
  // -------------------------------------------------------------------------

  private beatElapsedMs(): number {
    return storyMillis(this.beatFrame);
  }

  private enterBeat(index: number): void {
    const story = this.story;
    if (story === null) return;
    this.beatIndex = index;
    this.beatFrame = 0;
    if (index >= story.beats.length) {
      this.beatDuration = 0;
      this.finished = true;
      this.phase = 'finished';
      return;
    }
    const beat = story.beats[index] as StoryBeat;
    this.beatDuration = estimateBeatFrames(beat);
    this.startBeat(beat);
  }

  private finishBeat(beat: StoryBeat): void {
    switch (beat.kind) {
      case 'say':
        if (beat.closeWindow) this.overlay.hideDialogue();
        this.dialogueVisible = false;
        for (const id of this.currentSpeakerIds.length > 0
          ? this.currentSpeakerIds
          : [this.currentSpeakerId]) {
          if (id > 0) this.live2d.setLipSync(id, beat.lipSyncMode, 0);
        }
        break;
      case 'titleCard':
      case 'choice':
        break;
      case 'telop':
        this.overlay.hideTelop();
        break;
      case 'emotionIcon':
        this.activeEmotion = null;
        this.overlay.clearEmotionIcon();
        break;
      default:
        break;
    }
  }

  private startBeat(beat: StoryBeat): void {
    const nowMs = this.clock.nowMs;
    switch (beat.kind) {
      case 'say':
        this.startSayBeat(beat);
        break;
      case 'layout':
        this.startLayoutBeat(beat);
        break;
      case 'wait':
        break;
      case 'effect':
        this.startEffectBeat(beat, nowMs);
        break;
      case 'sound':
        this.startSoundBeat(beat);
        break;
      case 'titleCard':
      case 'choice':
        // Excluded in authentic BanG Dream! CN playback.
        break;
      case 'telop':
        this.startTelopBeat(beat);
        break;
      case 'emotionIcon':
        this.startEmotionIconBeat(beat);
        break;
      case 'camera':
        this.startCameraBeat(beat, nowMs);
        break;
      default:
        break;
    }
  }

  private startSayBeat(beat: SayBeat): void {
    this.currentSpeakerId = beat.speakerId;
    this.currentSpeakerIds =
      beat.speakerId === DUO_SPEAKER_ID
        ? beat.motions.map((motion) => motion.characterId)
        : beat.speakerId > 0
          ? [beat.speakerId]
          : [];

    for (const motion of beat.motions) {
      if (motion.motionName.length > 0) {
        this.live2d.playMotion(motion.characterId, motion.motionName, 0);
      }
      if (motion.expressionName.length > 0) {
        this.live2d.setExpression(motion.characterId, motion.expressionName);
      }
    }
    for (const id of this.currentSpeakerIds) {
      this.live2d.setLipSync(id, beat.lipSyncMode, 0);
    }

    this.refreshStageLayout();

    this.dialogueVisible = !beat.hideWindowOnStart;
    if (this.dialogueVisible) {
      this.overlay.renderDialogue({
        visible: true,
        speakerName: beat.displayName,
        body: beat.body,
        visibleChars: 0,
        lipSyncMode: beat.lipSyncMode,
      });
    } else {
      this.overlay.hideDialogue();
    }
  }

  private startLayoutBeat(beat: LayoutBeat): void {
    switch (beat.layoutType) {
      case 0: // motion
        this.ensureCastMember(beat);
        if (beat.motionName) this.live2d.playMotion(beat.characterId, beat.motionName, 0);
        if (beat.expressionName) this.live2d.setExpression(beat.characterId, beat.expressionName);
        break;
      case 1: {
        // move (smooth slide interpolated in updateVisuals)
        this.ensureCastMember(beat);
        const existing = this.cast.get(beat.characterId)!;
        const speedMs = beat.moveSpeedType === 2 ? 220 : beat.moveSpeedType === 1 ? 360 : 480;
        this.cast.set(beat.characterId, {
          characterId: beat.characterId,
          slot: beat.sideTo,
          offsetX: beat.sideToOffsetX,
          depthType: beat.depthType,
          moveFromSlot: existing.slot,
          moveFromOffsetX: existing.offsetX,
          moveStartMs: this.clock.nowMs,
          moveDurationMs: speedMs,
        });
        break;
      }
      case 2: // appear (smooth fade-in holding initial pose immediately)
        this.cast.set(beat.characterId, {
          characterId: beat.characterId,
          slot: beat.sideTo,
          offsetX: beat.sideToOffsetX,
          depthType: beat.depthType,
        });
        this.live2d.beginFadeIn(beat.characterId, this.clock.nowMs, TIMINGS_MS.figEnter);
        if (beat.motionName) {
          this.live2d.playMotion(beat.characterId, beat.motionName, 0, true, true);
        }
        if (beat.expressionName) {
          this.live2d.setExpression(beat.characterId, beat.expressionName, true);
        }
        break;
      case 3: // hide (smooth fade-out before hiding)
        this.cast.delete(beat.characterId);
        this.live2d.beginFadeOut(beat.characterId, this.clock.nowMs, TIMINGS_MS.figExit);
        if (beat.characterId === this.currentSpeakerId || this.cast.size === 0) {
          this.dialogueVisible = false;
          this.overlay.hideDialogue();
        }
        break;
      default:
        break;
    }
    this.refreshStageLayout();
  }

  private ensureCastMember(beat: LayoutBeat): void {
    if (this.cast.has(beat.characterId)) return;
    this.cast.set(beat.characterId, {
      characterId: beat.characterId,
      slot: beat.sideTo,
      offsetX: beat.sideToOffsetX,
      depthType: beat.depthType,
    });
  }

  private startEffectBeat(beat: EffectBeat, nowMs: number): void {
    const runtime = this.effects.trigger(
      {
        effectType: beat.effectType,
        stringVal: beat.stringVal,
        stringValSub: beat.stringValSub,
        animationTriggerName: beat.animationTriggerName,
        durationSec: beat.durationSec > 0 ? beat.durationSec : undefined,
      },
      nowMs,
    );
    if (runtime.kind === 'changeBackground') {
      const bgId = runtime.stringValSub || runtime.stringVal;
      if (runtime.durationMs > 0) {
        this.beginBackgroundCrossfade(bgId, nowMs, runtime.durationMs);
      } else {
        void this.setBackground(bgId, 0);
      }
    }
  }

  private startSoundBeat(beat: Extract<StoryBeat, { kind: 'sound' }>): void {
    if (beat.channel === 'bgm') {
      this.bgmState = resolveBgmPlayback(beat.bgm, beat.volume);
    }
  }

  private startTelopBeat(beat: TelopBeat): void {
    this.overlay.renderTelop({
      visible: true,
      text: beat.text,
      subtext: beat.subtext,
      position: beat.position,
      elapsedMs: 0,
      durationSec: beat.durationSec,
    });
  }

  private startEmotionIconBeat(beat: EmotionIconBeat): void {
    const entry = this.currentLayout.find((item) => item.characterId === beat.characterId);
    const x = (entry?.x ?? LOGICAL_STAGE_WIDTH / 2) + (beat.offsetX ?? 0);
    const y = (entry?.y ?? LOGICAL_STAGE_HEIGHT) - 400 + (beat.offsetY ?? 0);
    this.activeEmotion = { beat, x, y };
  }

  private peekNextSpeakerWorldX(): number | undefined {
    const story = this.story;
    if (story === null) return undefined;
    const next = story.beats[this.beatIndex + 1];
    if (next?.kind !== 'say' || next.speakerId <= 0 || next.speakerId === DUO_SPEAKER_ID) {
      return undefined;
    }
    const member = this.cast.get(next.speakerId);
    if (member === undefined) return undefined;
    const entry = this.currentLayout.find((item) => item.characterId === next.speakerId);
    return entry?.worldX ?? member.slot;
  }

  private startCameraBeat(beat: CameraBeat, nowMs: number): void {
    const targetEntry =
      beat.targetCharacterId !== undefined
        ? this.currentLayout.find((entry) => entry.characterId === beat.targetCharacterId)
        : undefined;
    this.camera.execute(
      {
        command: beat.command,
        targetCharacterId: beat.targetCharacterId,
        targetSlot: beat.targetSlot,
        distance: beat.distance,
        zoomMul: beat.zoomMul,
        panX: beat.panX ?? targetEntry?.worldX,
        panAngleDeg: beat.panAngleDeg,
        trackX: beat.trackX,
        dollyStrength: beat.dollyStrength,
        shakeStrength: beat.shakeStrength,
        durationSec: beat.durationSec,
        ease: beat.ease,
        noWait: beat.noWait,
        sharpBg: beat.sharpBg,
      },
      nowMs,
      {
        nextSpeakerX: this.peekNextSpeakerWorldX(),
        layoutChanged: this.currentLayout.length !== this.cast.size,
      },
    );
  }

  private refreshStageLayout(): void {
    const characters: StageCharacter[] = [...this.cast.values()].map((member) => ({
      characterId: member.characterId,
      slot: member.slot,
      offsetX: member.offsetX,
      depthType: member.depthType,
    }));
    this.currentLayout = computeStageLayout(characters, {
      speakerId: this.currentSpeakerId,
      speakerCharacterIds: this.currentSpeakerIds,
    });
    this.live2d.applyLayout(this.currentLayout);
  }

  private advanceTimelineFrame(): void {
    const story = this.story;
    if (story === null || this.finished) return;
    if (this.beatIndex >= story.beats.length) {
      this.finished = true;
      this.phase = 'finished';
      return;
    }
    this.beatFrame += 1;
    if (this.beatFrame < this.beatDuration) return;

    const finishedBeat = story.beats[this.beatIndex] as StoryBeat;
    this.finishBeat(finishedBeat);

    let guard = 0;
    let nextIndex = this.beatIndex + 1;
    while (guard < 4096) {
      guard += 1;
      if (nextIndex >= story.beats.length) {
        this.beatIndex = nextIndex;
        this.finished = true;
        this.phase = 'finished';
        return;
      }
      this.enterBeat(nextIndex);
      if (!this.finished && this.beatDuration > 0) return;
      nextIndex += 1;
    }
  }

  // -------------------------------------------------------------------------
  // Per-frame visuals
  // -------------------------------------------------------------------------

  private applyCameraFrame(frame: CameraFrame, fx: EffectSample): void {
    const zoom = frame.zoom;
    const camPxX = frame.x * LOGICAL_STAGE_WIDTH;
    const camPxY = frame.y * LOGICAL_STAGE_HEIGHT;
    const shakeX = frame.shakeX + fx.screenShake.x;
    const shakeY = frame.shakeY + fx.screenShake.y;
    // Blend zoom pivot from stage center (zoom=1) toward upper-torso/face height
    // (~31% of 1080p) so push-ins frame eyes & shoulders instead of cropping heads.
    const zoomT = Math.max(0, Math.min(1, (zoom - 1) / 0.6));
    const pivotY = LOGICAL_STAGE_HEIGHT * (0.5 - 0.19 * zoomT);
    const minX = LOGICAL_STAGE_WIDTH * (1 - zoom);
    const minY = LOGICAL_STAGE_HEIGHT * (1 - zoom);
    const rawX = LOGICAL_STAGE_WIDTH / 2 - (LOGICAL_STAGE_WIDTH / 2 + camPxX) * zoom;
    const rawY = pivotY - (pivotY + camPxY) * zoom;
    // Clamp base camera frame inside scaled stage bounds so pan/focus can never reveal black bars.
    const clampedX = Math.max(minX, Math.min(0, rawX));
    const clampedY = Math.max(minY, Math.min(0, rawY));
    this.cameraRoot.scale.set(zoom, zoom);
    this.cameraRoot.position.set(clampedX + shakeX, clampedY + shakeY);
  }

  private updateVisuals(nowMs: number): void {
    const fx = this.effects.sample(nowMs);
    this.lastEffectSample = fx;
    this.blackRect.alpha = fx.blackAlpha;
    this.whiteRect.alpha = fx.whiteAlpha;
    this.flashbackRect.alpha = 0.34 * fx.flashbackAmount;
    this.overlay.setFlashbackLetterbox(fx.flashbackAmount > 0.05);

    const camFrame = this.camera.sample(nowMs);
    this.lastCameraFrame = camFrame;
    this.applyCameraFrame(camFrame, fx);

    const windowShake = fx.windowShake;
    this.overlayRoot.style.transform = windowShake.active
      ? `translate(${windowShake.x.toFixed(2)}px, ${windowShake.y.toFixed(2)}px)`
      : '';

    this.updateBackgroundCrossfade(fx);

    // Smooth horizontal sliding for active `layoutType === 1` moves.
    for (const member of this.cast.values()) {
      if (
        member.moveFromSlot !== undefined &&
        member.moveStartMs !== undefined &&
        member.moveDurationMs !== undefined
      ) {
        const t = Math.max(0, Math.min(1, (nowMs - member.moveStartMs) / member.moveDurationMs));
        const eased = 1 - (1 - t) ** 3;
        const fromX = slotX(member.moveFromSlot, member.moveFromOffsetX ?? 0);
        const toX = slotX(member.slot, member.offsetX);
        const actor = this.live2d.get(member.characterId);
        if (actor !== undefined) {
          actor.baseX = fromX + (toX - fromX) * eased;
          actor.model.x = actor.baseX;
        }
        if (t >= 1) {
          delete member.moveFromSlot;
          delete member.moveFromOffsetX;
          delete member.moveStartMs;
          delete member.moveDurationMs;
        }
      }
    }

    const story = this.story;
    const beat = story?.beats[this.beatIndex];
    const elapsedMs = this.beatElapsedMs();

    if (beat?.kind === 'say' && this.dialogueVisible) {
      const visibleChars = typewriterVisibleChars(
        beat.body.length,
        elapsedMs,
        TIMINGS_MS.typewriterDefaultMsPerChar,
      );
      this.overlay.setTypewriterChars(visibleChars);
      const waiting = visibleChars >= beat.body.length;
      const speakerIds =
        this.currentSpeakerIds.length > 0 ? this.currentSpeakerIds : [this.currentSpeakerId];
      const env = this.voiceEnvelopes.get(beat.id);
      for (const id of speakerIds) {
        if (id <= 0) continue;
        let rms = 0;
        if (beat.lipSyncMode === 1) {
          if (env !== undefined && env.fps > 0 && env.rms.length > 0) {
            const idx = Math.floor((elapsedMs / 1000) * env.fps);
            rms = idx >= 0 && idx < env.rms.length ? (env.rms[idx] ?? 0) : 0;
          } else if (!waiting) {
            rms = pseudoLipSyncRms(nowMs, beat.speakerId || id);
          }
        }
        this.live2d.setLipSync(id, beat.lipSyncMode, mouthOpenValue(beat.lipSyncMode, rms));
      }
    }

    if (beat?.kind === 'telop') {
      this.overlay.renderTelop({
        visible: true,
        text: beat.text,
        subtext: beat.subtext,
        position: beat.position,
        elapsedMs,
        durationSec: beat.durationSec,
      });
    } else if (fx.telop !== null && fx.telop.visible) {
      this.overlay.renderTelop({
        visible: true,
        text: fx.telop.text,
        position: 'center',
        elapsedMs: fx.telop.progress * TIMINGS_MS.telopDefault,
        durationSec: TIMINGS_MS.telopDefault / 1000,
      });
    } else {
      this.overlay.hideTelop();
    }

    if (this.activeEmotion !== null) {
      const emotion = this.activeEmotion;
      this.overlay.renderEmotionIcon(
        emotion.beat.icon,
        emotion.x,
        emotion.y,
        elapsedMs,
        emotion.beat.durationSec * 1000,
      );
    }

    this.live2d.updateFrame(nowMs);
  }

  private clearFadeComposites(): void {
    for (const comp of this.fadeComposites.values()) {
      comp.sprite.parent?.removeChild(comp.sprite);
      comp.sprite.destroy();
      comp.rt.destroy(true);
    }
    this.fadeComposites.clear();
  }

  /**
   * Composite fading Live2D actors via standalone RenderTexture sprites
   * (zero PixiJS FilterSystem interaction, zero overlapping-mesh ghosting,
   * zero steady-state overhead when `fadeAlpha === 1`).
   */
  private renderStageWithFades(targetRT?: RenderTexture): void {
    const renderer = this.app.renderer;
    const swapped: Live2dActorState[] = [];
    const activeCompositeIds = new Set<number>();

    for (const actor of this.live2d.list()) {
      if (actor.placeholder || !actor.model.visible) continue;
      if (actor.fadeAlpha <= 0.005) {
        actor.model.visible = false;
        swapped.push(actor);
        continue;
      }
      if (actor.fadeAlpha < 0.999) {
        let comp = this.fadeComposites.get(actor.characterId);
        if (comp === undefined) {
          const rt = RenderTexture.create({
            width: LOGICAL_STAGE_WIDTH,
            height: LOGICAL_STAGE_HEIGHT,
          });
          const sprite = new Sprite(rt);
          sprite.x = 0;
          sprite.y = 0;
          sprite.width = LOGICAL_STAGE_WIDTH;
          sprite.height = LOGICAL_STAGE_HEIGHT;
          sprite.zIndex = 15;
          this.characterLayer.addChild(sprite);
          comp = { rt, sprite };
          this.fadeComposites.set(actor.characterId, comp);
        }
        // Render only this actor in logical 1280×720 space into its own RT.
        const modelNode = actor.model as unknown as Container;
        const savedParent = modelNode.parent;
        const savedIndex = savedParent ? savedParent.getChildIndex(modelNode) : 0;
        const scratch = new Container();
        scratch.addChild(modelNode);
        renderer.render(scratch, { renderTexture: comp.rt, clear: true });
        scratch.removeChild(modelNode);
        if (savedParent !== null) {
          savedParent.addChildAt(modelNode, Math.min(savedIndex, savedParent.children.length));
        }
        scratch.destroy();
        comp.sprite.alpha = actor.fadeAlpha;
        comp.sprite.visible = true;
        activeCompositeIds.add(actor.characterId);
        actor.model.visible = false;
        swapped.push(actor);
      }
    }

    for (const [id, comp] of this.fadeComposites.entries()) {
      if (!activeCompositeIds.has(id)) comp.sprite.visible = false;
    }

    if (targetRT !== undefined) {
      renderer.render(this.app.stage, { renderTexture: targetRT });
    } else {
      renderer.render(this.app.stage);
    }

    for (const actor of swapped) {
      actor.model.visible = true;
    }
  }

  private renderStage(): void {
    this.renderStageWithFades();
  }

  // -------------------------------------------------------------------------
  // RenderDriver: stepping / capture
  // -------------------------------------------------------------------------

  async prepareFrame(videoFrameIndex: number): Promise<void> {
    this.videoFrame = videoFrameIndex;
  }

  async stepFrames(storySteps: number): Promise<{ storyFrame: number; storyMs: number }> {
    const steps = Math.max(0, Math.floor(storySteps));
    for (let i = 0; i < steps; i += 1) {
      this.clock.step();
      this.advanceTimelineFrame();
    }
    this.updateVisuals(this.clock.nowMs);
    this.renderStage();
    return { storyFrame: this.clock.frameIndex, storyMs: this.clock.nowMs };
  }

  private getCaptureGlTexture(): WebGLTexture | null {
    if (this.captureRT === null) {
      this.captureRT = RenderTexture.create({
        width: this.initOptions?.width ?? 1920,
        height: this.initOptions?.height ?? 1080,
      });
    }
    this.renderStageWithFades(this.captureRT);
    const baseTexture = this.captureRT.baseTexture as unknown as {
      _glTextures?: Record<number, { texture?: WebGLTexture }>;
    };
    const glTextures = baseTexture._glTextures;
    if (glTextures === undefined) return null;
    for (const glTexture of Object.values(glTextures)) {
      if (glTexture?.texture !== undefined) return glTexture.texture;
    }
    return null;
  }

  private extractRgba(): Uint8Array {
    const renderer = this.app.renderer as unknown as {
      extract?: { pixels(target?: unknown): Uint8Array | Uint8ClampedArray };
    };
    if (renderer.extract !== undefined) {
      const pixels = renderer.extract.pixels(this.captureRT ?? this.app.stage);
      return pixels instanceof Uint8Array ? pixels : new Uint8Array(pixels.buffer);
    }
    return new Uint8Array(0);
  }

  private async convertFrame(): Promise<Uint8Array> {
    const width = this.initOptions?.width ?? 1920;
    const height = this.initOptions?.height ?? 1080;
    if (this.converter !== null) {
      try {
        const glTexture = this.getCaptureGlTexture();
        if (glTexture !== null) {
          const frame = await this.converter.convert(glTexture);
          return frame.bytes;
        }
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    }
    const rgba = this.extractRgba();
    if (rgba.byteLength < width * height * 4) {
      return new Uint8Array((width * height * 3) / 2);
    }
    return this.pixelFormat === 'nv12'
      ? rgbaToNv12(rgba, width, height)
      : rgbaToI420(rgba, width, height);
  }

  async captureFrame(
    videoFrameIndex: number,
    forceKeyframe = false,
  ): Promise<{ repeated: boolean; bytes: number }> {
    this.videoFrame = videoFrameIndex;
    const signature = this.getStaticSceneSignature();
    if (!forceKeyframe && signature === this.lastSignature && this.lastFrameBytes !== null) {
      this.repeatedFrames += 1;
      this.sender?.sendRepeat(1);
      return { repeated: true, bytes: 0 };
    }
    const bytes = await this.convertFrame();
    this.lastSignature = signature;
    this.lastFrameBytes = bytes;
    this.renderedFrames += 1;
    this.bytesSent += bytes.byteLength;
    if (this.sender !== null) {
      this.sender.sendFrame(bytes, { dedup: true });
    }
    return { repeated: false, bytes: bytes.byteLength };
  }

  async renderToEnd(job: RenderJobPayload): Promise<RenderSummary> {
    const startedAt =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.totalVideoFrames = job.totalVideoFrames;
    this.phase = 'rendering';

    const startFrame = Math.max(0, job.segment?.startFrame ?? 0);
    const endFrame = Math.min(job.totalVideoFrames, job.segment?.endFrame ?? job.totalVideoFrames);
    const targetStoryFrame = storyFrameForVideoFrame(startFrame, job.fps);
    while (this.clock.frameIndex < targetStoryFrame && !this.finished) {
      await this.stepFrames(1);
    }

    let rendered = 0;
    let repeated = 0;
    let totalBytes = 0;
    for (let vf = startFrame; vf < endFrame; vf += 1) {
      await this.prepareFrame(vf);
      const steps = storyStepsForVideoFrame(vf, job.fps);
      if (steps > 0) await this.stepFrames(steps);
      const keyframe =
        vf === startFrame ||
        (job.keyframeIntervalFrames !== undefined &&
          job.keyframeIntervalFrames > 0 &&
          (vf - startFrame) % job.keyframeIntervalFrames === 0);
      const result = await this.captureFrame(vf, keyframe);
      if (result.repeated) repeated += 1;
      else rendered += 1;
      totalBytes += result.bytes;
    }

    const finishedAt =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.phase = 'finished';
    return {
      jobId: job.jobId,
      totalVideoFrames: job.totalVideoFrames,
      renderedFrames: rendered,
      repeatedFrames: repeated,
      totalBytes,
      elapsedMs: Math.max(0, Math.round(finishedAt - startedAt)),
      outputFile: job.outputPath,
      webglRenderer: this.webglRenderer,
    };
  }

  // -------------------------------------------------------------------------
  // Signature / state / diagnostics
  // -------------------------------------------------------------------------

  getStaticSceneSignature(): string {
    const round = (value: number, digits = 3): number => {
      const factor = 10 ** digits;
      return Math.round(value * factor) / factor;
    };
    const beat = this.story?.beats[this.beatIndex];
    const cam = this.lastCameraFrame;
    const fx = this.lastEffectSample;
    const actors = this.live2d.list().map((actor) => {
      const blink = sampleBlink(this.clock.nowMs, actor.seed);
      const breathing = sampleBreathing(this.clock.nowMs, actor.seed);
      return [
        actor.characterId,
        round(actor.model.x, 2),
        round(actor.model.y, 2),
        round(actor.fadeAlpha * actor.model.alpha, 2),
        round(blink.amount, 2),
        round(breathing.paramBreath, 2),
        round(mouthOpenValue(actor.lipSyncMode, actor.rms), 2),
      ];
    });
    return JSON.stringify({
      storyId: this.story?.id ?? '',
      beatIndex: this.beatIndex,
      background: this.currentBackgroundId,
      backgroundCrossfade: this.backgroundCrossfade ? round(this.bgNext.alpha, 2) : 1,
      camera: cam
        ? [
            round(cam.x, 4),
            round(cam.y, 4),
            round(cam.zoom, 4),
            round(cam.fieldRotation.character.y, 3),
            round(cam.shakeX, 2),
            round(cam.shakeY, 2),
          ]
        : null,
      layout: this.currentLayout.map((entry) => [
        entry.characterId,
        round(entry.x, 2),
        entry.zIndex,
        round(entry.alpha, 2),
        round(entry.brightness, 2),
      ]),
      dialogue:
        beat?.kind === 'say' && this.dialogueVisible
          ? [beat.id, this.overlayBodyChars(), round(this.clock.nowMs % 1000, 0)]
          : null,
      effects: fx
        ? [
            round(fx.blackAlpha, 3),
            round(fx.whiteAlpha, 3),
            round(fx.flashbackAmount, 3),
            round(fx.screenShake.x, 2),
            round(fx.screenShake.y, 2),
            fx.prefabs.join(','),
          ]
        : null,
      actors,
      finished: this.finished,
    });
  }

  private overlayBodyChars(): number {
    const beat = this.story?.beats[this.beatIndex];
    if (beat?.kind !== 'say') return 0;
    return typewriterVisibleChars(
      beat.body.length,
      this.beatElapsedMs(),
      TIMINGS_MS.typewriterDefaultMsPerChar,
    );
  }

  getState(): RendererState {
    return {
      phase: this.phase,
      storyFrame: this.clock.frameIndex,
      videoFrame: this.videoFrame,
      totalVideoFrames: this.totalVideoFrames,
      lastError: this.lastError,
    };
  }

  getDiagnostics(): RendererDiagnostics {
    return {
      webglRenderer: this.webglRenderer,
      cubism2Loaded: isCubism2SdkLoaded(),
      cubism4Loaded: isCubism4SdkLoaded(),
      storyFrame: this.clock.frameIndex,
      videoFrame: this.videoFrame,
      totalVideoFrames: this.totalVideoFrames,
      renderedFrames: this.renderedFrames,
      repeatedFrames: this.repeatedFrames,
      bytesSent: this.bytesSent,
      pboRingSize: this.pboRingSize,
      pixelFormat: this.pixelFormat,
      lastError: this.lastError,
      timings: {
        totalStoryFrames: this.totalStoryFrames,
        beatIndex: this.beatIndex,
        beatFrame: this.beatFrame,
        bgmVolume: this.bgmState.volume,
      },
    };
  }

  async abort(reason?: string): Promise<void> {
    this.lastError = reason ?? 'aborted';
    this.phase = 'aborted';
  }

  async dispose(): Promise<void> {
    this.clearFadeComposites();
    this.live2d.destroyAll();
    this.converter?.dispose();
    this.converter = null;
    this.captureRT?.destroy(true);
    this.captureRT = null;
    this.rsStream?.close();
    this.rsStream = null;
    this.sender = null;
    this.overlay.destroy();
    this.clock.reset(0);
    this.phase = 'disposed';
  }

  /** Register optional real-audio RMS envelopes keyed by `say` beat id for lip-sync. */
  setVoiceEnvelopes(envelopes: Record<string, { fps: number; rms: number[] }>): void {
    this.voiceEnvelopes.clear();
    for (const [beatId, env] of Object.entries(envelopes)) {
      this.voiceEnvelopes.set(beatId, env);
    }
  }

  /** Expose the live 2D runtime for preview / debugging hooks. */
  get live2dRuntime(): Live2dStageRuntime {
    return this.live2d;
  }

  /** Toggle clean-video mode (hides HUD buttons; keyboard `H` in main.ts). */
  toggleCleanVideo(): boolean {
    return this.overlay.toggleCleanVideo();
  }

  get cleanVideoEnabled(): boolean {
    return this.overlay.cleanVideoEnabled;
  }

  /** Current logical stage layout (1280×720 px). */
  get stageLayout(): readonly StageLayoutEntry[] {
    return this.currentLayout;
  }

  /** Current camera frame sample. */
  get cameraFrame(): CameraFrame | null {
    return this.lastCameraFrame;
  }

  /** Current effect sample. */
  get effectSample(): EffectSample | null {
    return this.lastEffectSample;
  }

  /** Total estimated story frames for the loaded script. */
  get estimatedFrames(): number {
    return this.totalStoryFrames;
  }

  /** Total video frames for a payload (exposed for the host renderer). */
  static videoFramesFor(durationSec: number, fps: number): number {
    return totalVideoFrames(durationSec, fps);
  }
}
