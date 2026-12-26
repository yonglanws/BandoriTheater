/**
 * Wave 4 optional `P2-2` tests:
 * - `gbpImporter`: `effectType` `z.preprocess` accepts numeric strings (`"3"` → 3);
 *   out-of-range / non-numeric effect types (`0`, `17`, `-1`, `3.5`, `'abc'`, `NaN`,
 *   `null`, missing) skip ONLY that effect with `warnings.push(...)`, never throwing
 *   away the whole episode import. Valid `1..16` effects still import normally.
 * - `player.ts` backgrounds: failed/unknown background keeps `lastGoodBackgroundTexture`
 *   (never switches to white); first background failure uses a dark placeholder tint +
 *   `console.warn` once per bgId; crossfade to failed target never crossfades to white.
 */
import { Assets, settings, Texture } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GBP_SNIPPET_ACTIONS,
  GbpSpecialEffectRawSchema,
  importGbpScenario,
  unwrapGbpScenarioBase,
} from '../../src/common/bandori/gbpImporter.js';
import { StoryScriptSchema } from '../../src/common/storySchema.js';
import { StoryPlayer } from '../../src/renderer/player.js';

// ---------------------------------------------------------------------------
// PIXI headless adapter stub (only for `Texture.WHITE` sentinel in Node)
// ---------------------------------------------------------------------------

class StubCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext(): { fillStyle: string; fillRect: () => void; clearRect: () => void } {
    return { fillStyle: '', fillRect: () => undefined, clearRect: () => undefined };
  }
}

const g = globalThis as unknown as { HTMLCanvasElement?: unknown };
g.HTMLCanvasElement = g.HTMLCanvasElement ?? StubCanvas;
(
  settings.ADAPTER as unknown as { createCanvas: (w: number, h: number) => StubCanvas }
).createCanvas = (w, h) => new StubCanvas(w, h);

// ---------------------------------------------------------------------------
// GBP effectType tests
// ---------------------------------------------------------------------------

function fxSnippet(ref: number, delay = 0): Record<string, number> {
  return {
    actionType: GBP_SNIPPET_ACTIONS.specialEffect,
    progressType: 1,
    referenceIndex: ref,
    delay,
    isWaitForSkipMode: 0,
  };
}

function importEffects(effects: ReadonlyArray<Record<string, unknown>>) {
  return importGbpScenario({
    Base: {
      scenarioSceneId: 'p22-fx',
      snippets: effects.map((_, i) => fxSnippet(i)),
      specialEffectData: effects.map((e) => ({ duration: 0.5, ...e })),
    },
  });
}

describe('P2-2 gbpImporter effectType string coercion and per-effect skip', () => {
  it('z.preprocess accepts numeric strings like "3" -> 3 and keeps integers', () => {
    const parsedStr = GbpSpecialEffectRawSchema.safeParse({ effectType: '3' });
    expect(parsedStr.success).toBe(true);
    if (parsedStr.success) expect(parsedStr.data.effectType).toBe(3);

    const base = unwrapGbpScenarioBase({
      Base: { specialEffectData: [{ effectType: '8', stringVal: 'hello' }] },
    });
    expect(base.specialEffectData?.[0]?.effectType).toBe(8);
    expect(base.specialEffectData?.[0]?.stringVal).toBe('hello');
  });

  it('imports numeric-string effects alongside numeric effects into valid StoryScript IR', () => {
    const result = importEffects([
      { effectType: '1' },
      { effectType: 7, stringVal: 'bg00030', stringValSub: 'bg00030' },
      { effectType: '8', stringVal: 'テロップ' },
    ]);
    const effectTypes = result.story.beats
      .filter((b) => b.kind === 'effect')
      .map((b) => (b.kind === 'effect' ? b.effectType : -1));
    expect(effectTypes).toEqual([1, 7, 8]);
    expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);
    expect(result.warnings.some((w) => w.includes('unsupported effectType'))).toBe(false);
  });

  it('skips only invalid effectType entries (0, 17, -1, non-integer, non-numeric) with warnings and preserves valid ones', () => {
    const invalidValues: unknown[] = [
      0,
      17,
      -1,
      3.5,
      '0',
      '17',
      '-1',
      'abc',
      '',
      'abc3',
      Number.NaN,
      null,
      true,
    ];
    for (const bad of invalidValues) {
      const result = importEffects([
        { effectType: 2 },
        { effectType: bad, duration: 0.5 },
        { effectType: 3 },
      ]);
      const effectTypes = result.story.beats
        .filter((b) => b.kind === 'effect')
        .map((b) => (b.kind === 'effect' ? b.effectType : -1));
      expect(effectTypes, `effectType=${String(bad)}`).toEqual([2, 3]);
      expect(
        result.warnings.some((w) => w.includes('specialEffectData[1]') && w.includes('skipped')),
      ).toBe(true);
      expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);
    }
  });

  it('missing effectType and huge effectType do not throw or abort other snippets', () => {
    const result = importGbpScenario({
      Base: {
        scenarioSceneId: 'p22-missing-fx',
        snippets: [
          fxSnippet(0),
          { actionType: GBP_SNIPPET_ACTIONS.wait, referenceIndex: 0, delay: 0.4 },
        ],
        specialEffectData: [{ duration: 1 }, { effectType: 9999, duration: 1 }],
      },
    });
    expect(
      result.warnings.filter((w) => w.includes('unsupported effectType')).length,
    ).toBeGreaterThanOrEqual(1);
    expect(result.story.beats.every((b) => b.kind !== 'effect')).toBe(true);
    expect(result.story.beats.some((b) => b.kind === 'wait')).toBe(true);
    expect(StoryScriptSchema.safeParse(result.story).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// StoryPlayer background fallback tests (bare harness, real prototype methods)
// ---------------------------------------------------------------------------

interface FakeSprite {
  texture: Texture;
  tint: number;
  alpha: number;
  visible: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
  anchor: { set: () => void };
  position: { copyFrom: () => void };
}

function makeSprite(initial: Texture): FakeSprite {
  return {
    texture: initial,
    tint: 0xffffff,
    alpha: 1,
    visible: true,
    width: 1280,
    height: 720,
    x: 640,
    y: 360,
    anchor: { set: () => undefined },
    position: { copyFrom: () => undefined },
  };
}

function makeTextureSentinel(name: string): Texture {
  return { width: 1024, height: 1024, label: name } as unknown as Texture;
}

interface BgPlayerHandle {
  player: StoryPlayer;
  bgCurrent: FakeSprite;
  bgNext: FakeSprite;
  raw: {
    backgroundTextures: Map<string, Texture>;
    lastGoodBackgroundTexture: Texture | null;
    currentBackgroundId: string;
    backgroundCrossfade: unknown;
  };
  ops: {
    setBackground: (bgId: string, crossfadeMs: number) => Promise<void>;
    beginBackgroundCrossfade: (bgId: string, startMs: number, durationMs: number) => void;
    updateBackgroundCrossfade: (sample: { nowMs: number }) => void;
  };
}

function makeBgPlayer(assets: Record<string, string>): BgPlayerHandle {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const bgCurrent = makeSprite(Texture.WHITE);
  const bgNext = makeSprite(Texture.WHITE);
  bgNext.alpha = 0;
  const fields = {
    bgCurrent,
    bgNext,
    backgroundTextures: new Map<string, Texture>(),
    backgroundAssetById: new Map(
      Object.entries(assets).map(([bgId, imageUrl]) => [
        bgId,
        { bgId, imageUrl, width: 1024, height: 1024, anamorphic: true, displayAspectRatio: 16 / 9 },
      ]),
    ),
    currentBackgroundId: '',
    backgroundCrossfade: null,
    lastGoodBackgroundTexture: null,
    failedBackgroundIds: new Set<string>(),
    warnedBackgroundIds: new Set<string>(),
  };
  Object.assign(player, fields);
  return {
    player,
    bgCurrent,
    bgNext,
    raw: player as unknown as BgPlayerHandle['raw'],
    ops: player as unknown as BgPlayerHandle['ops'],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P2-2 StoryPlayer background fallback (lastGood + dark placeholder, never white switch)', () => {
  it('first background failure uses dark placeholder + warn once and never caches Texture.WHITE in backgroundTextures', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const loadSpy = vi.spyOn(Assets, 'load').mockImplementation((async () => {
      throw new Error('404 image missing');
    }) as never);

    const h = makeBgPlayer({ bg00001: 'http://127.0.0.1/bg00001.png' });
    await h.ops.setBackground('bg00001', 0);
    expect(h.bgCurrent.texture).toBe(Texture.WHITE);
    expect(h.bgCurrent.tint).not.toBe(0xffffff); // dark tint applied over white pixel texture
    expect(h.bgCurrent.alpha).toBe(1);
    expect(h.raw.backgroundTextures.has('bg00001')).toBe(false);
    expect(h.raw.lastGoodBackgroundTexture).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Repeat failure for the same id does not re-fetch or warn again.
    h.raw.currentBackgroundId = ''; // allow retry check via loadBackgroundTexture failed cache
    await h.ops.setBackground('bg00001', 0);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('after a good background loads, unknown or failed next backgrounds keep lastGood texture and reset dark tint', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const texA = makeTextureSentinel('bgA');
    const loadSpy = vi.spyOn(Assets, 'load').mockImplementation((async (url: string) => {
      if (url.includes('good')) return texA;
      throw new Error('broken asset');
    }) as never);

    const h = makeBgPlayer({ bg00010: 'http://x/good.png', bg00011: 'http://x/broken.png' });

    // Start on dark placeholder via unknown initial bg (no asset entry at all).
    await h.ops.setBackground('bgMissing', 0);
    expect(h.bgCurrent.tint).not.toBe(0xffffff);

    // Load a good background -> clears dark tint, caches texture, records lastGood.
    await h.ops.setBackground('bg00010', 0);
    expect(h.bgCurrent.texture).toBe(texA);
    expect(h.bgCurrent.tint).toBe(0xffffff);
    expect(h.raw.lastGoodBackgroundTexture).toBe(texA);
    expect(h.raw.currentBackgroundId).toBe('bg00010');

    // Unknown background (no asset) -> keeps lastGood texture, never Texture.WHITE.
    await h.ops.setBackground('bg99999', 0);
    expect(h.bgCurrent.texture).toBe(texA);
    expect(h.bgCurrent.tint).toBe(0xffffff);
    expect(h.bgCurrent.alpha).toBe(1);

    // Failed background load -> keeps lastGood texture, never Texture.WHITE.
    await h.ops.setBackground('bg00011', 0);
    expect(h.bgCurrent.texture).toBe(texA);
    expect(h.bgCurrent.tint).toBe(0xffffff);
    expect(h.raw.backgroundTextures.get('bg00011')).toBeUndefined();
    expect(h.raw.backgroundTextures.get('bg00010')).toBe(texA);
    expect(loadSpy).toHaveBeenCalledTimes(2); // good.png + broken.png only; unknown bg never fetched
    expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('crossfade to missing/failed background never crossfades to white; good crossfade updates lastGood and tint', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const texA = makeTextureSentinel('bgA');
    const texB = makeTextureSentinel('bgB');
    vi.spyOn(Assets, 'load').mockImplementation((async () => texA) as never);

    const h = makeBgPlayer({ bg00020: 'http://x/a.png' });
    await h.ops.setBackground('bg00020', 0);
    expect(h.bgCurrent.texture).toBe(texA);

    // Preload map does not contain this target -> crossfade skipped, current stays lastGood.
    h.ops.beginBackgroundCrossfade('bg99998', 0, 500);
    expect(h.raw.backgroundCrossfade).toBeNull();
    expect(h.bgNext.alpha).toBe(0);
    expect(h.bgCurrent.texture).toBe(texA);

    // Valid preloaded target -> crossfade completes and records lastGood texture + white (neutral) tint.
    h.raw.backgroundTextures.set('bg00021', texB);
    h.ops.beginBackgroundCrossfade('bg00021', 0, 500);
    expect(h.raw.backgroundCrossfade).not.toBeNull();
    expect(h.bgNext.texture).toBe(texB);
    h.ops.updateBackgroundCrossfade({ nowMs: 600 });
    expect(h.bgCurrent.texture).toBe(texB);
    expect(h.bgCurrent.tint).toBe(0xffffff);
    expect(h.raw.currentBackgroundId).toBe('bg00021');
    expect(h.raw.lastGoodBackgroundTexture).toBe(texB);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
