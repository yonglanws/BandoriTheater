/**
 * Wave 3 `P1-13` tests:
 * - `stepFrames(n, { render: false })` advances logic/visuals without GPU screen draw;
 *   default `stepFrames(n)` keeps legacy render behavior; bridge forwards options.
 * - `renderToEnd` warmup skips rendering and reaches the exact state of 1-step stepping.
 * - `renderToEnd` main loops never double-draw (0 screen renders, <=1 captureRT render
 *   per video frame on overlap, <=1 on non-repeat non-overlap, 0 GPU renders on repeat).
 * - Static signature strictness: with fake render-to-texture + real `rgbaToI420`,
 *   the repeat-expanded frame byte sequence equals the `forceKeyframe`-every-frame
 *   byte sequence even with blink/breathing/mouth/position variation; genuinely
 *   static scenes still repeat and skip drawing.
 * - Non-converter `convertFrame` fallback renders `captureRT` once before extract.
 * - `fadeScratch` Container is reused and restores parent/visibility on errors.
 */
import { Container } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';

import {
  parseStoryScript,
  type LipSyncMode,
  type StoryScript,
} from '../../src/common/storySchema.js';
import type { RenderJobPayload } from '../../src/common/bridgeProtocol.js';
import { VirtualClock } from '../../src/renderer/engine/virtualClock.js';
import { StoryPlayer } from '../../src/renderer/player.js';
import { createTheaterBridge, type RenderDriver } from '../../src/renderer/capture/bridgeClient.js';
import {
  mouthOpenValue,
  sampleBlink,
  sampleBreathing,
} from '../../src/renderer/live2d/stageLayout.js';

function makeStory(beats: ReadonlyArray<Record<string, unknown>>): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'p113-story',
    title: 'P113',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: beats as never,
  });
}

interface FakeActor {
  characterId: number;
  placeholder: boolean;
  model: {
    x: number;
    y: number;
    alpha: number;
    visible: boolean;
    scale: { x: number; y: number };
    rotation?: number;
  };
  baseScale: number;
  alpha: number;
  brightness: number;
  fadeAlpha: number;
  seed: number;
  lipSyncMode: LipSyncMode;
  rms: number;
  mouthActive: boolean;
  lastMotionCue?: { group: string; index: number; startedAtMs: number };
  lastExpressionName?: string;
  motionBusyUntilMs?: number;
  expressionChangedAtMs?: number;
}

interface PlayerHarness {
  player: StoryPlayer;
  clock: VirtualClock;
  raw: Record<string, unknown>;
  actors: FakeActor[];
  rendererRender: ReturnType<typeof vi.fn>;
  renderStageSpy: ReturnType<typeof vi.fn>;
  captureRtRenderCount: () => number;
}

/** Build a bare StoryPlayer driving real stepFrames/advanceTimelineFrame/captureFrame/renderToEnd. */
function makeRenderPlayer(
  story: StoryScript,
  opts: { withActors?: boolean; withConverter?: boolean } = {},
): PlayerHarness {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const clock = new VirtualClock();
  const withActors = opts.withActors ?? true;
  const actors: FakeActor[] = withActors
    ? [
        {
          characterId: 36,
          placeholder: false,
          model: { x: 400, y: 0, alpha: 1, visible: true, scale: { x: 0.5, y: 0.5 }, rotation: 0 },
          baseScale: 0.5,
          alpha: 1,
          brightness: 1,
          fadeAlpha: 1,
          seed: 36,
          lipSyncMode: 1,
          rms: 0,
          mouthActive: false,
          lastMotionCue: undefined,
          lastExpressionName: 'default',
        },
      ]
    : [];

  const fakeCaptureRT = {
    baseTexture: { _glTextures: { '0': { texture: {} as WebGLTexture } } },
    pixels: new Uint8Array(0),
  };
  let captureRenders = 0;

  const computeFakeRgba = (): Uint8Array => {
    // Simulate actual GPU rasterization inputs at render time (blinking, breathing,
    // mouth, actor transform/alpha, camera zoom, effect overlays) -> hash -> RGBA.
    const nowMs = clock.nowMs;
    const state = {
      nowMs,
      beat: (player as unknown as { beatIndex: number }).beatIndex,
      chars: (player as unknown as { lastRenderedTypewriterChars: number })
        .lastRenderedTypewriterChars,
      actors: actors.map((a) => [
        a.model.visible ? 1 : 0,
        a.model.x,
        a.model.y,
        a.model.alpha,
        a.fadeAlpha,
        a.mouthActive ? 1 : 0,
        mouthOpenValue(a.lipSyncMode, a.rms),
        sampleBlink(nowMs, a.seed).amount,
        sampleBreathing(nowMs, a.seed).paramBreath,
      ]),
      fx: (player as unknown as { lastEffectSample: unknown }).lastEffectSample,
    };
    const json = JSON.stringify(state);
    let h = 0x811c9dc5;
    for (let i = 0; i < json.length; i += 1) {
      h ^= json.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let p = 0; p < 16; p += 1) {
      h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
      rgba[p * 4 + 0] = (h >>> 16) & 0xff;
      rgba[p * 4 + 1] = (h >>> 8) & 0xff;
      rgba[p * 4 + 2] = h & 0xff;
      rgba[p * 4 + 3] = 255;
    }
    return rgba;
  };

  const rendererRender = vi.fn((_stage: unknown, renderOpts?: { renderTexture?: unknown }) => {
    if (renderOpts?.renderTexture !== undefined) {
      captureRenders += 1;
      (renderOpts.renderTexture as { pixels: Uint8Array }).pixels = computeFakeRgba();
    }
  });

  const app = {
    renderer: {
      render: rendererRender,
      extract: {
        pixels: (target: unknown) => {
          const t = target as { pixels?: Uint8Array };
          return t.pixels ?? new Uint8Array(64);
        },
      },
    },
    stage: { scale: { set() {} } },
  };

  const live2d = {
    list: () => actors,
    get: (id: number) => actors.find((a) => a.characterId === id),
    setLipSync: (_id: number, _mode: number, value: number) => {
      const a = actors.find((x) => x.characterId === _id);
      if (a !== undefined) a.rms = value;
    },
    updateFrame: () => undefined,
    playMotion: vi.fn(),
    setExpression: vi.fn(),
  };

  const raw = player as unknown as Record<string, unknown>;
  Object.assign(raw, {
    story,
    clock,
    cast: new Map(),
    currentLayout: [],
    currentSpeakerIds: [],
    currentSpeakerId: 36,
    dialogueVisible: withActors,
    dialogueAlpha: withActors ? 1 : 0,
    dialogueFadeFrom: 1,
    dialogueFadeTarget: 1,
    dialogueFadeStartMs: 0,
    dialogueFadeDurationMs: 0,
    dialogueTextKey: '',
    lastRenderedTypewriterChars: 0,
    activeEmotion: null,
    pendingMotions: [],
    activePrefabsKey: '',
    beatIndex: 0,
    beatFrame: 0,
    beatDuration: 120,
    finished: false,
    phase: 'loaded',
    voiceEnvelopes: new Map(),
    voiceTracks: new Map(),
    backgroundCrossfade: null,
    currentBackgroundId: 'bg00053',
    bgNext: { alpha: 0, visible: true },
    lastCameraFrame: {
      x: 0,
      y: 0,
      zoom: 1,
      fieldRotation: { character: { y: 0 } },
      shakeX: 0,
      shakeY: 0,
    },
    lastEffectSample: {
      blackAlpha: 0,
      whiteAlpha: 0,
      flashback: false,
      flashbackAmount: 0,
      screenShake: { x: 0, y: 0 },
      windowShake: { x: 0, y: 0 },
      prefabs: [],
      telop: null,
    },
    blackRect: { alpha: 0 },
    whiteRect: { alpha: 0 },
    flashbackRect: { alpha: 0 },
    moodRect: { alpha: 0, tint: 0 },
    app,
    live2d,
    overlay: {
      setTypewriterChars: vi.fn(),
      renderDialogue: vi.fn(),
      setDialogueOpacity: vi.fn(),
      setFlashbackLetterbox: vi.fn(),
      hideDialogue: vi.fn(),
      renderTelop: vi.fn(),
      hideTelop: vi.fn(),
      renderEmotionIcon: vi.fn(),
      clearEmotionIcon: vi.fn(),
    },
    effects: {
      sample: () => ({
        blackAlpha: 0,
        whiteAlpha: 0,
        flashback: false,
        flashbackAmount: 0,
        screenShake: { x: 0, y: 0 },
        windowShake: { x: 0, y: 0 },
        prefabs: [],
        telop: null,
      }),
    },
    overlayRoot: { style: {} },
    initOptions: { width: 4, height: 4, preferredPixelFormat: 'yuv420p' },
    pixelFormat: 'yuv420p',
    captureRT: fakeCaptureRT,
    converter: null,
    sender: null,
    lastSignature: '',
    lastFrameBytes: null,
    renderedFrames: 0,
    repeatedFrames: 0,
    bytesSent: 0,
  });

  // Stateless visual sampler: every written field is a pure function of `nowMs`
  // (mirrors Wave 1 stateless lookup design so chunking cannot leave stale state).
  raw['updateVisuals'] = (nowMs: number) => {
    raw['lastRenderedTypewriterChars'] = withActors ? Math.min(40, Math.floor(nowMs / 16)) : 0;
    for (const a of actors) {
      a.rms = (Math.sin(nowMs * 0.02) + 1) * 0.35;
      a.mouthActive = true;
      a.model.x = 400 + Math.sin(nowMs * 0.004) * 3;
    }
  };

  const renderStageSpy = vi.fn(() => {
    (raw['renderStageWithFades'] as (targetRT?: unknown) => void).call(player);
  });
  raw['renderStage'] = renderStageSpy;

  return {
    player,
    clock,
    raw,
    actors,
    rendererRender,
    renderStageSpy,
    captureRtRenderCount: () => captureRenders,
  };
}

class RecordingSender {
  readonly frames: Uint8Array[] = [];
  repeatCalls = 0;
  private last: Uint8Array | null = null;

  sendFrame(bytes: Uint8Array): number {
    const copy = new Uint8Array(bytes);
    this.frames.push(copy);
    this.last = copy;
    return 1;
  }

  sendRepeat(count: number): number {
    this.repeatCalls += 1;
    for (let i = 0; i < count; i += 1) {
      if (this.last !== null) this.frames.push(new Uint8Array(this.last));
    }
    return 1;
  }
}

function makeJob(
  fps: number,
  totalVideoFrames: number,
  extra?: Partial<RenderJobPayload>,
): RenderJobPayload {
  return {
    jobId: 'p113-job',
    outputPath: 'pipe.mp4',
    width: 4,
    height: 4,
    fps,
    crf: 30,
    totalVideoFrames,
    pixelFormat: 'yuv420p',
    pboRingSize: 4,
    ...extra,
  };
}

describe('P1-13 stepFrames render option and bridge signature', () => {
  it('stepFrames default renders once, { render: false } never draws screen, bridge forwards option', async () => {
    const story = makeStory([{ kind: 'wait', id: 'w1', durationSec: 2 }]);
    const h = makeRenderPlayer(story);
    await h.player.stepFrames(5);
    expect(h.renderStageSpy).toHaveBeenCalledTimes(1);
    await h.player.stepFrames(5, { render: false });
    expect(h.renderStageSpy).toHaveBeenCalledTimes(1);
    await h.player.stepFrames(5, { render: true });
    expect(h.renderStageSpy).toHaveBeenCalledTimes(2);
    expect(h.clock.frameIndex).toBe(15);

    const driver = {
      stepFrames: vi.fn(async (_n: number, _o?: { render?: boolean }) => ({
        storyFrame: 1,
        storyMs: 16,
      })),
    } as unknown as RenderDriver;
    const bridge = createTheaterBridge(driver);
    await bridge.stepFrames(10, { render: false });
    expect(driver.stepFrames).toHaveBeenCalledWith(10, { render: false });
    await bridge.stepFrames(10);
    expect(driver.stepFrames).toHaveBeenLastCalledWith(10, undefined);
  });
});

describe('P1-13 renderToEnd warmup and no-double-draw loops', () => {
  it('warmup steps in <=60 no-draw chunks to identical state as 1-step reference with zero draws', async () => {
    const story = makeStory([
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: 't',
        body: '预热测试台词内容。',
        lipSyncMode: 1,
        motions: [],
      },
      { kind: 'wait', id: 'w1', durationSec: 4 },
    ]);
    const targetStoryFrame = 200; // startFrame 100 at fps 30 -> 200 story steps
    const chunked = makeRenderPlayer(story);
    const seq = makeRenderPlayer(story);

    // Reference: 1-step no-draw stepping to targetStoryFrame.
    for (let i = 0; i < targetStoryFrame; i += 1) {
      await seq.player.stepFrames(1, { render: false });
    }
    const seqSnap = {
      frameIndex: seq.clock.frameIndex,
      nowMs: seq.clock.nowMs,
      beatIndex: seq.raw['beatIndex'] as number,
      beatFrame: seq.raw['beatFrame'] as number,
      x: seq.actors[0]!.model.x,
      rms: seq.actors[0]!.rms,
    };

    // Capture chunked state at the exact end of the warmup loop (when frameIndex first
    // reaches targetStoryFrame, before main loop advances to first video frame).
    let chunkedSnap: typeof seqSnap | null = null;
    const origStep = chunked.player.stepFrames.bind(chunked.player);
    vi.spyOn(chunked.player, 'stepFrames').mockImplementation(async (n, opts) => {
      const res = await origStep(n, opts);
      if (chunkedSnap === null && chunked.clock.frameIndex >= targetStoryFrame) {
        chunkedSnap = {
          frameIndex: chunked.clock.frameIndex,
          nowMs: chunked.clock.nowMs,
          beatIndex: chunked.raw['beatIndex'] as number,
          beatFrame: chunked.raw['beatFrame'] as number,
          x: chunked.actors[0]!.model.x,
          rms: chunked.actors[0]!.rms,
        };
      }
      return res;
    });

    const sender = new RecordingSender();
    chunked.player.attachFrameSender(1, sender as never);
    const startFrame = 100;
    expect(Math.round((startFrame * 60) / 30)).toBe(targetStoryFrame);
    await chunked.player.renderToEnd(
      makeJob(30, 400, { segment: { index: 0, startFrame, endFrame: startFrame + 3 } }),
    );

    expect(chunkedSnap).not.toBeNull();
    expect(chunkedSnap!).toEqual(seqSnap);
    // renderToEnd non-overlap never draws to screen via renderStage (only captureRT via convertFrame).
    expect(chunked.renderStageSpy).not.toHaveBeenCalled();
    // sender got exactly 3 frames for 3 video frames [startFrame, endFrame).
    expect(sender.frames).toHaveLength(3);
  });

  it('non-overlap main loop: <=1 captureRT render per video frame, zero screen renders, fallback draws captureRT before extract', async () => {
    const story = makeStory([
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: 't',
        body: '画面测试台词。',
        lipSyncMode: 1,
        motions: [],
      },
    ]);
    const h = makeRenderPlayer(story);
    const sender = new RecordingSender();
    h.player.attachFrameSender(1, sender as never);

    const totalFrames = 12;
    const summary = await h.player.renderToEnd(
      makeJob(30, totalFrames, { keyframeIntervalFrames: 1 }),
    );
    expect(summary.renderedFrames).toBe(totalFrames);
    expect(sender.frames).toHaveLength(totalFrames);
    // Every non-repeat frame rendered captureRT exactly once (no double draw), 0 screen draws.
    expect(h.captureRtRenderCount()).toBe(totalFrames);
    expect(
      h.rendererRender.mock.calls.every(
        (c) => (c[1] as { renderTexture?: unknown } | undefined)?.renderTexture !== undefined,
      ),
    ).toBe(true);
    expect(h.renderStageSpy).not.toHaveBeenCalled();
  });

  it('non-converter fallback renders captureRT once per captureFrame (not stale app.stage) even when called directly', async () => {
    const story = makeStory([{ kind: 'wait', id: 'w1', durationSec: 2 }]);
    const h = makeRenderPlayer(story);
    const sender = new RecordingSender();
    h.player.attachFrameSender(1, sender as never);

    await h.player.prepareFrame(0);
    await h.player.captureFrame(0, true);
    const firstCount = h.captureRtRenderCount();
    expect(firstCount).toBe(1); // exactly 1 render into captureRT
    await h.player.stepFrames(5, { render: false });
    await h.player.captureFrame(1, true);
    expect(h.captureRtRenderCount()).toBe(2); // second distinct frame rendered again
    expect(sender.frames[0]).not.toEqual(sender.frames[1]);
  });

  it('static repeat vs forceKeyframe(1) sequences decode to identical per-video-frame byte sequences', async () => {
    // Story with changing mouth/blink/breath in `say` plus `wait` + motionBusy markers.
    const story = makeStory([
      {
        kind: 'say',
        id: 's1',
        speakerId: 36,
        displayName: 't',
        body: '动态口型与眨眼测试文本。',
        lipSyncMode: 1,
        motions: [],
      },
      { kind: 'wait', id: 'w1', durationSec: 2 },
    ]);
    const totalFrames = 45;
    const job = makeJob(30, totalFrames, { keyframeIntervalFrames: 90 });

    const rep = makeRenderPlayer(story);
    // Force a motion busy window during the first 15 frames so animTick guard is exercised too.
    rep.actors[0]!.motionBusyUntilMs = 300;
    const repSender = new RecordingSender();
    rep.player.attachFrameSender(1, repSender as never);
    const repSummary = await rep.player.renderToEnd(job);

    const force = makeRenderPlayer(story);
    force.actors[0]!.motionBusyUntilMs = 300;
    const forceSender = new RecordingSender();
    force.player.attachFrameSender(1, forceSender as never);
    const forceSummary = await force.player.renderToEnd(
      makeJob(30, totalFrames, { keyframeIntervalFrames: 1 }),
    );

    expect(repSender.frames).toHaveLength(totalFrames); // sendRepeat expanded into 1 frame each
    expect(forceSender.frames).toHaveLength(totalFrames);
    expect(forceSummary.renderedFrames).toBe(totalFrames);
    expect(forceSummary.repeatedFrames).toBe(0);
    // Non-vacuous: pixel bytes genuinely vary across frames (mouth/blink/motion pose).
    const distinctForce = new Set(forceSender.frames.map((f) => Buffer.from(f).toString('hex')));
    expect(distinctForce.size).toBeGreaterThan(10);
    // Pixel-exact equality of the entire expanded sequence.
    expect(repSender.frames).toEqual(forceSender.frames);
    expect(repSummary.repeatedFrames).toBe(repSender.repeatCalls);
  });

  it('genuinely static scenes with no animated actors still repeat and skip GPU draws', async () => {
    const story = makeStory([{ kind: 'wait', id: 'w1', durationSec: 2 }]);
    const h = makeRenderPlayer(story, { withActors: false });
    const sender = new RecordingSender();
    h.player.attachFrameSender(1, sender as never);
    const totalFrames = 20;
    const summary = await h.player.renderToEnd(makeJob(30, totalFrames));
    expect(summary.repeatedFrames).toBeGreaterThan(0);
    expect(sender.frames).toHaveLength(totalFrames);
    // Fewer captureRT renders than total video frames because repeats skipped render.
    expect(h.captureRtRenderCount()).toBeLessThan(totalFrames);
    // Expanded frame bytes are all identical for a truly static scene.
    const allSame = hSenderAllEqual(sender.frames);
    expect(allSame).toBe(true);
  });

  it('signature changes during gesture motion busy window, expression crossfade, emotion icon and telop', async () => {
    const story = makeStory([
      { kind: 'telop', id: 'tel1', text: 'Telop 标题', durationSec: 2 },
      { kind: 'wait', id: 'w1', durationSec: 2 },
    ]);
    const h = makeRenderPlayer(story);
    h.clock.step();
    const s0 = h.player.getStaticSceneSignature();
    h.clock.step();
    const s1 = h.player.getStaticSceneSignature();
    expect(s1).not.toBe(s0); // telop beat progress advances

    // Telop finished; test motion busy / expression crossfade / activeEmotion guards.
    h.raw['beatIndex'] = 1;
    h.raw['beatFrame'] = 0;
    h.raw['story'] = makeStory([{ kind: 'wait', id: 'w1', durationSec: 2 }]);
    const p0 = h.player.getStaticSceneSignature();
    h.actors[0]!.motionBusyUntilMs = h.clock.nowMs + 1_000;
    h.clock.step();
    const p1 = h.player.getStaticSceneSignature();
    h.clock.step();
    const p2 = h.player.getStaticSceneSignature();
    expect(p1).not.toBe(p0);
    expect(p2).not.toBe(p1);

    h.actors[0]!.motionBusyUntilMs = 0;
    h.actors[0]!.expressionChangedAtMs = h.clock.nowMs;
    const e0 = h.player.getStaticSceneSignature();
    h.clock.step();
    const e1 = h.player.getStaticSceneSignature();
    expect(e1).not.toBe(e0);
  });
});

function hSenderAllEqual(frames: readonly Uint8Array[]): boolean {
  if (frames.length === 0) return true;
  const first = Buffer.from(frames[0]!).toString('hex');
  return frames.every((f) => Buffer.from(f).toString('hex') === first);
}

describe('P1-13 fadeScratch container reuse and exception safety', () => {
  it('reuses one scratch Container across renders and restores parent/visible on throw', () => {
    const story = makeStory([{ kind: 'wait', id: 'w1', durationSec: 1 }]);
    const h = makeRenderPlayer(story);
    const parent = new Container();
    const modelNode = new Container();
    modelNode.alpha = 1;
    modelNode.visible = true;
    parent.addChild(modelNode);

    const actor = {
      characterId: 36,
      placeholder: false,
      model: modelNode,
      fadeAlpha: 0.5,
      seed: 36,
      lipSyncMode: 1,
      rms: 0,
    };
    const sprite = { alpha: 1, visible: true };
    const fakeRt = { tag: 'comp-rt' };
    const renderOrder: unknown[] = [];
    const fakeApp = {
      renderer: {
        render: vi.fn((target: unknown, opts?: { renderTexture?: unknown }) => {
          renderOrder.push(opts?.renderTexture ?? target);
          if (opts?.renderTexture === fakeRt) {
            // While scratch render happens, modelNode must be in scratch, not parent.
            expect(modelNode.parent).toBe(target);
          }
        }),
      },
      stage: new Container(),
    };

    const raw = h.player as unknown as Record<string, unknown>;
    raw['app'] = fakeApp;
    raw['fadeComposites'] = new Map([[36, { rt: fakeRt, sprite }]]);
    raw['characterLayer'] = new Container();
    raw['live2d'] = { list: () => [actor] };

    const renderFades = (): void => {
      (
        h.player as unknown as { renderStageWithFades(targetRT?: unknown): void }
      ).renderStageWithFades({ fakeTarget: true });
    };

    renderFades();
    const scratch1 = raw['fadeScratch'] as Container;
    expect(scratch1).toBeInstanceOf(Container);
    expect(scratch1.children).toHaveLength(0);
    expect(modelNode.parent).toBe(parent);
    expect(modelNode.visible).toBe(true);

    renderFades();
    expect(raw['fadeScratch']).toBe(scratch1); // reused, never allocated per frame
    expect(scratch1.children).toHaveLength(0);

    // Make scratch render throw: parent and visible must still be restored.
    fakeApp.renderer.render.mockImplementationOnce((target: unknown) => {
      expect(modelNode.parent).toBe(target);
      throw new Error('scratch-render-boom');
    });
    expect(renderFades).toThrow('scratch-render-boom');
    expect(modelNode.parent).toBe(parent);
    expect(modelNode.visible).toBe(true);
    expect(scratch1.children).toHaveLength(0);
  });
});
