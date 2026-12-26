import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { parseStoryScript, type SayBeat, type StoryScript } from '../../src/common/storySchema.js';
import {
  SAY_BASE_SEC,
  SAY_PER_CHAR_SEC,
  SAY_TYPEWRITER_MS_PER_CHAR,
  baseSayDurationSec,
  sayDurationFrames as commonSayDurationFrames,
  typewriterFullRevealMs,
} from '../../src/common/sayTiming.js';
import { storyMillis } from '../../src/common/timing.js';
import type { SegmentPlan } from '../../src/common/rustTypes.js';
import {
  PageCdpClient,
  computeRenderableSegments,
  runProcess,
  sanitizedSubprocessEnv,
  shouldUseSwiftShader,
} from '../../src/host/export/adapter.js';
import {
  createRustExporter,
  runRustCli,
  type RustExporter,
} from '../../src/host/export/rustExporter.js';
import {
  SegmentCoordinator,
  type SegmentPoolLike,
} from '../../src/host/export/segmentCoordinator.js';
import { VirtualClock } from '../../src/renderer/engine/virtualClock.js';
import { slotX } from '../../src/renderer/live2d/stageLayout.js';
import {
  StoryPlayer,
  sayDurationFrames as playerSayDurationFrames,
} from '../../src/renderer/player.js';
import { TIMINGS_MS, typewriterVisibleChars } from '../../src/renderer/theme/tokens.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CACHE_ROOT = path.join(REPO_ROOT, 'cache');
const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  await fs.mkdir(CACHE_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(CACHE_ROOT, `${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function buildStory(beats: ReadonlyArray<Record<string, unknown>>): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'export-player-hardening',
    title: 'Hardening',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats,
  });
}

function sayBeat(
  id: string,
  body: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'say',
    id,
    speakerId: 36,
    displayName: '灯',
    body,
    lipSyncMode: 1,
    closeWindow: false,
    motions: [],
    ...extra,
  };
}

describe('Shared say duration and typewriter synchronization', () => {
  it('keeps official cadence for short lines and covers full typewriter reveal for long lines', () => {
    expect(SAY_TYPEWRITER_MS_PER_CHAR).toBe(TIMINGS_MS.typewriterDefaultMsPerChar);
    expect(SAY_BASE_SEC).toBeLessThanOrEqual(0.5);
    expect(SAY_PER_CHAR_SEC).toBeLessThanOrEqual(0.065);

    expect(baseSayDurationSec('好')).toBeCloseTo(SAY_BASE_SEC + SAY_PER_CHAR_SEC, 8);

    for (const n of [1, 2, 5, 18, 30, 58, 64, 100, 200, 500]) {
      const body = '字'.repeat(n);
      const frames = playerSayDurationFrames({ body } as SayBeat);
      expect(frames).toBe(commonSayDurationFrames({ body }));
      // Last rendered story step of this say beat is beatDuration - 1 (60 Hz clock).
      const lastElapsedMs = storyMillis(frames - 1);
      expect(typewriterVisibleChars(n, lastElapsedMs, TIMINGS_MS.typewriterDefaultMsPerChar)).toBe(
        n,
      );
      if (n >= 2) {
        expect(typewriterFullRevealMs(n)).toBe((n - 1) * TIMINGS_MS.typewriterDefaultMsPerChar);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Bare StoryPlayer harness (prototype methods + stubbed Pixi/Live2D boundaries)
// ---------------------------------------------------------------------------

type PlayerTestApi = {
  startSayBeat(beat: SayBeat): void;
  setDialogueTargetVisible(visible: boolean, nowMs: number): void;
  refreshStageLayout(): void;
  updateVisuals(nowMs: number): void;
  enterBeat(index: number): void;
  getStaticSceneSignature(): string;
  stepFrames(storySteps: number): Promise<{ storyFrame: number; storyMs: number }>;
};

interface FakeActor {
  characterId: number;
  baseX: number;
  model: { x: number; y: number; alpha: number; visible: boolean };
  fadeAlpha: number;
  seed: number;
  lipSyncMode: number;
  rms: number;
  lastMotionCue?: { group: string; index: number; startedAtMs: number };
  lastExpressionName?: string;
}

function createBarePlayer(story: StoryScript): {
  api: PlayerTestApi;
  player: StoryPlayer;
  clock: VirtualClock;
  raw: Record<string, unknown>;
  overlay: Record<string, ReturnType<typeof vi.fn>>;
  live2d: Record<string, ReturnType<typeof vi.fn>>;
  actors: Map<number, FakeActor>;
  fxState: { prefabs: readonly string[] };
} {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const api = player as unknown as PlayerTestApi;
  const clock = new VirtualClock();
  const actors = new Map<number, FakeActor>();
  const actor36: FakeActor = {
    characterId: 36,
    baseX: slotX(4, 0),
    model: { x: slotX(4, 0), y: 0, alpha: 1, visible: true },
    fadeAlpha: 1,
    seed: 36,
    lipSyncMode: 1,
    rms: 0,
  };
  actors.set(36, actor36);

  const fxState: { prefabs: readonly string[] } = { prefabs: [] };
  const fxSample = (): Record<string, unknown> => ({
    nowMs: clock.nowMs,
    blackAlpha: 0,
    whiteAlpha: 0,
    flashback: false,
    flashbackAmount: 0,
    screenShake: { active: false, x: 0, y: 0, strength: 0 },
    windowShake: { active: false, x: 0, y: 0, strength: 0 },
    backgroundChange: null,
    telop: null,
    prefabs: fxState.prefabs,
    transitionClearCount: 0,
    transitionResetCount: 0,
    sceneOverlayResetCount: 0,
    active: [],
    blocking: false,
  });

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
  const noopGraphics = (): Record<string, unknown> => ({
    alpha: 0,
    tint: 0,
    clear() {},
    lineStyle() {},
    moveTo() {},
    lineTo() {},
    beginFill() {},
    drawCircle() {},
    drawPolygon() {},
    endFill() {},
  });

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
  });
  // Skip GPU / heavy subsystems; keep dialogue, motion, slide, and clock logic real.
  raw['applyCameraFrame'] = () => {};
  raw['updateAmbientOverlays'] = (fx: { prefabs: readonly string[] }) => {
    raw['activePrefabsKey'] = fx.prefabs.join(',');
  };
  raw['updateBackgroundCrossfade'] = () => {};

  api.enterBeat(0);
  return { api, player, clock, raw, overlay, live2d, actors, fxState };
}

describe('StoryPlayer dialogue fade, slide easing, seek substepping, and static signature', () => {
  it('resets stale dialogueFadeTarget to visible when a new say starts mid fade-out', () => {
    const story = buildStory([sayBeat('say-1', '第一句话'), sayBeat('say-2', '第二句话')]);
    const { api, clock, raw, overlay } = createBarePlayer(story);
    const say2 = story.beats[1] as SayBeat;

    api.startSayBeat(story.beats[0] as SayBeat);
    api.updateVisuals(clock.nowMs);
    // Simulate a hideWindow / layoutType=3 close starting fade-out from alpha=1.
    raw['dialogueAlpha'] = 1;
    api.setDialogueTargetVisible(false, clock.nowMs);
    expect(raw['dialogueFadeTarget']).toBe(0);

    // Next line begins immediately while alpha is still >= 0.99.
    api.startSayBeat(say2);
    api.updateVisuals(clock.nowMs + 500);
    expect(raw['dialogueFadeTarget']).toBe(1);
    expect(raw['dialogueAlpha']).toBe(1);
    const opacityCalls = overlay['setDialogueOpacity']!.mock.calls.map((c) => c[0] as number);
    expect(opacityCalls[opacityCalls.length - 1]).toBe(1);
  });

  it('uses identical easing in refreshStageLayout and updateVisuals (no mid-slide jump)', () => {
    const story = buildStory([sayBeat('say-1', '台词')]);
    const { api, clock, raw, actors } = createBarePlayer(story);
    const cast = raw['cast'] as Map<number, Record<string, unknown>>;
    cast.set(36, {
      characterId: 36,
      slot: 7,
      offsetX: 0,
      depthType: 0,
      moveFromSlot: 3,
      moveFromOffsetX: 0,
      moveStartMs: 0,
      moveDurationMs: 480,
    });
    while (clock.nowMs < 120) clock.step();

    api.refreshStageLayout();
    const actor = actors.get(36)!;
    const fromRefresh = actor.model.x;
    actor.model.x = -99999;
    api.updateVisuals(clock.nowMs);
    const fromUpdate = actor.model.x;

    const fromX = slotX(3, 0);
    const toX = slotX(7, 0);
    expect(fromRefresh).toBeGreaterThan(Math.min(fromX, toX));
    expect(fromRefresh).toBeLessThan(Math.max(fromX, toX));
    expect(fromUpdate).toBeCloseTo(fromRefresh, 8);
  });

  it('substeps updateVisuals during large seeks so delayed motions fire on schedule', async () => {
    const story = buildStory([
      sayBeat('say-long', '这是一段足够长的台词用来覆盖延迟动作触发窗口。'.repeat(12), {
        motions: [
          { characterId: 36, motionName: 'm0', expressionName: 'e0', delaySec: 0 },
          { characterId: 36, motionName: 'm_delayed', expressionName: 'e_delayed', delaySec: 0.5 },
        ],
      }),
    ]);
    const { player, clock, live2d } = createBarePlayer(story);
    const renderStageSpy = vi.fn();
    const triggers: Array<{ name: string; atMs: number }> = [];
    live2d['playMotion']!.mockImplementation((...args: unknown[]) => {
      triggers.push({ name: String(args[1]), atMs: clock.nowMs });
    });
    const updateTimes: number[] = [];
    live2d['updateFrame']!.mockImplementation((nowMs: number) => {
      updateTimes.push(nowMs);
    });
    (player as unknown as Record<string, unknown>)['renderStage'] = renderStageSpy;

    await player.stepFrames(120);

    expect(renderStageSpy).toHaveBeenCalledTimes(1);
    expect(updateTimes.length).toBeGreaterThan(20);
    // Delayed motion at 500ms must have been played near 500ms, not at end-of-seek (2000ms).
    const delayed = triggers.find((t) => t.name === 'm_delayed');
    expect(delayed).toBeDefined();
    expect(delayed!.atMs).toBeGreaterThanOrEqual(500);
    expect(delayed!.atMs).toBeLessThan(650);
  });

  it('keeps dialogue fade frames and animated ambient frames out of false static dedup', () => {
    const story = buildStory([
      sayBeat('say-1', '淡出中的台词'),
      { kind: 'wait', id: 'w1', durationSec: 2 },
    ]);
    const { raw, clock, fxState, player } = createBarePlayer(story);
    // Move to the `wait` beat while dialogue is still fading out.
    raw['beatIndex'] = 1;
    raw['beatFrame'] = 2;
    raw['dialogueAlpha'] = 0.6;
    raw['dialogueFadeTarget'] = 0;
    raw['dialogueTextKey'] = 'say-1';
    raw['lastRenderedTypewriterChars'] = 6;
    live2dEmpty(raw);

    const fadeSig1 = player.getStaticSceneSignature();
    raw['dialogueAlpha'] = 0.5;
    const fadeSig2 = player.getStaticSceneSignature();
    expect(JSON.parse(fadeSig1).dialogue).not.toBeNull();
    expect(fadeSig2).not.toBe(fadeSig1);

    // Fully transparent dialogue dedups normally on a static scene.
    raw['dialogueAlpha'] = 0;
    const hidden1 = player.getStaticSceneSignature();
    clock.step();
    const hidden2 = player.getStaticSceneSignature();
    expect(JSON.parse(hidden1).dialogue).toBeNull();
    expect(hidden2).toBe(hidden1);

    // Static scene with non-animated mood prefabs still dedups.
    fxState.prefabs = ['mood_dark'];
    raw['activePrefabsKey'] = fxState.prefabs.join(',');
    raw['lastEffectSample'] = {
      ...(raw['lastEffectSample'] as Record<string, unknown>),
      prefabs: fxState.prefabs,
    };
    const static1 = player.getStaticSceneSignature();
    clock.step();
    const static2 = player.getStaticSceneSignature();
    expect(static1).toBe(static2);
    expect(hidden1).not.toBe(static1);

    // Animated rain changes geometry over time -> signature must differ.
    fxState.prefabs = ['rain_outdoor'];
    raw['activePrefabsKey'] = fxState.prefabs.join(',');
    raw['lastEffectSample'] = {
      ...(raw['lastEffectSample'] as Record<string, unknown>),
      prefabs: fxState.prefabs,
    };
    const rain1 = player.getStaticSceneSignature();
    clock.step();
    const rain2 = player.getStaticSceneSignature();
    expect(rain2).not.toBe(rain1);
  });
});

function live2dEmpty(raw: Record<string, unknown>): void {
  const live2d = raw['live2d'] as { list: ReturnType<typeof vi.fn> };
  live2d.list.mockReturnValue([]);
}

describe('Export adapter process, env, and segment helpers', () => {
  it('strips secret-bearing keys from child process environments', async () => {
    const env = sanitizedSubprocessEnv({
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'secret-1',
      BANDORI_LLM_TOKEN: 'secret-2',
      SOME_SECRET: 'secret-3',
      PASSWORD: 'secret-4',
      NORMAL_SETTING: 'keep',
    });
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['NORMAL_SETTING']).toBe('keep');
    expect(env['SystemRoot']).toBe('C:\\Windows');
    for (const key of Object.keys(env)) {
      expect(/API_KEY|TOKEN|SECRET|PASSWORD/i.test(key)).toBe(false);
    }
    expect(Object.values(env)).not.toContain('secret-1');

    // Behavioral proof through runProcess on a real child node process.
    const dir = await makeTempDir('proc-env');
    const outFile = path.join(dir, 'env-probe.txt');
    process.env.BDTH_TEST_API_KEY = 'super-secret-value';
    try {
      await runProcess(
        process.execPath,
        [
          '-e',
          `require('fs').writeFileSync(process.argv[1], process.env.BDTH_TEST_API_KEY || 'absent')`,
          outFile,
        ],
        undefined,
      );
      expect(await fs.readFile(outFile, 'utf8')).toBe('absent');
    } finally {
      delete process.env.BDTH_TEST_API_KEY;
    }
  });

  it('rejects pre-aborted signals without spawning or side effects', async () => {
    const dir = await makeTempDir('proc-preabort');
    const marker = path.join(dir, 'marker.txt');
    const controller = new AbortController();
    controller.abort(new Error('cancelled-before-spawn'));

    await expect(
      runProcess(
        process.execPath,
        ['-e', `require('fs').writeFileSync(process.argv[1], 'ran')`, marker],
        controller.signal,
      ),
    ).rejects.toThrow('cancelled-before-spawn');
    expect(existsSync(marker)).toBe(false);
  });

  it('kills running child and rejects on mid-run abort, and surfaces non-zero stderr', async () => {
    const dir = await makeTempDir('proc-midabort');
    const readyFile = path.join(dir, 'ready.txt');
    const controller = new AbortController();
    const pending = runProcess(
      process.execPath,
      [
        '-e',
        `require('fs').writeFileSync(process.argv[1], '1'); setTimeout(() => {}, 15000);`,
        readyFile,
      ],
      controller.signal,
    );
    for (let i = 0; i < 100 && !existsSync(readyFile); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(readyFile)).toBe(true);
    const t0 = Date.now();
    controller.abort(new Error('cancel-mid-run'));
    await expect(pending).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(3000);

    await expect(
      runProcess(
        process.execPath,
        ['-e', `process.stderr.write('ffmpeg-boom-detail'); process.exit(3);`],
        undefined,
      ),
    ).rejects.toThrow(/ffmpeg-boom-detail|code 3/);
  });

  it('enables SwiftShader GL fallback consistently for software encoder family and env opt-in', () => {
    const baseVideo = {
      encoder: 'auto' as const,
    };
    expect(shouldUseSwiftShader({ ...baseVideo, encoder: 'auto' }, {})).toBe(true);
    expect(shouldUseSwiftShader({ ...baseVideo, encoder: 'cpu' }, {})).toBe(true);
    expect(shouldUseSwiftShader({ ...baseVideo, encoder: 'nvidia' }, {})).toBe(false);
    expect(shouldUseSwiftShader({ ...baseVideo, encoder: 'intel' }, {})).toBe(false);
    expect(
      shouldUseSwiftShader({ ...baseVideo, encoder: 'nvidia' }, { BANDORI_SWIFTSHADER: '1' }),
    ).toBe(true);
  });

  it('drops zero-frame tail segments and computes exact frame counts for concat', () => {
    const planned = [
      { index: 0, startFrame: 0, endFrame: 900, frameCount: 900 },
      { index: 1, startFrame: 900, endFrame: 1800, frameCount: 900 },
      { index: 2, startFrame: 1800, endFrame: 2700, frameCount: 900 },
    ];
    const partial = computeRenderableSegments(planned, 1200);
    expect(partial).toEqual([
      { index: 0, startFrame: 0, endFrame: 900, frames: 900 },
      { index: 1, startFrame: 900, endFrame: 1200, frames: 300 },
    ]);
    expect(partial.reduce((sum, s) => sum + s.frames, 0)).toBe(1200);

    const firstOnly = computeRenderableSegments(planned, 800);
    expect(firstOnly).toHaveLength(1);
    expect(firstOnly[0]?.frames).toBe(800);
    expect(computeRenderableSegments(planned, 0)).toEqual([]);
    expect(computeRenderableSegments(planned, Number.NaN)).toEqual([]);
  });
});

describe('RustExporter cancellation, signal forwarding, and NAPI ffmpegPath contract', () => {
  function makeNapiExporter(addonOverrides: Record<string, unknown>): RustExporter {
    const fakeAddon = {
      version: () => '1.0.0',
      planSegments: () =>
        JSON.stringify({
          jobs: 1,
          totalFrames: 10,
          segments: [{ index: 0, startFrame: 0, endFrame: 10, frameCount: 10 }],
        }),
      concatSegmentsAsync: async () =>
        JSON.stringify({
          outPath: 'out.mp4',
          listPath: 'list.ffconcat',
          segments: 1,
          frames: 10,
          durationSec: 0.3,
          codec: 'h264',
          bsfUsed: true,
          bytes: 10,
        }),
      mixWavAsync: async () =>
        JSON.stringify({
          outPath: 'mix.wav',
          sampleRate: 48000,
          channels: 2,
          samples: 480,
          durationSec: 0.01,
          bgmTracks: 0,
          seTracks: 0,
          voiceTracks: 0,
          warnings: [],
          bytes: 100,
        }),
      computeLipSyncFromFile: () => [0.1],
      ...addonOverrides,
    };
    return createRustExporter({
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (c) => c.endsWith('bandori-export-napi.node'),
      loadAddon: () => fakeAddon,
    });
  }

  it('passes ffmpegPath through NAPI concatSegmentsAsync second parameter', async () => {
    const seen: Array<string | null | undefined> = [];
    const exporter = makeNapiExporter({
      concatSegmentsAsync: async (_spec: string, ffmpegPath?: string | null) => {
        seen.push(ffmpegPath);
        return JSON.stringify({
          outPath: 'out.mp4',
          listPath: 'list.ffconcat',
          segments: 1,
          frames: 10,
          durationSec: 0.3,
          codec: 'h264',
          bsfUsed: true,
          bytes: 10,
        });
      },
    });
    await exporter.concatMix(
      { outPath: 'out.mp4', fps: 30, segments: [{ path: 'a.mp4', frames: 10 }] },
      { ffmpegPath: '/custom/bin/ffmpeg' },
    );
    expect(seen[0]).toBe('/custom/bin/ffmpeg');
  });

  it('rejects pre-aborted and mid-call aborted requests across NAPI and CLI paths', async () => {
    const pre = new AbortController();
    pre.abort(new Error('pre-cancelled'));

    let cliCalls = 0;
    const cliExporter = createRustExporter({
      useRustNapi: false,
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (c) => c.endsWith('bandori-export-rs'),
      runCli: async () => {
        cliCalls += 1;
        return { ok: true } as never;
      },
    });
    await expect(
      cliExporter.planSegments({ startFrame: 0, endFrame: 10, fps: 30 }, 1, { signal: pre.signal }),
    ).rejects.toThrow('pre-cancelled');
    await expect(
      cliExporter.mixWav(
        { sampleRate: 48000, channels: 2, totalFrames: 10, fps: 30, outPath: 'm.wav' },
        { signal: pre.signal },
      ),
    ).rejects.toThrow('pre-cancelled');
    await expect(
      cliExporter.concatMix({ outPath: 'o.mp4', fps: 30, segments: [] }, { signal: pre.signal }),
    ).rejects.toThrow('pre-cancelled');
    expect(cliCalls).toBe(0);

    // Non-aborted CLI calls must forward signal into runner options.
    const seenSignals: Array<AbortSignal | undefined> = [];
    const forwarding = createRustExporter({
      useRustNapi: false,
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (c) => c.endsWith('bandori-export-rs'),
      runCli: async (_args, options) => {
        seenSignals.push(options.signal);
        return { jobs: 1, totalFrames: 10, segments: [] } as never;
      },
    });
    const live = new AbortController();
    await forwarding.planSegments({ startFrame: 0, endFrame: 10, fps: 30 }, 1, {
      signal: live.signal,
    });
    expect(seenSignals[0]).toBe(live.signal);

    // NAPI async tasks cannot be interrupted natively, so wrapper must check abort after await.
    const midMix = new AbortController();
    const mixExporter = makeNapiExporter({
      mixWavAsync: async () => {
        midMix.abort(new Error('aborted-during-mix'));
        return JSON.stringify({
          outPath: 'm.wav',
          sampleRate: 48000,
          channels: 2,
          samples: 480,
          durationSec: 0.01,
          bgmTracks: 0,
          seTracks: 0,
          voiceTracks: 0,
          warnings: [],
          bytes: 100,
        });
      },
    });
    await expect(
      mixExporter.mixWav(
        { sampleRate: 48000, channels: 2, totalFrames: 10, fps: 30, outPath: 'm.wav' },
        { signal: midMix.signal },
      ),
    ).rejects.toThrow('aborted-during-mix');

    const midConcat = new AbortController();
    const concatExporter = makeNapiExporter({
      concatSegmentsAsync: async () => {
        midConcat.abort(new Error('aborted-during-concat'));
        return JSON.stringify({
          outPath: 'out.mp4',
          listPath: 'list.ffconcat',
          segments: 0,
          frames: 0,
          durationSec: 0,
          codec: 'h264',
          bsfUsed: true,
          bytes: 0,
        });
      },
    });
    await expect(
      concatExporter.concatMix(
        { outPath: 'out.mp4', fps: 30, segments: [] },
        { signal: midConcat.signal },
      ),
    ).rejects.toThrow('aborted-during-concat');
  });

  it('runRustCli aborts real child processes and rejects pre-aborted signals', async () => {
    const script = `setTimeout(() => { process.stdout.write(JSON.stringify({ok:true,result:{done:1}}) + '\\n'); }, 15000);`;
    const pre = new AbortController();
    pre.abort();
    await expect(
      runRustCli(['-e', script], { binaryPath: process.execPath, signal: pre.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });

    const live = new AbortController();
    const pending = runRustCli(['-e', script], {
      binaryPath: process.execPath,
      signal: live.signal,
      timeoutMs: 20_000,
    });
    setTimeout(() => live.abort(), 150);
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('SegmentCoordinator external cancellation gates', () => {
  it('rejects an externally aborted run even when mock workers ignore abort', async () => {
    const external = new AbortController();
    const fakeExporter = {
      planSegments: async (): Promise<SegmentPlan> => ({
        jobs: 2,
        totalFrames: 1800,
        segments: [
          { index: 0, startFrame: 0, endFrame: 900, frameCount: 900 },
          { index: 1, startFrame: 900, endFrame: 1800, frameCount: 900 },
        ],
      }),
      concatMix: async (spec: { outPath: string }) => ({
        outPath: spec.outPath,
        listPath: 'l',
        segments: 2,
        frames: 1800,
        durationSec: 60,
        codec: 'h264' as const,
        bsfUsed: true,
        bytes: 1,
      }),
    };
    const pool = {
      idleWorkerCount: 4,
      queuedJobCount: 0,
      submit: async (job: {
        execute: (ctx: {
          jobId: string;
          workerId: string;
          signal: AbortSignal;
        }) => Promise<unknown>;
        signal?: AbortSignal;
      }) =>
        job.execute({ jobId: 'w', workerId: 'w1', signal: job.signal ?? external.signal }) as never,
    } as unknown as SegmentPoolLike;

    let renderCalls = 0;
    const coordinator = new SegmentCoordinator({
      pool,
      exporter: fakeExporter,
      exportJobs: 2,
      useRustExporter: true,
      snippetCount: 10,
      makeTempDir: async () => '/tmp/fake-seg-dir',
      removeTempDir: async () => {},
      prepare: async () => ({ totalFrames: 1800, fps: 30 }),
      renderSegment: async () => {
        renderCalls += 1;
        external.abort(new Error('external-cancel'));
      },
    });

    await expect(
      coordinator.run({
        jobId: 'j-cancel',
        totalFrames: 1800,
        fps: 30,
        outPath: 'out.mp4',
        signal: external.signal,
      }),
    ).rejects.toThrow('external-cancel');
    expect(renderCalls).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// PageCdpClient permanent error listener, send timeout/cancel, and ffExit catch
// ---------------------------------------------------------------------------

class FakeCdpWs extends EventEmitter {
  readyState = 0;
  sent: string[] = [];
  closeCalls = 0;
  terminateCalls = 0;
  autoCloseOnClose = true;

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    cb?.();
  }

  close(): void {
    this.closeCalls += 1;
    if (this.autoCloseOnClose) {
      this.readyState = 3;
      this.emit('close');
    } else {
      this.readyState = 2;
    }
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = 3;
    this.emit('close');
  }
}

describe('PageCdpClient hardening (P0-2 and P0-4 CDP timeout/abort)', () => {
  function makeClient(fake: FakeCdpWs): PageCdpClient {
    return new PageCdpClient('ws://127.0.0.1:1/fake', () => fake as unknown as WebSocket);
  }

  function pendingSize(client: PageCdpClient): number {
    return (client as unknown as { pending: Map<number, unknown> }).pending.size;
  }

  it('open() never removes the permanent error listener and later ws error rejects all pending cleanly', async () => {
    const fake = new FakeCdpWs();
    const client = makeClient(fake);
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUc = (err: unknown): void => {
      uncaught.push(err);
    };
    const onUh = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('uncaughtException', onUc);
    process.on('unhandledRejection', onUh);
    try {
      const openP = client.open();
      fake.readyState = 1;
      fake.emit('open');
      await openP;
      expect(fake.listenerCount('error')).toBeGreaterThanOrEqual(1);

      const p1 = client.send('Page.captureScreenshot');
      const p2 = client.send('Runtime.evaluate');
      const p3 = client.eval('1+1');
      const settledP = Promise.allSettled([p1, p2, p3]);

      const hadListener = fake.emit('error', new Error('ECONNRESET boom'));
      expect(hadListener).toBe(true);

      const settled = await settledP;
      expect(settled).toHaveLength(3);
      for (const r of settled) {
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') {
          expect((r.reason as Error).message).toContain('ECONNRESET boom');
        }
      }
      expect(pendingSize(client)).toBe(0);
      await expect(client.send('Runtime.enable')).rejects.toThrow(/ECONNRESET boom/);

      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      client.close();
      process.off('uncaughtException', onUc);
      process.off('unhandledRejection', onUh);
    }
  });

  it('open() rejects if the socket errors before opening without leaking listeners', async () => {
    const fake = new FakeCdpWs();
    const client = makeClient(fake);
    const openP = client.open();
    fake.emit('error', new Error('handshake refused'));
    await expect(openP).rejects.toThrow(/handshake refused/);
    client.close();
  });

  it('send rejects on timeoutMs with pending cleared and on signal abort / pre-abort', async () => {
    const fake = new FakeCdpWs();
    fake.readyState = 1;
    const client = makeClient(fake);
    await client.open();

    await expect(client.send('Runtime.evaluate', {}, { timeoutMs: 30 })).rejects.toThrow(
      /Runtime\.evaluate timed out after 30 ms/,
    );
    expect(pendingSize(client)).toBe(0);
    expect(fake.closeCalls).toBeGreaterThanOrEqual(1);

    const fake2 = new FakeCdpWs();
    fake2.readyState = 1;
    const client2 = makeClient(fake2);
    await client2.open();
    const controller = new AbortController();
    const pending = client2.send(
      'Page.captureScreenshot',
      {},
      { signal: controller.signal, timeoutMs: 10_000 },
    );
    expect(pendingSize(client2)).toBe(1);
    controller.abort(new Error('cancelled-mid-call'));
    await expect(pending).rejects.toThrow('cancelled-mid-call');
    expect(pendingSize(client2)).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    const pre = new AbortController();
    pre.abort(new Error('pre-aborted'));
    const sentBefore = fake2.sent.length;
    await expect(
      client2.send('Page.captureScreenshot', {}, { signal: pre.signal }),
    ).rejects.toThrow('pre-aborted');
    expect(fake2.sent.length).toBe(sentBefore);
    client2.close();
  });

  it('close() force-terminates a wedged socket after the close grace timer', () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeCdpWs();
      fake.readyState = 1;
      fake.autoCloseOnClose = false;
      const client = makeClient(fake);
      client.close();
      expect(fake.closeCalls).toBe(1);
      expect(fake.terminateCalls).toBe(0);
      vi.advanceTimersByTime(1_200);
      expect(fake.terminateCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runProcess removes its abort listener on both clean exit and mid-run abort', async () => {
    const clean = new AbortController();
    await runProcess(process.execPath, ['-e', 'process.exit(0)'], clean.signal);
    expect(getEventListeners(clean.signal, 'abort')).toHaveLength(0);

    const aborted = new AbortController();
    const p = runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], aborted.signal);
    await new Promise((r) => setTimeout(r, 100));
    aborted.abort(new Error('kill-now'));
    await expect(p).rejects.toThrow(/kill-now|Export cancelled/);
    expect(getEventListeners(aborted.signal, 'abort')).toHaveLength(0);
  });

  it('pre-handled ffExit rejection never triggers unhandledRejection when loop fails and child exits non-zero', async () => {
    const unhandled: unknown[] = [];
    const onUh = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUh);
    const spawned: ChildProcess[] = [];
    try {
      const loopFailure = (async () => {
        const proc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(7), 30);'], {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
        spawned.push(proc);
        const procRef = proc;
        const exitP = new Promise<void>((resolve, reject) => {
          procRef.once('error', reject);
          procRef.once('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited ${code}`));
          });
        });
        // Mirrors adapter.ts immediate pre-handling on ffExit / segExit.
        void exitP.catch(() => undefined);
        try {
          await new Promise((r) => setTimeout(r, 60));
          throw new Error('original capture screenshot failure');
        } finally {
          try {
            procRef.kill('SIGKILL');
          } catch {
            // ignore
          }
          await Promise.race([
            exitP.catch(() => undefined),
            new Promise<void>((r) => setTimeout(r, 500)),
          ]);
        }
      })();
      await expect(loopFailure).rejects.toThrow('original capture screenshot failure');
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      for (const proc of spawned) proc.kill('SIGKILL');
      process.off('unhandledRejection', onUh);
    }
  });
});
