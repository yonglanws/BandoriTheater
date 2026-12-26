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
  type LipSyncMode,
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
  totalVideoFrames,
} from '../common/timing.js';
import { CameraController, type CameraFrame } from './camera/cameraController.js';
import {
  BinaryFrameSender,
  RsStreamClient,
  WholeFrameWsSender,
  type AsyncFrameSender,
  type RenderDriver,
  type WebSocketLike,
} from './capture/bridgeClient.js';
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
import { sampleLipSyncTrackAtStep, type LipSyncTrackData } from './live2d/lipSyncEnvelope.js';
import { Live2dStageRuntime, type Live2dActorState } from './live2d/live2dRuntime.js';
import {
  LOGICAL_STAGE_HEIGHT,
  LOGICAL_STAGE_WIDTH,
  computeStageLayout,
  mouthOpenValue,
  resolveBgmPlayback,
  sampleBlink,
  sampleBreathing,
  easeOutSlide,
  slotX,
  type BgmPlaybackState,
  type StageCharacter,
  type StageLayoutEntry,
} from './live2d/stageLayout.js';
import { TIMINGS_MS, typewriterVisibleChars } from './theme/tokens.js';
import { StoryOverlay } from './ui/storyOverlay.js';
import { TabDisplayFrameSource } from './capture/tabDisplaySource.js';
import { sayDurationFrames } from '../common/sayTiming.js';

export { SAY_BASE_SEC, SAY_PER_CHAR_SEC, sayDurationFrames } from '../common/sayTiming.js';

// ---------------------------------------------------------------------------
// Deterministic duration helpers (pure, exported for tests)
// ---------------------------------------------------------------------------

/** Figure enter / layout move settle time (seconds). */
export const LAYOUT_SETTLE_SEC = 0.28;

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

/**
 * CPU fallback: packed planar I420 (`[Y | U | V]`, BT.709 TV range, same math as GPU shader).
 * `rgba` bytes are 0..255 — normalize to 0..1 BEFORE computing `lumaOf` and Cb/Cr so
 * `u`/`v` stay in [-0.5, 0.5] (never clamp raw 0..255 byte deltas to ±0.5).
 */
export function rgbaToI420(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const ch = height >> 1;
  const out = new Uint8Array(ySize + cw * ch * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const luma = lumaOf((rgba[i] ?? 0) / 255, (rgba[i + 1] ?? 0) / 255, (rgba[i + 2] ?? 0) / 255);
      out[y * width + x] = clampByte(16 + 219 * luma);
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
      // Average 2x2 RGB and normalize 0..255 -> 0..1 (divide by 4 * 255 = 1020).
      r /= 1020;
      g /= 1020;
      b /= 1020;
      const luma = lumaOf(r, g, b);
      const u = clampUnit((b - luma) / (2 * (1 - 0.0722)));
      const v = clampUnit((r - luma) / (2 * (1 - 0.2126)));
      out[uOffset + cy * cw + cx] = clampByte(128 + 224 * u);
      out[vOffset + cy * cw + cx] = clampByte(128 + 224 * v);
    }
  }
  return out;
}

/** CPU fallback: semi-planar NV12 (Y plane + interleaved UV plane, BT.709 TV range). */
export function rgbaToNv12(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const ySize = width * height;
  const cw = width >> 1;
  const ch = height >> 1;
  const out = new Uint8Array(ySize + cw * ch * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const luma = lumaOf((rgba[i] ?? 0) / 255, (rgba[i + 1] ?? 0) / 255, (rgba[i + 2] ?? 0) / 255);
      out[y * width + x] = clampByte(16 + 219 * luma);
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
      r /= 1020;
      g /= 1020;
      b /= 1020;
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
  readonly startMs: number;
}

interface PendingMotionCue {
  readonly triggerAtMs: number;
  readonly characterId: number;
  readonly motionName: string;
  readonly expressionName: string;
  /** Source kind so mid-line `say` leftovers never wipe cross-beat delayed `layout` cues. */
  readonly origin: 'say' | 'layout';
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
  private readonly ambientLayer = new Graphics();
  private readonly bgCurrent = new Sprite();
  private readonly bgNext = new Sprite();
  private readonly blackRect = new Graphics();
  private readonly whiteRect = new Graphics();
  private readonly flashbackRect = new Graphics();
  private readonly moodRect = new Graphics();

  private story: StoryScript | null = null;
  private resolvedAssets: ResolvedAssetMap | null = null;
  private readonly cast = new Map<number, CastMember>();
  private readonly fadeComposites = new Map<number, { rt: RenderTexture; sprite: Sprite }>();
  /** Reusable offscreen scratch container for fading Live2D actors (lazy for bare test instances). */
  private fadeScratch: Container | null = null;
  private readonly voiceEnvelopes = new Map<string, { fps: number; rms: number[] }>();
  private voiceTracks: Map<string, LipSyncTrackData> = new Map();
  private readonly backgroundTextures = new Map<string, Texture>();
  private backgroundAssetById = new Map<string, ResolvedBackgroundAsset>();
  private currentBackgroundId = '';
  private backgroundCrossfade: BackgroundCrossfade | null = null;
  private lastGoodBackgroundTexture: Texture | null = null;
  private failedBackgroundIds = new Set<string>();
  private warnedBackgroundIds = new Set<string>();

  private currentLayout: StageLayoutEntry[] = [];
  private currentSpeakerIds: number[] = [];
  private currentSpeakerId = 0;
  private dialogueVisible = false;
  private dialogueAlpha = 0;
  private dialogueFadeFrom = 0;
  private dialogueFadeTarget = 0;
  private dialogueFadeStartMs = 0;
  private dialogueFadeDurationMs = 0;
  private dialogueTextKey = '';
  private lastRenderedTypewriterChars = 0;
  private activeEmotion: ActiveEmotion | null = null;
  private pendingMotions: PendingMotionCue[] = [];
  private activePrefabsKey = '';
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
  private activeTabDisplaySource: TabDisplayFrameSource | null = null;
  private captureRT: RenderTexture | null = null;
  private rsStream: RsStreamClient | null = null;
  private sender: BinaryFrameSender | AsyncFrameSender | null = null;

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
    drawFull(this.flashbackRect, 0xd8c29d);
    drawFull(this.moodRect, 0x18253a);
    this.screenFxLayer.addChild(
      this.moodRect,
      this.ambientLayer,
      this.flashbackRect,
      this.blackRect,
      this.whiteRect,
    );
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
  attachFrameSender(
    streamId: number,
    sender?: BinaryFrameSender | AsyncFrameSender,
  ): BinaryFrameSender | AsyncFrameSender {
    const target =
      sender ??
      this.rsStream?.createSender(streamId, { dedup: true }) ??
      new BinaryFrameSender(() => undefined, { streamId });
    this.sender = target;
    return target;
  }

  /** Open a native browser WebSocket for `bridgeWs` (open + error/close + timeout guarded). */
  private connectBridgeSocket(url: string, timeoutMs = 15_000): Promise<WebSocketLike> {
    const scope = globalThis as unknown as {
      WebSocket?: new (url: string) => WebSocketLike;
    };
    const Ctor = scope.WebSocket;
    if (Ctor === undefined) return Promise.reject(new Error('bridgeWs: WebSocket is unavailable'));
    return new Promise<WebSocketLike>((resolve, reject) => {
      const socket = new Ctor(url);
      socket.binaryType = 'arraybuffer';
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
        fn();
      };
      const onOpen = (): void => {
        finish(() => resolve(socket));
      };
      const onError = (): void => {
        finish(() => reject(new Error(`bridgeWs: socket error connecting to ${url}`)));
      };
      const onClose = (): void => {
        finish(() => reject(new Error('bridgeWs: socket closed before open')));
      };
      const timeoutTimer = setTimeout(() => {
        try {
          socket.close(1000, 'connect timeout');
        } catch {
          // ignore
        }
        finish(() => reject(new Error(`bridgeWs: connect timed out after ${timeoutMs} ms`)));
      }, timeoutMs);
      const pollTimer = setInterval(() => {
        if (this.phase === 'aborted') {
          try {
            socket.close(1000, 'aborted');
          } catch {
            // ignore
          }
          finish(() => reject(new Error('bridgeWs: render aborted during socket connect')));
        }
      }, 50);
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
    });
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
    this.voiceTracks = new Map();
    this.cast.clear();
    this.clearFadeComposites();
    this.characterLayer.removeChildren();
    this.backgroundTextures.clear();
    this.failedBackgroundIds = new Set<string>();
    this.warnedBackgroundIds = new Set<string>();
    this.lastGoodBackgroundTexture = null;
    this.backgroundAssetById = new Map(Object.entries(resolvedAssets.backgrounds));
    this.currentBackgroundId = '';
    this.backgroundCrossfade = null;
    this.currentLayout = [];
    this.currentSpeakerIds = [];
    this.currentSpeakerId = 0;
    this.dialogueVisible = false;
    this.dialogueAlpha = 0;
    this.dialogueFadeFrom = 0;
    this.dialogueFadeTarget = 0;
    this.dialogueFadeStartMs = 0;
    this.dialogueFadeDurationMs = 0;
    this.dialogueTextKey = '';
    this.lastRenderedTypewriterChars = 0;
    this.activeEmotion = null;
    this.pendingMotions = [];
    this.activePrefabsKey = '';
    this.ambientLayer.clear();
    this.moodRect.alpha = 0;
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

    // Preload backgrounds (failures fall back to last good texture or dark placeholder, never white).
    const backgroundIds = new Set<string>([story.initial.bgId]);
    for (const beat of story.beats) {
      if (beat.kind === 'effect' && beat.effectType === 7 && beat.stringValSub) {
        backgroundIds.add(beat.stringValSub);
      }
    }
    await Promise.all(
      [...backgroundIds].map(async (bgId) => {
        const asset = resolvedAssets.backgrounds[bgId];
        if (!asset) {
          this.failedBackgroundIds.add(bgId);
          return;
        }
        try {
          const texture = await Assets.load<Texture>(asset.imageUrl);
          this.backgroundTextures.set(bgId, texture);
        } catch {
          this.failedBackgroundIds.add(bgId);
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

    // Fetch the precomputed 60 Hz lip-sync track table ONCE per story over the
    // loopback asset server (never via multi-MB `cdp.eval` JSON literals).
    const tracksUrl = this.initOptions?.lipSyncTracksUrl;
    if (typeof tracksUrl === 'string' && tracksUrl.length > 0) {
      try {
        const res = await fetch(tracksUrl);
        if (res.ok) {
          const data = (await res.json()) as Record<string, LipSyncTrackData> | null;
          if (data !== null && typeof data === 'object') this.setVoiceTracks(data);
        }
      } catch {
        // Unreachable track table -> legacy envelope / procedural fallback below.
      }
    }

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

  private applyBackgroundWithTint(
    sprite: Sprite,
    texture: Texture,
    asset: ResolvedBackgroundAsset | undefined,
    tint: number,
  ): void {
    this.applyBackgroundSprite(sprite, texture, asset);
    sprite.tint = tint;
  }

  private warnBackgroundOnce(bgId: string, detail: string): void {
    const warned = (this.warnedBackgroundIds ??= new Set<string>());
    if (warned.has(bgId)) return;
    warned.add(bgId);
    console.warn(`[StoryPlayer] background ${bgId}: ${detail}`);
  }

  private backgroundFallback(bgId: string, reason: string): { texture: Texture; tint: number } {
    if (this.lastGoodBackgroundTexture != null) {
      this.warnBackgroundOnce(bgId, `${reason}; keeping last good background texture`);
      return { texture: this.lastGoodBackgroundTexture, tint: 0xffffff };
    }
    // Dark tint on the white pixel texture gives a solid dark placeholder without DOM canvas.
    this.warnBackgroundOnce(bgId, `${reason}; using dark placeholder texture`);
    return { texture: Texture.WHITE, tint: 0x1a1f28 };
  }

  private async loadBackgroundTexture(bgId: string): Promise<Texture | undefined> {
    const cached = this.backgroundTextures.get(bgId);
    if (cached !== undefined) return cached;
    const failed = (this.failedBackgroundIds ??= new Set<string>());
    if (failed.has(bgId)) return undefined;
    const asset = this.backgroundAssetById.get(bgId);
    if (asset === undefined) {
      failed.add(bgId);
      return undefined;
    }
    try {
      const texture = await Assets.load<Texture>(asset.imageUrl);
      this.backgroundTextures.set(bgId, texture);
      return texture;
    } catch {
      failed.add(bgId);
      return undefined;
    }
  }

  private async setBackground(bgId: string, crossfadeMs: number): Promise<void> {
    if (bgId === this.currentBackgroundId && this.backgroundCrossfade === null) return;
    const loaded = await this.loadBackgroundTexture(bgId);
    if (loaded !== undefined) {
      const asset = this.backgroundAssetById.get(bgId);
      this.lastGoodBackgroundTexture = loaded;
      this.applyBackgroundWithTint(this.bgCurrent, loaded, asset, 0xffffff);
      this.currentBackgroundId = bgId;
    } else {
      const fallback = this.backgroundFallback(bgId, 'load failed or asset unknown');
      this.applyBackgroundWithTint(this.bgCurrent, fallback.texture, undefined, fallback.tint);
    }
    this.bgCurrent.alpha = 1;
    this.bgNext.alpha = 0;
    this.backgroundCrossfade = null;
    void crossfadeMs;
  }

  private beginBackgroundCrossfade(bgId: string, startMs: number, durationMs: number): void {
    const texture = this.backgroundTextures.get(bgId);
    if (texture === undefined) {
      // Never crossfade to white for a missing/failed background: keep current/last good.
      const fallback = this.backgroundFallback(bgId, 'crossfade target not loaded');
      if (this.lastGoodBackgroundTexture === null) {
        this.applyBackgroundWithTint(this.bgCurrent, fallback.texture, undefined, fallback.tint);
        this.bgCurrent.alpha = 1;
      }
      this.bgNext.alpha = 0;
      this.backgroundCrossfade = null;
      return;
    }
    const asset = this.backgroundAssetById.get(bgId);
    this.applyBackgroundWithTint(this.bgNext, texture, asset, 0xffffff);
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
      this.bgCurrent.tint = this.bgNext.tint;
      this.bgCurrent.width = this.bgNext.width;
      this.bgCurrent.height = this.bgNext.height;
      this.bgCurrent.position.copyFrom(this.bgNext.position);
      this.bgCurrent.alpha = 1;
      this.bgNext.alpha = 0;
      this.currentBackgroundId = crossfade.bgId;
      this.lastGoodBackgroundTexture = this.bgNext.texture;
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

  private setDialogueTargetVisible(visible: boolean, nowMs: number): void {
    this.dialogueVisible = visible;
    const target = visible ? 1 : 0;
    if (Math.abs(this.dialogueFadeTarget - target) < 1e-4 && this.dialogueFadeDurationMs > 0) {
      return;
    }
    this.dialogueFadeFrom = this.dialogueAlpha;
    this.dialogueFadeTarget = target;
    this.dialogueFadeStartMs = nowMs;
    this.dialogueFadeDurationMs = TIMINGS_MS.dialogueFade;
  }

  private shouldCloseWindowAfterSay(): boolean {
    const story = this.story;
    if (story === null) return true;
    let waitAccum = 0;
    for (let k = this.beatIndex + 1; k < story.beats.length; k += 1) {
      const next = story.beats[k]!;
      if (next.kind === 'say') return waitAccum >= 0.85;
      if (next.kind === 'telop') return true;
      if (next.kind === 'effect') {
        if (
          next.effectType === 1 ||
          next.effectType === 2 ||
          next.effectType === 3 ||
          next.effectType === 4 ||
          next.effectType === 7
        ) {
          return true;
        }
        continue;
      }
      if (next.kind === 'wait') {
        waitAccum += next.durationSec;
        if (waitAccum >= 0.85) return true;
      }
    }
    return true;
  }

  private finishBeat(beat: StoryBeat): void {
    switch (beat.kind) {
      case 'say':
        // Drop only expired un-fired mid-line `say` leftovers; keep future delayed cues.
        this.pendingMotions = this.pendingMotions.filter(
          (cue) => cue.origin !== 'say' || cue.triggerAtMs > this.clock.nowMs,
        );
        if (beat.closeWindow && this.shouldCloseWindowAfterSay()) {
          this.setDialogueTargetVisible(false, this.clock.nowMs);
        }
        for (const id of this.currentSpeakerIds.length > 0
          ? this.currentSpeakerIds
          : [this.currentSpeakerId]) {
          if (id > 0 && id !== DUO_SPEAKER_ID) this.setActorMouth(id, beat.lipSyncMode, 0, false);
        }
        this.clearInactiveMouths();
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
    const nowMs = this.clock.nowMs;
    // Only drop expired un-fired cues from the previous beat; preserve explicit
    // future-due delayed cues (e.g. `layoutType: 0` at +0.5s).
    this.pendingMotions = this.pendingMotions.filter(
      (cue) => !(cue.origin === 'say' && cue.triggerAtMs <= nowMs),
    );
    this.currentSpeakerId = beat.speakerId;
    this.currentSpeakerIds =
      beat.speakerId === DUO_SPEAKER_ID
        ? beat.motions.map((motion) => motion.characterId)
        : beat.speakerId > 0
          ? [beat.speakerId]
          : [];

    for (const motion of beat.motions) {
      const delaySec = motion.delaySec ?? 0;
      if (delaySec > 0.02) {
        this.pendingMotions.push({
          triggerAtMs: nowMs + delaySec * 1000,
          characterId: motion.characterId,
          motionName: motion.motionName,
          expressionName: motion.expressionName,
          origin: 'say',
        });
        continue;
      }
      if (motion.motionName.length > 0) {
        this.live2d.playMotion(
          motion.characterId,
          motion.motionName,
          0,
          false,
          false,
          undefined,
          nowMs,
        );
      }
      if (motion.expressionName.length > 0) {
        this.live2d.setExpression(motion.characterId, motion.expressionName);
      }
    }
    for (const id of this.currentSpeakerIds) {
      if (id > 0 && id !== DUO_SPEAKER_ID) {
        this.setActorMouth(id, beat.lipSyncMode, 0, beat.lipSyncMode === 2);
      }
    }
    this.clearInactiveMouths(new Set(this.currentSpeakerIds));

    this.refreshStageLayout();

    const showWindow = !beat.hideWindowOnStart;
    if (showWindow) {
      this.dialogueTextKey = beat.id;
      this.lastRenderedTypewriterChars = 0;
      this.overlay.renderDialogue({
        visible: true,
        speakerName: beat.displayName,
        body: beat.body,
        visibleChars: 0,
        lipSyncMode: beat.lipSyncMode,
      });
      this.setDialogueTargetVisible(true, nowMs);
      if (this.dialogueAlpha >= 0.99) {
        this.dialogueAlpha = 1;
        this.dialogueFadeDurationMs = 0;
        this.overlay.setDialogueOpacity(1);
      } else {
        this.overlay.setDialogueOpacity(this.dialogueAlpha);
      }
    } else {
      this.setDialogueTargetVisible(false, nowMs);
    }
  }

  private startLayoutBeat(beat: LayoutBeat): void {
    const nowMs = this.clock.nowMs;
    switch (beat.layoutType) {
      case 0: // motion (actionType 4 — schedule if delaySec > 0)
        this.ensureCastMember(beat);
        if ((beat.delaySec ?? 0) > 0.02) {
          this.pendingMotions.push({
            triggerAtMs: nowMs + (beat.delaySec ?? 0) * 1000,
            characterId: beat.characterId,
            motionName: beat.motionName ?? '',
            expressionName: beat.expressionName ?? '',
            origin: 'layout',
          });
        } else {
          if (beat.motionName) {
            this.live2d.playMotion(
              beat.characterId,
              beat.motionName,
              0,
              true,
              false,
              undefined,
              nowMs,
            );
          }
          if (beat.expressionName) {
            this.live2d.setExpression(beat.characterId, beat.expressionName);
          }
        }
        break;
      case 1: {
        // move (smooth slide interpolated in updateVisuals; supports offscreen 0->3/7/4!)
        const alreadyOnStage = this.cast.has(beat.characterId);
        const existing = this.cast.get(beat.characterId);
        const fromSlot = existing?.slot ?? beat.sideFrom;
        const fromOffsetX = existing?.offsetX ?? beat.sideFromOffsetX;
        const speedMs = beat.moveSpeedType === 2 ? 240 : beat.moveSpeedType === 1 ? 380 : 480;
        this.cast.set(beat.characterId, {
          characterId: beat.characterId,
          slot: beat.sideTo,
          offsetX: beat.sideToOffsetX,
          depthType: beat.depthType,
          moveFromSlot: fromSlot,
          moveFromOffsetX: fromOffsetX,
          moveStartMs: nowMs,
          moveDurationMs: speedMs,
        });
        if (!alreadyOnStage) {
          this.live2d.beginFadeIn(beat.characterId, nowMs, Math.min(200, speedMs));
          if (beat.motionName) {
            this.live2d.playMotion(
              beat.characterId,
              beat.motionName,
              0,
              true,
              true,
              undefined,
              nowMs,
            );
          } else {
            this.live2d.playMotion(beat.characterId, 'idle01', 0, true, true, undefined, nowMs);
          }
          if (beat.expressionName) {
            this.live2d.setExpression(beat.characterId, beat.expressionName, true);
          }
        }
        break;
      }
      case 2: {
        // Official GBP re-uses layoutType=2 on already-shown actors to shift solo(4) -> duo(3/7).
        // Smoothly slide instead of blinking fadeAlpha back to 0!
        const existing = this.cast.get(beat.characterId);
        const actor = this.live2d.get(beat.characterId);
        if (
          existing !== undefined &&
          actor !== undefined &&
          actor.model.visible &&
          actor.fadeAlpha > 0.35
        ) {
          const slotChanged =
            existing.slot !== beat.sideTo || existing.offsetX !== beat.sideToOffsetX;
          this.cast.set(beat.characterId, {
            characterId: beat.characterId,
            slot: beat.sideTo,
            offsetX: beat.sideToOffsetX,
            depthType: beat.depthType,
            ...(slotChanged
              ? {
                  moveFromSlot: existing.slot,
                  moveFromOffsetX: existing.offsetX,
                  moveStartMs: nowMs,
                  moveDurationMs: 240,
                }
              : {}),
          });
          if (beat.motionName) {
            this.live2d.playMotion(
              beat.characterId,
              beat.motionName,
              0,
              false,
              false,
              undefined,
              nowMs,
            );
          }
          if (beat.expressionName) this.live2d.setExpression(beat.characterId, beat.expressionName);
        } else {
          this.cast.set(beat.characterId, {
            characterId: beat.characterId,
            slot: beat.sideTo,
            offsetX: beat.sideToOffsetX,
            depthType: beat.depthType,
          });
          this.live2d.beginFadeIn(beat.characterId, nowMs, TIMINGS_MS.figEnter);
          if (beat.motionName) {
            this.live2d.playMotion(
              beat.characterId,
              beat.motionName,
              0,
              true,
              true,
              undefined,
              nowMs,
            );
          } else {
            // Fresh entrance without a body motion: hold neutral standing pose immediately.
            this.live2d.playMotion(beat.characterId, 'idle01', 0, true, true, undefined, nowMs);
          }
          if (beat.expressionName) {
            this.live2d.setExpression(beat.characterId, beat.expressionName, true);
          }
        }
        break;
      }
      case 3: // hide (smooth fade-out before hiding)
        this.cast.delete(beat.characterId);
        this.live2d.beginFadeOut(beat.characterId, nowMs, TIMINGS_MS.figExit);
        if (this.cast.size === 0) {
          this.setDialogueTargetVisible(false, nowMs);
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
    // Logical 720p head crown sits ~30–75 px from top; icon anchors subtract ~128–156 px.
    const y = 235 + (beat.offsetY ?? 0);
    this.activeEmotion = { beat, x, y, startMs: this.clock.nowMs };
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
    // Keep actively sliding actors at their current interpolated X (no 1-frame snap).
    for (const member of this.cast.values()) {
      if (
        member.moveFromSlot !== undefined &&
        member.moveStartMs !== undefined &&
        member.moveDurationMs !== undefined
      ) {
        const t = Math.max(
          0,
          Math.min(1, (this.clock.nowMs - member.moveStartMs) / member.moveDurationMs),
        );
        const eased = easeOutSlide(t);
        const fromX = slotX(member.moveFromSlot, member.moveFromOffsetX ?? 0);
        const toX = slotX(member.slot, member.offsetX);
        const actor = this.live2d.get(member.characterId);
        if (actor !== undefined) {
          actor.baseX = fromX + (toX - fromX) * eased;
          actor.model.x = actor.baseX;
        }
      }
    }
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

  private updateAmbientOverlays(fx: EffectSample, nowMs: number): void {
    const g = this.ambientLayer;
    g.clear();
    const hasOutdoorRain = fx.prefabs.some(
      (p) => /rain/i.test(p) && !/indoor|room|studio/i.test(p),
    );
    const hasIndoorRain = fx.prefabs.some((p) => /rain/i.test(p) && /indoor|room|studio/i.test(p));
    const hasDamageMood = fx.prefabs.some((p) => /fillter_damage|mood_dark|overcast/i.test(p));
    const hasEvening = fx.prefabs.some((p) => /evening|sunset/i.test(p));
    const hasNight = fx.prefabs.some((p) => /night/i.test(p));
    const hasFilmNoise = fx.prefabs.some((p) => /film_noise|reminiscence/i.test(p));
    const hasKira = fx.prefabs.some((p) => /kira|sparkle/i.test(p));
    const hasSnow = fx.prefabs.some((p) => /snow/i.test(p));

    if (hasOutdoorRain || hasIndoorRain || hasDamageMood || hasNight) {
      this.moodRect.tint = hasNight ? 0x162244 : 0x203048;
      this.moodRect.alpha = hasNight ? 0.24 : hasDamageMood ? 0.18 : hasIndoorRain ? 0.11 : 0.14;
    } else if (hasEvening) {
      this.moodRect.tint = 0xff9a52;
      this.moodRect.alpha = 0.14;
    } else {
      this.moodRect.alpha = 0;
    }

    if (hasOutdoorRain) {
      g.lineStyle(1.4, 0xd8ecff, 0.26);
      const t = nowMs * 0.001;
      for (let i = 0; i < 64; i += 1) {
        const seed = (i * 2654435761) >>> 0;
        const fx0 = (seed & 0xffff) / 65536;
        const fy0 = ((seed >>> 16) & 0xffff) / 65536;
        const speed = 1.15 + (seed % 7) * 0.08;
        const y = ((fy0 + t * speed) % 1.15) * LOGICAL_STAGE_HEIGHT - 40;
        const x = ((((fx0 - t * 0.18) % 1) + 1) % 1) * (LOGICAL_STAGE_WIDTH + 120) - 60;
        g.moveTo(x, y);
        g.lineTo(x - 10, y + 48);
      }
    }
    if (hasSnow) {
      const t = nowMs * 0.001;
      for (let i = 0; i < 36; i += 1) {
        const seed = (i * 1597334677) >>> 0;
        const fx0 = (seed & 0xffff) / 65536;
        const fy0 = ((seed >>> 16) & 0xffff) / 65536;
        const y = ((fy0 + t * (0.12 + (i % 5) * 0.02)) % 1.05) * LOGICAL_STAGE_HEIGHT;
        const x =
          (fx0 * LOGICAL_STAGE_WIDTH + Math.sin(t * 1.1 + i) * 18 + LOGICAL_STAGE_WIDTH) %
          LOGICAL_STAGE_WIDTH;
        const r = 1.8 + (i % 3) * 0.9;
        g.beginFill(0xffffff, 0.55);
        g.drawCircle(x, y, r);
        g.endFill();
      }
    }
    if (hasKira) {
      const t = nowMs * 0.001;
      for (let i = 0; i < 20; i += 1) {
        const seed = (i * 374761393) >>> 0;
        const x = ((seed & 0xffff) / 65536) * LOGICAL_STAGE_WIDTH;
        const y = (((seed >>> 16) & 0xffff) / 65536) * (LOGICAL_STAGE_HEIGHT * 0.72);
        const pulse = Math.max(0, Math.sin(t * 2.2 + i * 1.7));
        if (pulse < 0.15) continue;
        const sz = 4 + pulse * 8;
        g.beginFill(0xfff5c0, pulse * 0.6);
        g.drawPolygon([
          x,
          y - sz,
          x + sz * 0.25,
          y - sz * 0.25,
          x + sz,
          y,
          x + sz * 0.25,
          y + sz * 0.25,
          x,
          y + sz,
          x - sz * 0.25,
          y + sz * 0.25,
          x - sz,
          y,
          x - sz * 0.25,
          y - sz * 0.25,
        ]);
        g.endFill();
      }
    }
    if (hasFilmNoise) {
      const frameBucket = Math.floor(nowMs / 120);
      g.lineStyle(1, 0xffffff, 0.08);
      for (let i = 0; i < 4; i += 1) {
        const sx = ((frameBucket * 73856093 + i * 19349663) >>> 0) % LOGICAL_STAGE_WIDTH;
        g.moveTo(sx, 0);
        g.lineTo(sx, LOGICAL_STAGE_HEIGHT);
      }
    }
    this.activePrefabsKey = fx.prefabs.join(',');
  }

  private updateVisuals(nowMs: number): void {
    const fx = this.effects.sample(nowMs);
    this.lastEffectSample = fx;
    this.blackRect.alpha = fx.blackAlpha;
    this.whiteRect.alpha = fx.whiteAlpha;
    this.flashbackRect.alpha = 0.22 * fx.flashbackAmount;
    this.overlay.setFlashbackLetterbox(fx.flashbackAmount > 0.05);
    this.updateAmbientOverlays(fx, nowMs);

    // Deterministic dialogue box fade on VirtualClock (no wall-clock CSS transitions).
    if (this.dialogueFadeDurationMs > 0) {
      const t = Math.max(
        0,
        Math.min(1, (nowMs - this.dialogueFadeStartMs) / this.dialogueFadeDurationMs),
      );
      const eased = this.dialogueFadeTarget > this.dialogueFadeFrom ? 1 - (1 - t) ** 2 : t * t;
      this.dialogueAlpha =
        this.dialogueFadeFrom + (this.dialogueFadeTarget - this.dialogueFadeFrom) * eased;
      if (t >= 1) {
        this.dialogueAlpha = this.dialogueFadeTarget;
        this.dialogueFadeDurationMs = 0;
      }
      this.overlay.setDialogueOpacity(this.dialogueAlpha);
    }

    // Drain scheduled mid-line async motions (`actionType: 4` / `motion.delaySec > 0`).
    if (this.pendingMotions.length > 0) {
      const ready: PendingMotionCue[] = [];
      const waiting: PendingMotionCue[] = [];
      for (const cue of this.pendingMotions) {
        if (nowMs >= cue.triggerAtMs) ready.push(cue);
        else waiting.push(cue);
      }
      this.pendingMotions = waiting;
      // Coalesce same-frame due cues per character: start at most ONE body motion
      // (last valid due body cue) with `force`, and apply one final non-default
      // expression independently so expressions never get lost in the merge.
      const readyByChar = new Map<number, PendingMotionCue[]>();
      for (const cue of ready) {
        const list = readyByChar.get(cue.characterId);
        if (list === undefined) readyByChar.set(cue.characterId, [cue]);
        else list.push(cue);
      }
      for (const [characterId, groupCues] of readyByChar) {
        const bodyCues = groupCues.filter((cue) => cue.motionName.length > 0);
        const chosenBody = bodyCues[bodyCues.length - 1];
        if (chosenBody !== undefined) {
          this.live2d.playMotion(
            characterId,
            chosenBody.motionName,
            0,
            true,
            false,
            undefined,
            nowMs,
          );
        }
        // Keep deliberate opening expression alive instead of resetting to blank `default` mid-sentence.
        const nonDefaultExprCues = groupCues.filter(
          (cue) => cue.expressionName.length > 0 && cue.expressionName !== 'default',
        );
        const chosenExpr = nonDefaultExprCues[nonDefaultExprCues.length - 1];
        if (chosenExpr !== undefined) {
          this.live2d.setExpression(characterId, chosenExpr.expressionName);
        }
      }
    }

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
        const eased = easeOutSlide(t);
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

    if (beat?.kind === 'say') {
      let waiting = false;
      if (this.dialogueVisible) {
        const visibleChars = typewriterVisibleChars(
          beat.body.length,
          elapsedMs,
          TIMINGS_MS.typewriterDefaultMsPerChar,
        );
        this.lastRenderedTypewriterChars = visibleChars;
        this.overlay.setTypewriterChars(visibleChars);
        waiting = visibleChars >= beat.body.length;
      }

      // Lip-sync is NOT gated on `dialogueVisible` (monologue / hidden window
      // still voice); it IS a pure stateless function of `(beatFrame, track)` so
      // sequential stepping and `stepFrames` fast-forward match bit-exactly.
      const activeIds = new Set<number>();
      const speakerIds =
        this.currentSpeakerIds.length > 0 ? this.currentSpeakerIds : [this.currentSpeakerId];
      for (const id of speakerIds) {
        if (id <= 0 || id === DUO_SPEAKER_ID) continue;
        activeIds.add(id);
        if (beat.lipSyncMode === 2) {
          // Internal monologue: voice plays, mouth stays explicitly shut (value 0).
          this.setActorMouth(id, 2, 0, true);
          continue;
        }
        if (beat.lipSyncMode !== 1) {
          this.setActorMouth(id, beat.lipSyncMode, 0, false);
          continue;
        }
        const track = this.voiceTracks?.get(beat.id);
        if (track !== undefined) {
          const v = sampleLipSyncTrackAtStep(track, this.beatFrame);
          this.setActorMouth(id, 1, v === null ? 0 : mouthOpenValue(1, v), v !== null);
          continue;
        }
        const env = this.voiceEnvelopes?.get(beat.id);
        if (env !== undefined && env.fps > 0 && env.rms.length > 0) {
          const idx = Math.floor((this.beatFrame * env.fps) / 60);
          if (idx >= 0 && idx < env.rms.length) {
            this.setActorMouth(id, 1, mouthOpenValue(1, env.rms[idx] ?? 0), true);
          } else {
            this.setActorMouth(id, 1, 0, false);
          }
          continue;
        }
        if (!waiting) {
          const seed =
            beat.speakerId > 0 && beat.speakerId !== DUO_SPEAKER_ID ? beat.speakerId : id;
          this.setActorMouth(id, 1, mouthOpenValue(1, pseudoLipSyncRms(nowMs, seed)), true);
        } else {
          this.setActorMouth(id, 1, 0, false);
        }
      }
      this.clearInactiveMouths(activeIds);
    } else {
      this.clearInactiveMouths();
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
      const emElapsed = nowMs - emotion.startMs;
      const emDurationMs = emotion.beat.durationSec * 1000;
      if (emElapsed >= emDurationMs) {
        this.activeEmotion = null;
        this.overlay.clearEmotionIcon();
      } else {
        this.overlay.renderEmotionIcon(
          emotion.beat.icon,
          emotion.x,
          emotion.y,
          emElapsed,
          emDurationMs,
        );
      }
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
    const scratch = this.fadeScratch ?? (this.fadeScratch = new Container());
    const composites =
      this.fadeComposites ?? new Map<number, { rt: RenderTexture; sprite: Sprite }>();

    try {
      for (const actor of this.live2d.list()) {
        if (actor.placeholder || !actor.model.visible) continue;
        if (actor.fadeAlpha <= 0.005) {
          actor.model.visible = false;
          swapped.push(actor);
          continue;
        }
        if (actor.fadeAlpha < 0.999) {
          let comp = composites.get(actor.characterId);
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
            composites.set(actor.characterId, comp);
          }
          // Render only this actor in logical 1280×720 space into its own RT,
          // reusing `fadeScratch` instead of allocating a Container per frame.
          const modelNode = actor.model as unknown as Container;
          const savedParent = modelNode.parent;
          const savedIndex = savedParent ? savedParent.getChildIndex(modelNode) : 0;
          scratch.addChild(modelNode);
          try {
            renderer.render(scratch, { renderTexture: comp.rt, clear: true });
          } finally {
            if (modelNode.parent === scratch) scratch.removeChild(modelNode);
            if (savedParent !== null && modelNode.parent !== savedParent) {
              savedParent.addChildAt(modelNode, Math.min(savedIndex, savedParent.children.length));
            }
          }
          comp.sprite.alpha = actor.fadeAlpha;
          comp.sprite.visible = true;
          activeCompositeIds.add(actor.characterId);
          actor.model.visible = false;
          swapped.push(actor);
        }
      }

      for (const [id, comp] of composites.entries()) {
        if (!activeCompositeIds.has(id)) comp.sprite.visible = false;
      }

      if (targetRT !== undefined) {
        renderer.render(this.app.stage, { renderTexture: targetRT });
      } else {
        renderer.render(this.app.stage);
      }
    } finally {
      for (const actor of swapped) {
        actor.model.visible = true;
      }
      if (scratch.children.length > 0) scratch.removeChildren();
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

  async stepFrames(
    storySteps: number,
    options?: { render?: boolean },
  ): Promise<{ storyFrame: number; storyMs: number }> {
    const shouldRender = options?.render !== false;
    const steps = Math.max(0, Math.floor(storySteps));
    // Substep visual/Live2D state updates (<= 4 story steps ≈ 66.7 ms at 60 Hz, well
    // inside Live2D's 200 ms delta clamp) so large segment seeks do not drop delayed
    // motions, slide poses, or motion playhead positions. Render GPU once at the end
    // unless `options.render === false`.
    const VISUAL_CHUNK_STEPS = 4;
    let sinceVisual = 0;
    for (let i = 0; i < steps; i += 1) {
      this.clock.step();
      this.advanceTimelineFrame();
      sinceVisual += 1;
      if (sinceVisual >= VISUAL_CHUNK_STEPS && i < steps - 1) {
        this.updateVisuals(this.clock.nowMs);
        sinceVisual = 0;
      }
    }
    this.updateVisuals(this.clock.nowMs);
    if (shouldRender) this.renderStage();
    return { storyFrame: this.clock.frameIndex, storyMs: this.clock.nowMs };
  }

  private ensureCaptureRT(): RenderTexture {
    if (this.captureRT === null) {
      this.captureRT = RenderTexture.create({
        width: this.initOptions?.width ?? 1920,
        height: this.initOptions?.height ?? 1080,
      });
    }
    return this.captureRT;
  }

  private getCaptureGlTexture(): WebGLTexture | null {
    const rt = this.ensureCaptureRT();
    this.renderStageWithFades(rt);
    const baseTexture = rt.baseTexture as unknown as {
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
    let captureAlreadyRendered = false;
    if (this.converter !== null) {
      try {
        const glTexture = this.getCaptureGlTexture();
        captureAlreadyRendered = true; // getCaptureGlTexture rendered captureRT already
        if (glTexture !== null) {
          const frame = await this.converter.convert(glTexture);
          return frame.bytes;
        }
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (!captureAlreadyRendered) {
      // No GPU converter (or captureRT not yet drawn this frame): draw captureRT
      // exactly once before extract.pixels so fallback never reads stale/black RT.
      const rt = this.ensureCaptureRT();
      this.renderStageWithFades(rt);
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
      await this.sender?.sendRepeat(1);
      return { repeated: true, bytes: 0 };
    }
    const bytes = await this.convertFrame();
    this.lastSignature = signature;
    this.lastFrameBytes = bytes;
    this.renderedFrames += 1;
    this.bytesSent += bytes.byteLength;
    if (this.sender !== null) {
      await this.sender.sendFrame(bytes, { dedup: true });
    }
    return { repeated: false, bytes: bytes.byteLength };
  }

  /** Factory for tab-capture source (`P1-19`) — overridable in unit tests. */
  protected createTabDisplaySource(options: {
    width: number;
    height: number;
    fps: number;
    signal: AbortSignal;
    convertToI420: (rgba: Uint8Array) => Uint8Array;
  }): TabDisplayFrameSource {
    return new TabDisplayFrameSource(options);
  }

  async renderToEnd(job: RenderJobPayload): Promise<RenderSummary> {
    const startedAt =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    this.totalVideoFrames = job.totalVideoFrames;
    this.phase = 'rendering';

    const prevSender = this.sender;
    let wsSender: WholeFrameWsSender | null = null;
    let renderError: unknown;
    let activeCaptureSource: string | undefined;
    let activeCaptureTrack: RenderSummary['captureTrack'] | undefined;

    const startFrame = Math.max(0, job.segment?.startFrame ?? 0);
    const endFrame = Math.min(job.totalVideoFrames, job.segment?.endFrame ?? job.totalVideoFrames);
    const storyBeatsLength = this.story?.beats.length ?? 0;
    const targetStoryFrame = storyFrameForVideoFrame(startFrame, job.fps);

    let rendered = 0;
    let repeated = 0;
    let totalBytes = 0;
    const beatTimings: Array<{ beatIndex: number; storyMs: number; videoMs: number }> = [];
    let lastRecordedBi = -1;
    const noteBeatTiming = (vf: number): void => {
      const bi = this.beatIndex;
      if (bi !== lastRecordedBi) {
        lastRecordedBi = bi;
        beatTimings.push({
          beatIndex: bi,
          storyMs: Math.round(this.clock.nowMs),
          videoMs: Math.round((vf / job.fps) * 1000),
        });
      }
    };

    try {
      if (job.bridgeWs !== undefined) {
        const socket = await this.connectBridgeSocket(job.bridgeWs.url);
        const streamId = job.bridgeWs.streamId ?? 1;
        wsSender = new WholeFrameWsSender(socket, {
          streamId,
          enableRepeat: job.bridgeWs.enableRepeat ?? false,
          ...(job.bridgeWs.highWaterBytes !== undefined
            ? { highWaterBytes: job.bridgeWs.highWaterBytes }
            : {}),
          ...(job.bridgeWs.lowWaterBytes !== undefined
            ? { lowWaterBytes: job.bridgeWs.lowWaterBytes }
            : {}),
        });
        this.attachFrameSender(streamId, wsSender);
      }

      // Warmup fast-forward advances pure logic/visuals in <=60-step no-draw chunks
      // (zero GPU screen draws during pre-roll).
      while (this.clock.frameIndex < targetStoryFrame && !this.finished) {
        const chunk = Math.min(60, targetStoryFrame - this.clock.frameIndex);
        await this.stepFrames(chunk, { render: false });
      }

      // Step each video frame to the exact story frame at the START of video frame
      // `vf` (`storyFrameForVideoFrame(vf)`), matching the CDP sequential loop's
      // per-frame state so `bridge` and `cdp-jpeg` frames are temporally aligned.
      // Emit current frame, then stop when the story beat index passes the last beat
      // (same post-capture break as the sequential CDP path). Never loop forever on
      // `maxVideoFrames` safety cap.
      const overlapConverter = this.converter;
      const captureMode = job.bridgeWs?.captureSource ?? 'tab-display';
      if (job.bridgeWs !== undefined && captureMode === 'tab-display') {
        // Compositor tab capture includes DOM StoryOverlay (dialogue/nameplate/telop/icon)
        // + WebGL canvas, matching Page.captureScreenshot content without per-frame CDP.
        activeCaptureSource = 'tab-display';
        const tabAbort = new AbortController();
        const source = this.createTabDisplaySource({
          width: job.width,
          height: job.height,
          fps: job.fps,
          signal: tabAbort.signal,
          convertToI420: (rgba) => rgbaToI420(rgba, job.width, job.height),
        });
        this.activeTabDisplaySource = source;
        let lastBridgeSig: string | null = null;
        let lastBridgeBytes: Uint8Array | null = null;
        try {
          await source.start();
          activeCaptureTrack = source.trackInfo ?? undefined;
          for (let vf = startFrame; vf < endFrame; vf += 1) {
            if (this.phase === 'aborted') break;
            await this.prepareFrame(vf);
            const targetStory = storyFrameForVideoFrame(vf, job.fps);
            const steps = Math.max(0, targetStory - this.clock.frameIndex);
            if (steps > 0) await this.stepFrames(steps, { render: false });
            noteBeatTiming(vf);
            const signature = `${this.getStaticSceneSignature()}|${this.overlay.getRenderSignature()}`;
            const keyframe =
              vf === startFrame ||
              (job.keyframeIntervalFrames !== undefined &&
                job.keyframeIntervalFrames > 0 &&
                (vf - startFrame) % job.keyframeIntervalFrames === 0);
            if (!keyframe && signature === lastBridgeSig && lastBridgeBytes !== null) {
              if (this.sender !== null) await this.sender.sendRepeat(1);
              this.repeatedFrames += 1;
              repeated += 1;
            } else {
              // One screen draw per emitted frame (stepFrames used render:false so zero double draws).
              this.renderStage();
              const bytes = await source.captureFrame();
              if (this.phase === 'aborted') break;
              if (this.sender !== null) await this.sender.sendFrame(bytes, { dedup: false });
              lastBridgeBytes = bytes;
              lastBridgeSig = signature;
              this.renderedFrames += 1;
              this.bytesSent += bytes.byteLength;
              rendered += 1;
              totalBytes += bytes.byteLength;
            }
            if (this.beatIndex >= storyBeatsLength || this.finished) break;
          }
          if (this.phase !== 'aborted') this.phase = 'finished';
        } finally {
          if (this.activeTabDisplaySource === source) this.activeTabDisplaySource = null;
          await source.stop().catch(() => undefined);
        }
      } else if (overlapConverter !== null) {
        // True PBO overlap streaming: draw captureRT once per frame via
        // getCaptureGlTexture() (`render:false` in stepFrames), enqueue into PBO ring
        // and harvest in strict FIFO order. On abort discard in-flight slots.
        let completed = false;
        const sendOverlapBytes = async (bytes: Uint8Array): Promise<void> => {
          if (this.sender !== null) await this.sender.sendFrame(bytes, { dedup: true });
          this.lastFrameBytes = bytes;
          this.renderedFrames += 1;
          this.bytesSent += bytes.byteLength;
          rendered += 1;
          totalBytes += bytes.byteLength;
        };
        try {
          for (let vf = startFrame; vf < endFrame; vf += 1) {
            if (this.phase === 'aborted') break;
            await this.prepareFrame(vf);
            const targetStory = storyFrameForVideoFrame(vf, job.fps);
            const steps = Math.max(0, targetStory - this.clock.frameIndex);
            if (steps > 0) await this.stepFrames(steps, { render: false });
            noteBeatTiming(vf);
            const glTexture = this.getCaptureGlTexture();
            if (glTexture === null) {
              throw new Error('gpuYuv420: capture GL texture unavailable during overlap render');
            }
            const bytes = await overlapConverter.enqueueAsync(glTexture);
            if (bytes !== null) await sendOverlapBytes(bytes);
            if (this.beatIndex >= storyBeatsLength || this.finished) break;
          }
          if (this.phase === 'aborted') {
            overlapConverter.discardPending();
          } else {
            const remaining = await overlapConverter.drainAll();
            for (const bytes of remaining) await sendOverlapBytes(bytes);
            completed = true;
          }
        } finally {
          if (!completed) overlapConverter.discardPending();
        }
        if (this.phase !== 'aborted') this.phase = 'finished';
      } else {
        for (let vf = startFrame; vf < endFrame; vf += 1) {
          if (this.phase === 'aborted') break;
          await this.prepareFrame(vf);
          const targetStory = storyFrameForVideoFrame(vf, job.fps);
          const steps = Math.max(0, targetStory - this.clock.frameIndex);
          if (steps > 0) await this.stepFrames(steps, { render: false });
          noteBeatTiming(vf);
          const keyframe =
            vf === startFrame ||
            (job.keyframeIntervalFrames !== undefined &&
              job.keyframeIntervalFrames > 0 &&
              (vf - startFrame) % job.keyframeIntervalFrames === 0);
          const result = await this.captureFrame(vf, keyframe);
          if (result.repeated) repeated += 1;
          else rendered += 1;
          totalBytes += result.bytes;
          if (this.beatIndex >= storyBeatsLength || this.finished) break;
        }
        if (this.phase !== 'aborted') this.phase = 'finished';
      }
    } catch (error) {
      renderError = error;
      throw error;
    } finally {
      if (wsSender !== null) {
        if (renderError === undefined && this.phase !== 'aborted') {
          await wsSender.flush().catch(() => undefined);
        }
        if (job.bridgeWs?.closeWhenDone !== false) wsSender.close();
        if (this.sender === wsSender) this.sender = prevSender;
      }
    }

    const finishedAt =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    return {
      jobId: job.jobId,
      totalVideoFrames: job.totalVideoFrames,
      renderedFrames: rendered,
      repeatedFrames: repeated,
      totalBytes,
      elapsedMs: Math.max(0, Math.round(finishedAt - startedAt)),
      outputFile: job.outputPath,
      webglRenderer: this.webglRenderer,
      framesSent: rendered + repeated,
      beatTimings,
      ...(activeCaptureSource !== undefined ? { captureSource: activeCaptureSource } : {}),
      ...(activeCaptureTrack !== undefined ? { captureTrack: activeCaptureTrack } : {}),
      aborted: this.phase === 'aborted',
    };
  }

  // -------------------------------------------------------------------------
  // Signature / state / diagnostics
  // -------------------------------------------------------------------------

  getStaticSceneSignature(): string {
    // Raw double precision on continuous visual parameters (no rounding-collapse
    // collisions): any change in blink/breath/mouth/pose/alpha produces a different
    // signature. Time-varying systems whose playhead is not fully modelled by
    // scalars (gesture motion window, expression crossfade, emotion icon, telop,
    // animated ambient particles) include the current virtual clock ms phase so
    // they NEVER false-repeat mid-animation (`签名相同 ⇒ 像素一致` safety red line).
    const nowMs = this.clock.nowMs;
    const cam = this.lastCameraFrame;
    const fx = this.lastEffectSample;
    const actors = this.live2d.list().map((actor) => {
      const blink = sampleBlink(nowMs, actor.seed).amount;
      const breathing = sampleBreathing(nowMs, actor.seed).paramBreath;
      const mouth = mouthOpenValue(actor.lipSyncMode, actor.rms);
      const motionBusy = nowMs < (actor.motionBusyUntilMs ?? 0);
      const exprBusy = nowMs - (actor.expressionChangedAtMs ?? -1e12) < 600;
      const animTick = motionBusy || exprBusy ? Math.floor(nowMs * 10) : 0;
      const scaleX = actor.model.scale?.x ?? actor.baseScale ?? 1;
      const scaleY = actor.model.scale?.y ?? actor.baseScale ?? 1;
      return [
        actor.characterId,
        actor.placeholder === true ? 1 : 0,
        actor.model.visible === false ? 0 : 1,
        actor.model.x,
        actor.model.y,
        scaleX,
        scaleY,
        actor.model.rotation ?? 0,
        actor.fadeAlpha,
        actor.model.alpha,
        actor.alpha ?? 1,
        actor.brightness ?? 1,
        actor.lipSyncMode,
        actor.mouthActive === true ? 1 : 0,
        blink,
        breathing,
        mouth,
        actor.lastMotionCue ? `${actor.lastMotionCue.group}:${actor.lastMotionCue.index}` : '',
        actor.lastExpressionName ?? '',
        animTick,
      ];
    });
    const prefabs = fx?.prefabs ?? [];
    const ambientAnimated = prefabs.some((p) =>
      /rain|snow|kira|sparkle|film_noise|reminiscence/i.test(p),
    );
    const storyBeat = this.story?.beats[this.beatIndex];
    const telop =
      storyBeat?.kind === 'telop'
        ? ['beat', storyBeat.id, this.beatElapsedMs()]
        : fx?.telop !== null && fx?.telop !== undefined && fx.telop.visible
          ? ['fx', fx.telop.text, fx.telop.progress]
          : null;
    return JSON.stringify({
      storyId: this.story?.id ?? '',
      beatIndex: this.beatIndex,
      background: this.currentBackgroundId,
      backgroundTarget: this.backgroundCrossfade?.bgId ?? '',
      backgroundCrossfade: this.backgroundCrossfade !== null ? this.bgNext.alpha : 1,
      bgNextVisible: this.bgNext.visible ?? true,
      mood: [this.moodRect?.tint ?? 0, this.moodRect?.alpha ?? 0],
      camera: cam
        ? [cam.x, cam.y, cam.zoom, cam.fieldRotation?.character?.y ?? 0, cam.shakeX, cam.shakeY]
        : null,
      layout: this.currentLayout.map((entry) => [
        entry.characterId,
        entry.x,
        entry.zIndex,
        entry.alpha,
        entry.brightness,
      ]),
      dialogue:
        this.dialogueAlpha > 0.004
          ? [this.dialogueTextKey, this.lastRenderedTypewriterChars, this.dialogueAlpha]
          : null,
      telop,
      emotionIcon: this.activeEmotion !== null ? Math.floor(nowMs) : null,
      ambientTick: ambientAnimated ? Math.floor(nowMs) : 0,
      effects: fx
        ? [
            fx.blackAlpha,
            fx.whiteAlpha,
            fx.flashbackAmount,
            fx.screenShake.x,
            fx.screenShake.y,
            fx.windowShake?.x ?? 0,
            fx.windowShake?.y ?? 0,
            fx.flashback === true ? 1 : 0,
            this.activePrefabsKey,
          ]
        : null,
      actors,
      finished: this.finished,
    });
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
    if (this.activeTabDisplaySource != null) {
      await this.activeTabDisplaySource.abort(reason ?? 'aborted').catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    if (this.activeTabDisplaySource != null) {
      void this.activeTabDisplaySource.stop();
      this.activeTabDisplaySource = null;
    }
    this.clearFadeComposites();
    if (this.fadeScratch !== null) {
      this.fadeScratch.removeChildren();
      this.fadeScratch.destroy({ children: false });
      this.fadeScratch = null;
    }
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

  /** Register precomputed 60 Hz lip-sync tracks keyed by `say` beat id. */
  setVoiceTracks(tracks: Record<string, LipSyncTrackData>): void {
    const next = new Map<string, LipSyncTrackData>();
    for (const [beatId, track] of Object.entries(tracks)) {
      if (track !== null && typeof track === 'object' && Array.isArray(track.values)) {
        next.set(beatId, track);
      }
    }
    this.voiceTracks = next;
  }

  private setActorMouth(id: number, mode: LipSyncMode, value: number, active: boolean): void {
    this.live2d.setLipSync(id, mode, value, active);
    const actor = this.live2d.get(id);
    if (actor !== undefined) {
      actor.lipSyncMode = mode;
      actor.rms = value;
      actor.mouthActive = active;
    }
  }

  private clearInactiveMouths(activeIds?: ReadonlySet<number>): void {
    for (const actor of this.live2d.list()) {
      if (activeIds !== undefined && activeIds.has(actor.characterId)) continue;
      if (actor.mouthActive !== true) continue;
      actor.mouthActive = false;
      actor.rms = 0;
      this.live2d.setLipSync(actor.characterId, actor.lipSyncMode, 0, false);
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
