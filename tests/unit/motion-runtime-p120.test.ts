/**
 * Wave 2 P1-20 motion runtime tests:
 * `lastMotionCue` windowed (group,index) dedup, non-preemptive write on success only,
 * token-guarded async resolution, configurable `speed` time scaling, and
 * StoryPlayer delayed queue retention / same-frame merge / entrance `idle01`.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  parseStoryScript,
  type LayoutBeat,
  type SayBeat,
  type StoryBeat,
  type StoryScript,
} from '../../src/common/storySchema.js';
import { VirtualClock } from '../../src/renderer/engine/virtualClock.js';
import {
  DEFAULT_MOTION_SPEED,
  Live2dStageRuntime,
  scaleMotionElapsedMs,
  type Live2dActorState,
  type MotionRuntimeEvent,
  type StageModelNode,
} from '../../src/renderer/live2d/live2dRuntime.js';
import { slotX } from '../../src/renderer/live2d/stageLayout.js';
import { StoryPlayer } from '../../src/renderer/player.js';

function makeDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function makeActorModel(opts: {
  mm?: unknown;
  motionFn?: (group: string, index?: number, priority?: number) => unknown;
}): StageModelNode {
  return {
    visible: true,
    x: 0,
    y: 0,
    alpha: 1,
    scale: { x: 1, y: 1, set() {} },
    motion: opts.motionFn,
    internalModel: opts.mm !== undefined ? { motionManager: opts.mm } : undefined,
  } as unknown as StageModelNode;
}

function makeActorState(characterId: number, model: StageModelNode): Live2dActorState {
  return {
    characterId,
    model,
    runtime: 'cubism2',
    placeholder: false,
    seed: characterId * 7,
    lipSyncMode: 1,
    rms: 0,
    mouthActive: false,
    baseX: 0,
    baseY: 0,
    baseScale: 1,
    alpha: 1,
    brightness: 1,
    fadeAlpha: 1,
    fadeFrom: 1,
    fadeTarget: 1,
    fadeStartMs: 0,
    fadeDurationMs: 0,
  };
}

function injectActor(runtime: Live2dStageRuntime, actor: Live2dActorState): void {
  (runtime as unknown as { actors: Map<number, Live2dActorState> }).actors.set(
    actor.characterId,
    actor,
  );
}

interface InternalMmTestView {
  motionGroups: Record<string, Array<Record<string, unknown> | null | undefined>>;
  state: { start: (m: unknown, g: string, i: number, p: number) => boolean };
  _startMotion?: (m: unknown) => unknown;
  playing?: boolean;
  groups?: { idle?: string };
  queueManager?: { startMotion?: (m: unknown) => unknown };
  createMotion?: (data: ArrayBuffer, group: string, def: unknown) => MotionHookView;
}

interface MotionHookView {
  getDurationMSec?: () => number;
  setFadeIn?: (ms: number) => void;
  setFadeOut?: (ms: number) => void;
  setLoop?: (loop: boolean) => void;
  updateParamExe?: (model: unknown, timeMSec: number, weight: number, entry: unknown) => void;
}

describe('P1-20 Live2dStageRuntime lastMotionCue dedup window & virtual clock', () => {
  it('allows same (group,index) after 10s, blocks repeat within 100ms, and allows different index', () => {
    const runtime = new Live2dStageRuntime();
    const motions = [
      { getDurationMSec: () => 4000 },
      { getDurationMSec: () => 4000 },
      { getDurationMSec: () => 4000 },
      { getDurationMSec: () => 4000 },
    ];
    const startSpy = vi.fn(() => true);
    const startMotionSpy = vi.fn(() => 1);
    const mm: InternalMmTestView = {
      motionGroups: { nf: motions },
      state: { start: startSpy },
      _startMotion: startMotionSpy,
    };
    const model = makeActorModel({ mm });
    const actor = makeActorState(36, model);
    injectActor(runtime, actor);

    runtime.setVirtualTimeMs(0);
    runtime.playMotion(36, 'nf', 2, false);
    expect(startMotionSpy).toHaveBeenCalledTimes(1);
    expect(actor.lastMotionCue).toEqual({ group: 'nf', index: 2, startedAtMs: 0 });

    // Repeat within 100ms suppressed.
    runtime.setVirtualTimeMs(100);
    runtime.playMotion(36, 'nf', 2, false);
    expect(startMotionSpy).toHaveBeenCalledTimes(1);

    // Different index in same group NOT blocked.
    runtime.setVirtualTimeMs(120);
    runtime.playMotion(36, 'nf', 3, false);
    expect(startMotionSpy).toHaveBeenCalledTimes(2);
    expect(actor.lastMotionCue?.index).toBe(3);

    // Same (group,index) 10s later via updateFrame clock advances and replays.
    runtime.updateFrame(10_000);
    runtime.playMotion(36, 'nf', 3, false);
    expect(startMotionSpy).toHaveBeenCalledTimes(3);
    expect(actor.lastMotionCue?.startedAtMs).toBe(10_000);

    // Explicit force bypasses window even 10ms later.
    runtime.playMotion(36, 'nf', 3, true);
    expect(startMotionSpy).toHaveBeenCalledTimes(4);
  });

  it('uses clipDurationMs when shorter than 2500ms to bound the dedup window', () => {
    const runtime = new Live2dStageRuntime();
    const mm = {
      groups: {},
      state: { start: () => true },
      queueManager: { startMotion: () => 1 },
      createMotion: (_data: ArrayBuffer, _group: string, _def: unknown) => ({
        getDurationMSec: () => 800,
        setFadeIn: () => undefined,
        setFadeOut: () => undefined,
        setLoop: () => undefined,
        updateParamExe: () => undefined,
      }),
      motionGroups: {} as Record<string, Array<MotionHookView>>,
    };
    runtime.attachMotionManagerHooks(mm as never, 36);
    const m0 = mm.createMotion(new ArrayBuffer(8), 'short', 0);
    mm.motionGroups['short'] = [m0];
    const startMotion = vi.spyOn(mm.queueManager, 'startMotion');

    const model = makeActorModel({ mm });
    injectActor(runtime, makeActorState(36, model));

    runtime.setVirtualTimeMs(0);
    runtime.playMotion(36, 'short', 0, false);
    expect(startMotion).toHaveBeenCalledTimes(1);

    // Window = min(2500, 800) = 800 ms -> at 500ms blocked, at 900ms allowed.
    runtime.setVirtualTimeMs(500);
    runtime.playMotion(36, 'short', 0, false);
    expect(startMotion).toHaveBeenCalledTimes(1);
    runtime.setVirtualTimeMs(900);
    runtime.playMotion(36, 'short', 0, false);
    expect(startMotion).toHaveBeenCalledTimes(2);
  });

  it('clears lastMotionCue on fade-out completion', () => {
    const runtime = new Live2dStageRuntime();
    const model = makeActorModel({});
    model.x = 0;
    model.y = 0;
    model.scale = { x: 1, y: 1, set() {} };
    const actor = makeActorState(36, model);
    actor.fadeDurationMs = 100;
    actor.fadeStartMs = 0;
    actor.fadeFrom = 1;
    actor.fadeTarget = 0;
    actor.fadeAlpha = 1;
    actor.lastMotionCue = { group: 'nf', index: 1, startedAtMs: 0 };
    injectActor(runtime, actor);

    runtime.updateFrame(50);
    expect(actor.lastMotionCue).toBeDefined();
    runtime.updateFrame(150);
    expect(actor.model.visible).toBe(false);
    expect(actor.lastMotionCue).toBeUndefined();
  });
});

describe('P1-20 playMotion failure honesty, retry and token guard', () => {
  it('never writes lastMotionCue on rejected model.motion(), emits failure once and retries next time', async () => {
    const motionEvents: MotionRuntimeEvent[] = [];
    const warnings: string[] = [];
    const runtime = new Live2dStageRuntime({
      onMotionEvent: (e) => motionEvents.push(e),
      onWarning: (w) => warnings.push(w),
    });
    const motionFn = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(new Error('mtn 404 missing')))
      .mockImplementationOnce(() => Promise.resolve(true));
    const model = makeActorModel({ motionFn });
    const actor = makeActorState(36, model);
    injectActor(runtime, actor);

    runtime.setVirtualTimeMs(500);
    runtime.playMotion(36, 'wave', 0, false);
    await flushAsync();

    expect(actor.lastMotionCue).toBeUndefined(); // NOT pre-written!
    expect(motionEvents).toHaveLength(1);
    expect(motionEvents[0]!.type).toBe('motion-load-failed');
    expect(warnings).toHaveLength(1);

    // Retry non-force immediately (within what would be the window): NOT blocked.
    runtime.setVirtualTimeMs(550);
    runtime.playMotion(36, 'wave', 0, false);
    await flushAsync();

    expect(motionFn).toHaveBeenCalledTimes(2);
    expect(actor.lastMotionCue).toEqual({ group: 'wave', index: 0, startedAtMs: 550 });
    expect(motionEvents).toHaveLength(1); // no extra failure on success
  });

  it('handles synchronous throw from model.motion() without dirtying lastMotionCue', () => {
    const events: MotionRuntimeEvent[] = [];
    const runtime = new Live2dStageRuntime({ onMotionEvent: (e) => events.push(e) });
    const model = makeActorModel({
      motionFn: () => {
        throw new Error('sync boom');
      },
    });
    const actor = makeActorState(36, model);
    injectActor(runtime, actor);

    runtime.playMotion(36, 'bad', 0, false);
    expect(actor.lastMotionCue).toBeUndefined();
    expect(events).toHaveLength(1);
  });

  it('prevents a late older async resolve from overwriting a newer lastMotionCue', async () => {
    const dOld = makeDeferred<boolean>();
    const dNew = makeDeferred<boolean>();
    const motionFn = vi
      .fn()
      .mockImplementationOnce(() => dOld.promise)
      .mockImplementationOnce(() => dNew.promise);
    const runtime = new Live2dStageRuntime();
    const model = makeActorModel({ motionFn });
    const actor = makeActorState(36, model);
    injectActor(runtime, actor);

    runtime.setVirtualTimeMs(100);
    runtime.playMotion(36, 'oldMotion', 0, true);
    runtime.setVirtualTimeMs(200);
    runtime.playMotion(36, 'newMotion', 0, true);

    dNew.resolve(true);
    await flushAsync();
    expect(actor.lastMotionCue?.group).toBe('newMotion');

    // Old request resolves LATE -> token is stale -> must NOT overwrite 'newMotion'.
    runtime.setVirtualTimeMs(300);
    dOld.resolve(true);
    await flushAsync();
    expect(actor.lastMotionCue?.group).toBe('newMotion');
    expect(actor.lastMotionCue?.startedAtMs).toBe(200);
  });
});

describe('P1-20 motion speed parameter scaling (default 0.78 preserved)', () => {
  it('keeps DEFAULT_MOTION_SPEED at 0.78 and applies explicit speed per motion', () => {
    expect(DEFAULT_MOTION_SPEED).toBe(0.78);
    expect(scaleMotionElapsedMs(1000)).toBeCloseTo(780, 6);
    expect(scaleMotionElapsedMs(1000, 0.5)).toBeCloseTo(500, 6);

    const runtime = new Live2dStageRuntime();
    const execSpy = vi.fn();
    const rawMotions: MotionHookView[] = [];
    const mm = {
      groups: {} as { idle?: string },
      state: { start: () => true },
      queueManager: { startMotion: () => 1 },
      createMotion: (_data: ArrayBuffer, _group: string, _def: unknown) => {
        const m: MotionHookView = {
          getDurationMSec: () => 4000,
          setFadeIn: () => undefined,
          setFadeOut: () => undefined,
          setLoop: () => undefined,
          updateParamExe: (model, timeMSec, weight, entry) =>
            execSpy(model, timeMSec, weight, entry),
        };
        rawMotions.push(m);
        return m;
      },
      motionGroups: {} as Record<string, MotionHookView[]>,
    };
    runtime.attachMotionManagerHooks(mm as never, 36);

    // Create two non-idle wrapped motions via hooked createMotion.
    const m0 = mm.createMotion(new ArrayBuffer(8), 'wave', 0);
    const m1 = mm.createMotion(new ArrayBuffer(8), 'wave', 1);
    mm.motionGroups['wave'] = [m0, m1];

    const model = makeActorModel({ mm });
    injectActor(runtime, makeActorState(36, model));

    // Default speed path (playMotion index 0 without speed).
    runtime.playMotion(36, 'wave', 0, false, false);
    const entryA = {};
    m0.updateParamExe?.(null, 10_000, 1, entryA); // records start = 10_000
    m0.updateParamExe?.(null, 11_000, 1, entryA); // elapsed = 1000 -> 780 scaled
    expect(execSpy.mock.lastCall?.[1]).toBeCloseTo(10_780, 6);

    // Explicit speed=0.5 path (playMotion index 1 with speed=0.5).
    runtime.playMotion(36, 'wave', 1, false, false, 0.5);
    const entryB = {};
    m1.updateParamExe?.(null, 20_000, 1, entryB);
    m1.updateParamExe?.(null, 21_000, 1, entryB); // elapsed = 1000 -> 500 scaled
    expect(execSpy.mock.lastCall?.[1]).toBeCloseTo(20_500, 6);
  });
});

// ---------------------------------------------------------------------------
// StoryPlayer queue, same-frame merge, entrance idle fallback (bare prototype)
// ---------------------------------------------------------------------------

type BarePlayerApi = {
  startSayBeat(beat: SayBeat): void;
  startLayoutBeat(beat: LayoutBeat): void;
  finishBeat(beat: StoryBeat): void;
  updateVisuals(nowMs: number): void;
  getStaticSceneSignature(): string;
};

function buildStory(beats: ReadonlyArray<Record<string, unknown>>): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'p120-player',
    title: 'Motion Player',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [
      { characterId: 36, costumeType: '036_casual-2023', displayName: '灯' },
      { characterId: 37, costumeType: '037_casual-2023', displayName: '爱音' },
      { characterId: 38, costumeType: '038_casual-2023', displayName: '乐奈' },
    ],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats,
  });
}

function makeBarePlayer(story: StoryScript): {
  api: BarePlayerApi;
  raw: Record<string, unknown>;
  clock: VirtualClock;
  live2d: Record<string, ReturnType<typeof vi.fn>>;
  actors: Map<number, Record<string, unknown>>;
} {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const api = player as unknown as BarePlayerApi;
  const clock = new VirtualClock();

  const actors = new Map<number, Record<string, unknown>>();
  for (const id of [36, 37, 38]) {
    actors.set(id, {
      characterId: id,
      baseX: slotX(4, 0),
      model: { x: slotX(4, 0), y: 0, alpha: 1, visible: id === 36 },
      fadeAlpha: id === 36 ? 1 : 0,
      seed: id,
      lipSyncMode: 1,
      rms: 0,
      lastExpressionName: undefined,
    });
  }

  const fxSample = () => ({
    nowMs: clock.nowMs,
    blackAlpha: 0,
    whiteAlpha: 0,
    flashback: false,
    flashbackAmount: 0,
    screenShake: { active: false, x: 0, y: 0, strength: 0 },
    windowShake: { active: false, x: 0, y: 0, strength: 0 },
    backgroundChange: null,
    telop: null,
    prefabs: [] as string[],
    transitionClearCount: 0,
    transitionResetCount: 0,
    sceneOverlayResetCount: 0,
    active: [],
    blocking: false,
  });

  const noopGraphics = (): Record<string, unknown> => ({
    alpha: 0,
    clear() {},
    lineStyle() {},
    moveTo() {},
    lineTo() {},
    beginFill() {},
    drawCircle() {},
    drawPolygon() {},
    endFill() {},
  });

  const live2d: Record<string, ReturnType<typeof vi.fn>> = {
    list: vi.fn(() => [...actors.values()]),
    get: vi.fn((id: number) => actors.get(id)),
    applyLayout: vi.fn(),
    playMotion: vi.fn(),
    setExpression: vi.fn(),
    setLipSync: vi.fn(),
    updateFrame: vi.fn(),
    beginFadeIn: vi.fn(),
    beginFadeOut: vi.fn(),
  };
  const overlay: Record<string, ReturnType<typeof vi.fn>> = {
    renderDialogue: vi.fn(),
    setDialogueOpacity: vi.fn(),
    setTypewriterChars: vi.fn(),
    setFlashbackLetterbox: vi.fn(),
    hideDialogue: vi.fn(),
    renderTelop: vi.fn(),
    hideTelop: vi.fn(),
    renderEmotionIcon: vi.fn(),
    clearEmotionIcon: vi.fn(),
  };

  const raw = player as unknown as Record<string, unknown>;
  Object.assign(raw, {
    story,
    clock,
    cast: new Map(),
    currentLayout: [],
    currentSpeakerIds: [],
    currentSpeakerId: 0,
    dialogueVisible: false,
    dialogueAlpha: 0,
    dialogueFadeFrom: 0,
    dialogueFadeTarget: 0,
    dialogueFadeStartMs: 0,
    dialogueFadeDurationMs: 0,
    activeEmotion: null,
    pendingMotions: [],
    activePrefabsKey: '',
    beatIndex: 0,
    beatFrame: 0,
    beatDuration: 0,
    finished: false,
    phase: 'loaded',
    voiceEnvelopes: new Map(),
    backgroundCrossfade: null,
    currentBackgroundId: 'bg00053',
    bgNext: { alpha: 0 },
    lastCameraFrame: null,
    lastEffectSample: fxSample(),
    lastRenderedTypewriterChars: 0,
    dialogueTextKey: '',
    blackRect: noopGraphics(),
    whiteRect: noopGraphics(),
    flashbackRect: noopGraphics(),
    moodRect: noopGraphics(),
    ambientLayer: noopGraphics(),
    overlayRoot: { style: {} },
    overlay,
    live2d,
    effects: { sample: () => fxSample() },
    camera: {
      sample: () => ({ x: 0, y: 0, zoom: 1, fieldRotation: { character: { y: 0 } } }),
      execute: vi.fn(),
    },
    cameraRoot: { scale: { set() {} }, position: { set() {} } },
    applyCameraFrame: () => {},
    updateAmbientOverlays: () => {},
    updateBackgroundCrossfade: () => {},
  });

  return { api, raw, clock, live2d, actors };
}

function advanceClockTo(clock: VirtualClock, targetMs: number): void {
  while (clock.nowMs < targetMs - 0.5) clock.step();
}

describe('P1-20 StoryPlayer delayed cue retention, same-frame merge and entrance idle01', () => {
  it('keeps layoutType: 0 delayed motion (0.5s) alive across new say at 0.2s and fires on due frame', () => {
    const story = buildStory([
      {
        kind: 'layout',
        id: 'lay-m',
        layoutType: 0,
        characterId: 36,
        motionName: 'delayedWave',
        expressionName: '',
        delaySec: 0.5,
      },
      {
        kind: 'say',
        id: 'say-next',
        speakerId: 36,
        displayName: '灯',
        body: '新一句台词。',
        lipSyncMode: 1,
      },
    ]);
    const { api, raw, clock, live2d } = makeBarePlayer(story);
    const sayBeatObj = story.beats[1] as SayBeat;

    // t = 0: schedule delayed layoutType: 0 motion.
    api.startLayoutBeat(story.beats[0] as LayoutBeat);
    // Also leave an already-expired un-fired say leftover in queue.
    const pending = raw['pendingMotions'] as Array<Record<string, unknown>>;
    pending.push({
      triggerAtMs: clock.nowMs - 5,
      characterId: 36,
      motionName: 'expiredSayLeftover',
      expressionName: '',
      origin: 'say',
    });

    // Advance to ~0.2s and start new say -> must NOT wipe future delayed layout cue.
    advanceClockTo(clock, 200);
    api.startSayBeat(sayBeatObj);
    api.finishBeat(sayBeatObj); // finishing say must also not wipe future layout cue

    let delayedCalls = live2d['playMotion']!.mock.calls.filter((c) => c[1] === 'delayedWave');
    expect(delayedCalls).toHaveLength(0); // not fired early

    // Advance past due (~0.5s) and run updateVisuals -> fires once.
    advanceClockTo(clock, 560);
    api.updateVisuals(clock.nowMs);
    delayedCalls = live2d['playMotion']!.mock.calls.filter((c) => c[1] === 'delayedWave');
    expect(delayedCalls).toHaveLength(1);
    expect(delayedCalls[0]?.[3]).toBe(true); // force = true on dispatch

    // Expired leftover was pruned and never played.
    expect(live2d['playMotion']!.mock.calls.some((c) => c[1] === 'expiredSayLeftover')).toBe(false);
  });

  it('merges 3 same-frame due body motions into one chosen force start and keeps final expression', () => {
    const story = buildStory([
      { kind: 'say', id: 'say1', speakerId: 36, displayName: '灯', body: '测试。', lipSyncMode: 1 },
    ]);
    const { api, raw, clock, live2d } = makeBarePlayer(story);
    const now = clock.nowMs;
    raw['pendingMotions'] = [
      {
        triggerAtMs: now - 5,
        characterId: 36,
        motionName: 'bodyOne',
        expressionName: 'smile01',
        origin: 'say',
      },
      {
        triggerAtMs: now - 2,
        characterId: 36,
        motionName: 'bodyTwo',
        expressionName: 'serious01',
        origin: 'say',
      },
      {
        triggerAtMs: now,
        characterId: 36,
        motionName: 'bodyThree',
        expressionName: 'default',
        origin: 'say',
      },
    ];

    api.updateVisuals(now);

    const bodyCalls = live2d['playMotion']!.mock.calls.filter((c) =>
      ['bodyOne', 'bodyTwo', 'bodyThree'].includes(String(c[1])),
    );
    expect(bodyCalls).toHaveLength(1); // ONE body motion for character this frame
    expect(bodyCalls[0]?.[1]).toBe('bodyThree'); // last valid body cue selected
    expect(bodyCalls[0]?.[3]).toBe(true); // force = true

    // Expression independently applied (final non-default expression preserved, not lost).
    const exprCalls = live2d['setExpression']!.mock.calls.filter((c) =>
      ['smile01', 'serious01'].includes(String(c[1])),
    );
    expect(exprCalls).toHaveLength(1);
    expect(exprCalls[0]?.[1]).toBe('serious01');
  });

  it('plays idle01 once (force+instant) for fresh entrance without motion, not when motion provided', () => {
    const story = buildStory([
      {
        kind: 'layout',
        id: 'enter37',
        layoutType: 2,
        characterId: 37,
        sideFrom: 4,
        sideTo: 3,
      },
      {
        kind: 'layout',
        id: 'enter38withMotion',
        layoutType: 2,
        characterId: 38,
        sideFrom: 4,
        sideTo: 7,
        motionName: 'nnf03',
      },
    ]);
    const h = makeBarePlayer(story);
    h.api.startLayoutBeat(story.beats[0] as LayoutBeat);
    h.api.startLayoutBeat(story.beats[1] as LayoutBeat);

    const calls37 = h.live2d['playMotion']!.mock.calls.filter((c) => c[0] === 37);
    expect(calls37).toHaveLength(1);
    expect(calls37[0]?.[1]).toBe('idle01');
    expect(calls37[0]?.[3]).toBe(true); // force = true
    expect(calls37[0]?.[4]).toBe(true); // instant = true

    const calls38 = h.live2d['playMotion']!.mock.calls.filter((c) => c[0] === 38);
    expect(calls38).toHaveLength(1);
    expect(calls38[0]?.[1]).toBe('nnf03');
    expect(calls38.some((c) => c[1] === 'idle01')).toBe(false);
  });

  it('getStaticSceneSignature reflects lastMotionCue identity', () => {
    const story = buildStory([
      { kind: 'say', id: 'say1', speakerId: 36, displayName: '灯', body: '测试。', lipSyncMode: 1 },
    ]);
    const { api, actors } = makeBarePlayer(story);
    const sig0 = api.getStaticSceneSignature();
    actors.get(36)!['lastMotionCue'] = { group: 'nf', index: 2, startedAtMs: 120 };
    const sig1 = api.getStaticSceneSignature();
    expect(sig1).not.toBe(sig0);
    expect(sig1).toContain('nf:2');
  });
});
