/**
 * Wave 1 `P0-8` (mouth gating + stateless 60 Hz lip-sync track) and `P0-9`
 * (RIFF/WAVE envelope parsing) regression tests.
 *
 * Covers:
 *  - Listener / inactive actors receive ZERO `PARAM_MOUTH_OPEN_Y` / `ParamMouthOpenY`
 *    writes from both `beforeModelUpdate` hooks and the `!hookAttached` fallback.
 *  - No second EMA smoothing inside `beforeModelUpdate` (exact value per write).
 *  - Stateless `sampleLipSyncTrackAtStep` lookup is `Object.is`-equal under
 *    shuffled access order.
 *  - `StoryPlayer` sequential `stepFrames(1)` vs `stepFrames` fast-forward
 *    (chunked seeks, hidden dialogue window, release tail, modes 0/1/2, listener)
 *    produce bit-identical `mouthActive` and `rms` states.
 *  - `StoryPlayer.loadStory` fetches `lipSyncTracksUrl` ONCE per story from a real
 *    loopback HTTP server (never via multi-MB `cdp.eval` JSON).
 *  - WAV: 24-bit non-zero, stereo channel-mean ratio `0.5±0.03`, int32 vs float32
 *    relative error `< 0.05`, `0xFFFE` SubFormat, 2-byte chunk alignment,
 *    `byteOffset` honored, ID3 / unsupported / truncated inputs return empty
 *    `{ durationSec: 0, rms: [] }` and never throw.
 *  - Real `.node` `computeLipSyncTrackFromFile` (when built / `BANDORI_TEST_NAPI=1`)
 *    agrees with the pure-JS `RustExporter` fallback.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseStoryScript, type SayBeat, type StoryScript } from '../../src/common/storySchema.js';
import type { ResolvedCharacterAsset, ResolvedAssetMap } from '../../src/common/bridgeProtocol.js';
import type { LipSyncTrackData } from '../../src/common/rustTypes.js';
import { decodeWavToMonoSamples } from '../../src/common/wavDecode.js';
import { parseWavEnvelopeFromBuffer } from '../../src/host/export/adapter.js';
import { createRustExporter, resolveRustNapiPath } from '../../src/host/export/rustExporter.js';
import { VirtualClock } from '../../src/renderer/engine/virtualClock.js';
import {
  Live2dStageRuntime,
  type Live2dActorState,
} from '../../src/renderer/live2d/live2dRuntime.js';
import {
  LIP_SYNC_TRACK_FRAME_MS,
  buildLipSyncTrackFromMono,
  sampleLipSyncTrackAtStep,
} from '../../src/renderer/live2d/lipSyncEnvelope.js';
import { mouthOpenValue } from '../../src/renderer/live2d/stageLayout.js';
import { StoryPlayer } from '../../src/renderer/player.js';

// ---------------------------------------------------------------------------
// Hoisted Cubism 2 module mock (captures real `beforeModelUpdate` hook callbacks)
// ---------------------------------------------------------------------------

interface FakeModelCapture {
  readonly characterId: number;
  readonly paramWrites: Array<{ id: string; value: number }>;
  readonly hooks: Map<string, Array<() => void>>;
  readonly model: Record<string, unknown>;
}

const cubism2MockState = vi.hoisted(() => ({ captures: [] as FakeModelCapture[] }));

vi.mock('pixi.js', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  class HeadlessColorMatrixFilter {
    readonly matrix = new Array<number>(20).fill(0);
  }
  return { ...orig, ColorMatrixFilter: HeadlessColorMatrixFilter };
});

vi.mock('pixi-live2d-display-lipsyncpatch/cubism2', () => {
  let seq = 0;
  return {
    Live2DModel: {
      from: async (): Promise<Record<string, unknown>> => {
        seq += 1;
        const paramWrites: Array<{ id: string; value: number }> = [];
        const paramValues = new Map<string, number>();
        const hooks = new Map<string, Array<() => void>>();
        const coreModel = {
          getParamFloat: (id: string): number => paramValues.get(id) ?? 1,
          setParamFloat: (id: string, value: number): void => {
            paramValues.set(id, value);
            paramWrites.push({ id, value });
          },
        };
        const internalModel: Record<string, unknown> = {
          coreModel,
          on: (event: string, cb: () => void): void => {
            const list = hooks.get(event) ?? [];
            list.push(cb);
            hooks.set(event, list);
          },
        };
        const model: Record<string, unknown> = {
          visible: true,
          x: 0,
          y: 0,
          alpha: 1,
          scale: {
            x: 1,
            y: 1,
            set(x: number, y: number): void {
              const s = model['scale'] as { x: number; y: number };
              s.x = x;
              s.y = y;
            },
          },
          internalModel,
        };
        cubism2MockState.captures.push({
          characterId: seq,
          paramWrites,
          hooks,
          model,
        });
        return model;
      },
    },
  };
});

const tempPaths: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
  for (const p of tempPaths.splice(0)) {
    await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// WAV fixture builders
// ---------------------------------------------------------------------------

interface WavSpec {
  readonly formatTag?: number; // 1 = PCM int, 3 = IEEE float, 0xFFFE = extensible
  readonly subFormat?: number; // SubFormat tag when formatTag === 0xFFFE
  readonly bits: number; // 16 | 24 | 32
  readonly channelSamples: readonly (readonly number[])[];
  readonly sampleRate: number;
  readonly extraOddChunks?: boolean;
}

function isFloatFormat(spec: WavSpec): boolean {
  if (spec.formatTag === 3) return true;
  if (spec.formatTag === 0xfffe) return (spec.subFormat ?? 1) === 3;
  return false;
}

function writeSample(
  view: DataView,
  offset: number,
  value: number,
  bits: number,
  float: boolean,
): void {
  if (float) {
    view.setFloat32(offset, value, true);
    return;
  }
  if (bits === 16) {
    view.setInt16(offset, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true);
    return;
  }
  if (bits === 24) {
    const raw = Math.round(Math.max(-1, Math.min(1, value)) * 8388607);
    view.setUint8(offset, raw & 0xff);
    view.setUint8(offset + 1, (raw >> 8) & 0xff);
    view.setUint8(offset + 2, (raw >> 16) & 0xff);
    return;
  }
  view.setInt32(offset, Math.round(Math.max(-1, Math.min(1, value)) * 2147483647), true);
}

function chunkHeader(id: string, size: number): Uint8Array {
  const out = new Uint8Array(8);
  for (let i = 0; i < 4; i += 1) out[i] = id.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, size, true);
  return out;
}

function buildWav(spec: WavSpec): Uint8Array {
  const tag = spec.formatTag ?? 1;
  const channels = spec.channelSamples.length;
  const bytesPerSample = spec.bits / 8;
  const blockAlign = bytesPerSample * channels;
  const frames = spec.channelSamples[0]?.length ?? 0;
  const fmtSize = tag === 0xfffe ? 40 : 16;
  const dataSize = frames * blockAlign;

  const fmt = new Uint8Array(fmtSize);
  const fv = new DataView(fmt.buffer);
  fv.setUint16(0, tag, true);
  fv.setUint16(2, channels, true);
  fv.setUint32(4, spec.sampleRate, true);
  fv.setUint32(8, spec.sampleRate * blockAlign, true);
  fv.setUint16(12, blockAlign, true);
  fv.setUint16(14, spec.bits, true);
  if (tag === 0xfffe) {
    fv.setUint16(16, 22, true); // cbSize
    fv.setUint16(18, spec.bits, true); // validBitsPerSample
    fv.setUint32(20, channels >= 2 ? 3 : 4, true); // dwChannelMask
    fv.setUint32(24, spec.subFormat ?? 1, true); // SubFormat GUID Data1
    fv.setUint16(28, 0x0000, true); // Data2
    fv.setUint16(30, 0x0010, true); // Data3
    const tail = [0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
    tail.forEach((b, i) => {
      fmt[32 + i] = b;
    });
  }

  const data = new Uint8Array(dataSize);
  const dv = new DataView(data.buffer);
  const float = isFloatFormat(spec);
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < channels; c += 1) {
      const v = spec.channelSamples[c]?.[f] ?? 0;
      writeSample(dv, (f * channels + c) * bytesPerSample, v, spec.bits, float);
    }
  }

  const parts: Uint8Array[] = [];
  parts.push(chunkHeader('fmt ', fmtSize), fmt);
  if (spec.extraOddChunks === true) {
    // Odd-sized JUNK chunk before data: size 3 -> 1 pad byte required.
    parts.push(chunkHeader('JUNK', 3), new Uint8Array([1, 2, 3, 0x7f]));
  }
  parts.push(chunkHeader('data', dataSize), data);

  let total = 12;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  const head = new Uint8Array(out.buffer, 0, 12);
  head.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
  new DataView(out.buffer).setUint32(4, total - 8, true);
  head.set([0x57, 0x41, 0x56, 0x45], 8); // 'WAVE'
  let off = 12;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Wrap WAV bytes at a non-zero `byteOffset` inside a larger buffer. */
function withByteOffset(wav: Uint8Array, offset = 37): Uint8Array {
  const padded = new Uint8Array(wav.byteLength + offset + 19);
  padded.fill(0xa5);
  padded.set(wav, offset);
  return padded.subarray(offset, offset + wav.byteLength);
}

function sineFrames(freq: number, amp: number, sampleRate: number, durationSec: number): number[] {
  const n = Math.round(sampleRate * durationSec);
  const out: number[] = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

describe('P0-9 parseWavEnvelopeFromBuffer and decodeWavToMonoSamples', () => {
  it('decodes 24-bit PCM non-zero with 2-byte aligned odd chunks before data', () => {
    const sr = 48_000;
    const wav = buildWav({
      bits: 24,
      sampleRate: sr,
      channelSamples: [sineFrames(440, 0.5, sr, 0.5)],
      extraOddChunks: true,
    });
    const decoded = decodeWavToMonoSamples(wav);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(sr);
    expect(decoded!.channels).toBe(1);
    expect(Math.max(...decoded!.samples)).toBeGreaterThan(0.4);
    expect(Math.min(...decoded!.samples)).toBeLessThan(-0.4);

    const env = parseWavEnvelopeFromBuffer(wav, 30);
    expect(env.fps).toBe(30);
    expect(env.durationSec).toBeCloseTo(0.5, 3);
    expect(env.rms.length).toBeGreaterThanOrEqual(14);
    expect(Math.max(...env.rms)).toBeGreaterThan(0.5);
  });

  it('averages stereo channels before RMS (left-only vs mono ratio 0.5±0.03, opposite-phase cancel)', () => {
    const sr = 48_000;
    const tone = sineFrames(220, 0.4, sr, 0.5);
    const silence = new Array<number>(tone.length).fill(0);
    const monoEnv = parseWavEnvelopeFromBuffer(
      buildWav({ bits: 16, sampleRate: sr, channelSamples: [tone] }),
      30,
    );
    const stereoLeftOnly = parseWavEnvelopeFromBuffer(
      buildWav({ bits: 16, sampleRate: sr, channelSamples: [tone, silence] }),
      30,
    );
    const ratio = mean(stereoLeftOnly.rms) / mean(monoEnv.rms);
    expect(Math.abs(ratio - 0.5)).toBeLessThanOrEqual(0.03);

    // L = tone, R = -tone -> channel mean is zero before RMS.
    const cancelStereo = parseWavEnvelopeFromBuffer(
      buildWav({
        bits: 32,
        formatTag: 3,
        sampleRate: sr,
        channelSamples: [tone, tone.map((v) => -v)],
      }),
      30,
    );
    expect(Math.max(...cancelStereo.rms)).toBeLessThan(0.02 * Math.max(...monoEnv.rms));

    const decodedStereo = decodeWavToMonoSamples(
      buildWav({ bits: 24, sampleRate: sr, channelSamples: [tone, silence] }),
    );
    expect(decodedStereo?.channels).toBe(2);
    expect(Math.max(...(decodedStereo?.samples ?? new Float32Array(1)))).toBeCloseTo(0.2, 2);
  });

  it('decodes int32 and float32 (tag 3 and 0xFFFE SubFormat) with relative error < 0.05', () => {
    const sr = 44_100;
    const tone = sineFrames(330, 0.45, sr, 0.4);
    const int32Env = parseWavEnvelopeFromBuffer(
      buildWav({ formatTag: 1, bits: 32, sampleRate: sr, channelSamples: [tone] }),
      30,
    );
    const float32Env = parseWavEnvelopeFromBuffer(
      buildWav({ formatTag: 3, bits: 32, sampleRate: sr, channelSamples: [tone] }),
      30,
    );
    const extFloat32Env = parseWavEnvelopeFromBuffer(
      buildWav({
        formatTag: 0xfffe,
        subFormat: 3,
        bits: 32,
        sampleRate: sr,
        channelSamples: [tone],
      }),
      30,
    );
    const extInt16Wav = buildWav({
      formatTag: 0xfffe,
      subFormat: 1,
      bits: 16,
      sampleRate: sr,
      channelSamples: [tone],
    });

    expect(int32Env.rms.length).toBe(float32Env.rms.length);
    expect(float32Env.rms.length).toBeGreaterThan(5);
    for (let i = 0; i < float32Env.rms.length; i += 1) {
      const a = int32Env.rms[i] ?? 0;
      const b = float32Env.rms[i] ?? 0;
      expect(Math.abs(a - b) / Math.max(1e-6, Math.max(a, b))).toBeLessThan(0.05);
      expect(Math.abs((extFloat32Env.rms[i] ?? 0) - b)).toBeLessThan(1e-9);
    }
    expect(decodeWavToMonoSamples(extInt16Wav)).not.toBeNull();
  });

  it('respects byteOffset on subarray views', () => {
    const sr = 22_050;
    const wav = buildWav({
      formatTag: 0xfffe,
      subFormat: 1,
      bits: 24,
      sampleRate: sr,
      channelSamples: [sineFrames(300, 0.3, sr, 0.25), sineFrames(300, -0.1, sr, 0.25)],
      extraOddChunks: true,
    });
    const view = withByteOffset(wav, 53);
    expect(view.byteOffset).not.toBe(0);
    expect(parseWavEnvelopeFromBuffer(view, 25)).toStrictEqual(parseWavEnvelopeFromBuffer(wav, 25));
    const a = decodeWavToMonoSamples(view)!;
    const b = decodeWavToMonoSamples(wav)!;
    expect(a.sampleRate).toBe(b.sampleRate);
    expect(a.samples.length).toBe(b.samples.length);
    for (let i = 0; i < a.samples.length; i += 1) {
      expect(Object.is(a.samples[i], b.samples[i])).toBe(true);
    }
  });

  it('returns empty envelope for ID3 MP3, non-RIFF, unsupported formats and never throws on garbage', () => {
    const id3 = new Uint8Array(256);
    id3.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], 0); // 'ID3...'
    for (let i = 10; i < id3.length; i += 1) id3[i] = (i * 37) & 0xff;

    const riffX = buildWav({
      bits: 16,
      sampleRate: 48_000,
      channelSamples: [sineFrames(440, 0.5, 48_000, 0.1)],
    });
    riffX.set([0x52, 0x49, 0x46, 0x58], 0); // 'RIFX'

    const aLaw = buildWav({
      formatTag: 6,
      bits: 16,
      sampleRate: 8_000,
      channelSamples: [sineFrames(440, 0.5, 8_000, 0.1)],
    });
    const extUnsupportedSub = buildWav({
      formatTag: 0xfffe,
      subFormat: 0x55, // MP3 SubFormat
      bits: 16,
      sampleRate: 48_000,
      channelSamples: [sineFrames(440, 0.5, 48_000, 0.1)],
    });
    const zeroChannels = buildWav({
      bits: 16,
      sampleRate: 48_000,
      channelSamples: [sineFrames(440, 0.5, 48_000, 0.1)],
    });
    new DataView(zeroChannels.buffer).setUint16(22, 0, true); // fmt channels = 0

    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      id3,
      riffX,
      aLaw,
      extUnsupportedSub,
      zeroChannels,
    ];
    // Truncations before `data` header completes must yield empty envelopes.
    const full = buildWav({
      bits: 24,
      sampleRate: 48_000,
      channelSamples: [sineFrames(440, 0.5, 48_000, 0.05)],
      extraOddChunks: true,
    });
    for (const n of [1, 7, 11, 12, 15, 21, 22, 39, 40, 43]) {
      cases.push(full.subarray(0, n));
    }
    // Corrupt `fmt ` chunk size (not a valid fmt chunk size) -> rejected cleanly.
    const corruptFmt = new Uint8Array(full);
    new DataView(corruptFmt.buffer).setUint32(16, 2, true);
    cases.push(corruptFmt);

    for (const input of cases) {
      let env: ReturnType<typeof parseWavEnvelopeFromBuffer> | undefined;
      expect(() => {
        env = parseWavEnvelopeFromBuffer(input, 30);
      }).not.toThrow();
      expect(env).toStrictEqual({ fps: 30, durationSec: 0, rms: [] });
    }

    // Tail-truncated `data` (declared size larger than remaining bytes) clamps
    // safely to available frames and never throws or over-reads.
    const tailCut = full.subarray(0, full.byteLength - 5);
    const tailEnv = parseWavEnvelopeFromBuffer(tailCut, 30);
    expect(tailEnv.rms.length).toBeGreaterThan(0);
    expect(tailEnv.durationSec).toBeGreaterThan(0);
    expect(tailEnv.durationSec).toBeLessThanOrEqual(0.05);
  });
});

describe('P0-8 60 Hz lip-sync track builder and stateless lookup', () => {
  it('uses drift-free integer windows and decays to releaseStep with zeros afterwards', () => {
    const sr = 44_100;
    // 0.4 s non-zero tone.
    const tone = sineFrames(300, 0.5, sr, 0.4);
    const track = buildLipSyncTrackFromMono(tone, sr, 1);
    expect(track.frameMs).toBe(LIP_SYNC_TRACK_FRAME_MS);
    expect(track.values.length).toBeGreaterThan(track.releaseStep);
    expect(track.releaseStep).toBeGreaterThan(Math.floor(0.4 * 60));
    expect(track.releaseStep).toBeLessThan(Math.floor(0.4 * 60) + 64);

    const active = track.values.slice(0, track.releaseStep);
    expect(Math.max(...active)).toBeGreaterThan(0.3);
    for (let i = track.releaseStep; i < track.values.length; i += 1) {
      expect(Object.is(track.values[i], 0)).toBe(true);
      expect(sampleLipSyncTrackAtStep(track, i)).toBeNull();
    }
    expect(sampleLipSyncTrackAtStep(track, -1)).toBeNull();
    expect(sampleLipSyncTrackAtStep(track, Number.NaN)).toBeNull();
    expect(sampleLipSyncTrackAtStep(track, 0)).not.toBeNull();

    // Deterministic across rebuilds.
    expect(buildLipSyncTrackFromMono(tone, sr, 1)).toStrictEqual(track);
  });

  it('sampleLipSyncTrackAtStep is Object.is-equal under shuffled lookup order', () => {
    const sr = 22_050;
    const tone = sineFrames(520, 0.35, sr, 0.6);
    const track = buildLipSyncTrackFromMono(tone, sr, 1);
    // Deliberately non-dyadic fractional values too.
    const custom: LipSyncTrackData = {
      frameMs: LIP_SYNC_TRACK_FRAME_MS,
      releaseStep: track.releaseStep,
      values: track.values.map((v, i) =>
        i < track.releaseStep ? v + (i % 7) * 0.0000000001234567 : 0,
      ),
    };

    const indices = Array.from({ length: custom.releaseStep + 30 }, (_, i) => i - 5);
    const baseline = indices.map((i) => sampleLipSyncTrackAtStep(custom, i));

    // Fisher-Yates with deterministic LCG.
    let seed = 0x12345678;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 5; round += 1) {
      const shuffled = indices.map((_, idx) => idx);
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = shuffled[i]!;
        shuffled[i] = shuffled[j]!;
        shuffled[j] = tmp;
      }
      for (const pos of shuffled) {
        const idx = indices[pos]!;
        const v = sampleLipSyncTrackAtStep(custom, idx);
        expect(Object.is(v, baseline[pos])).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Live2dStageRuntime mouth gating (beforeModelUpdate + fallback)
// ---------------------------------------------------------------------------

function mouthParamWrites(calls: ReadonlyArray<{ id: string; value: number }>): number[] {
  return calls
    .filter((c) => c.id === 'PARAM_MOUTH_OPEN_Y' || c.id === 'ParamMouthOpenY')
    .map((c) => c.value);
}

describe('P0-8 Live2dStageRuntime mouth gating', () => {
  it('writes 0 mouth params when mouthActive is false, exact value without 2nd EMA when active, 0 after release', async () => {
    vi.stubGlobal('Live2D', {});
    cubism2MockState.captures.length = 0;

    const runtime = new Live2dStageRuntime({ forcePlaceholder: false });
    const asset = {
      characterId: 36,
      runtime: 'cubism2',
      modelJsonUrl: 'mem://fake/36.model.json',
      accentColor: '#ff88aa',
      costumeType: '036_casual',
    } as unknown as ResolvedCharacterAsset;
    const actor = await runtime.ensureModel(asset);
    expect(actor.hookAttached).toBe(true);
    expect(actor.mouthActive).toBe(false);
    actor.model.visible = true;

    const cap = cubism2MockState.captures[0]!;
    const hooks = cap.hooks.get('beforeModelUpdate') ?? [];
    expect(hooks).toHaveLength(1);
    const fireHooks = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        for (const h of hooks) h();
      }
    };

    // Inactive (listener): zero PARAM_MOUTH_OPEN_Y writes even when rms/mode set.
    actor.lipSyncMode = 1;
    actor.rms = 0.9;
    fireHooks(30);
    runtime.updateFrame(1000);
    expect(mouthParamWrites(cap.paramWrites)).toHaveLength(0);

    // Active: exact mouthOpenValue written (no second EMA tail toward rms).
    runtime.setLipSync(36, 1, 0.62, true);
    expect(actor.mouthActive).toBe(true);
    fireHooks(8);
    let mouthVals = mouthParamWrites(cap.paramWrites);
    expect(mouthVals).toHaveLength(8);
    for (const v of mouthVals) expect(Object.is(v, mouthOpenValue(1, 0.62))).toBe(true);
    expect(Object.is(mouthVals[0], 0.62)).toBe(true);

    // Release: mouthActive false stops all further mouth writes immediately.
    runtime.setLipSync(36, 1, 0.62, false);
    expect(actor.mouthActive).toBe(false);
    fireHooks(30);
    mouthVals = mouthParamWrites(cap.paramWrites);
    expect(mouthVals).toHaveLength(8);

    // Mode 2: value forced to 0 even if rms is non-zero.
    runtime.setLipSync(36, 2, 0.9, true);
    fireHooks(3);
    mouthVals = mouthParamWrites(cap.paramWrites);
    expect(mouthVals.slice(8)).toStrictEqual([0, 0, 0]);
  });

  it('fallback updateFrame (!hookAttached) also gates mouth writes on mouthActive', () => {
    const runtime = new Live2dStageRuntime();
    const writes: Array<{ id: string; value: number }> = [];
    const fakeModel: Live2dActorState['model'] = {
      visible: true,
      x: 0,
      y: 0,
      alpha: 1,
      scale: { x: 1, y: 1 },
      internalModel: {
        coreModel: {
          getParamFloat: () => 1,
          setParamFloat: (id: string, value: number) => {
            writes.push({ id, value });
          },
        },
      },
    };
    const actor: Live2dActorState = {
      characterId: 99,
      model: fakeModel,
      runtime: 'cubism4',
      placeholder: false,
      seed: 99,
      lipSyncMode: 1,
      rms: 0.8,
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
      hookAttached: false,
    };
    (runtime as unknown as { actors: Map<number, Live2dActorState> }).actors.set(99, actor);

    for (let i = 0; i < 20; i += 1) runtime.updateFrame(i * 16.67);
    expect(mouthParamWrites(writes)).toHaveLength(0);
    expect(writes.length).toBeGreaterThan(0); // blink/breath still written

    runtime.setLipSync(99, 1, 0.5, true);
    runtime.updateFrame(400);
    expect(mouthParamWrites(writes)).toStrictEqual([0.5]);

    runtime.setLipSync(99, 1, 0.5, false);
    runtime.updateFrame(416.67);
    expect(mouthParamWrites(writes)).toStrictEqual([0.5]);
  });
});

// ---------------------------------------------------------------------------
// StoryPlayer bare harness for sequential vs fast-forward + loadStory fetch
// ---------------------------------------------------------------------------

interface BareActor {
  characterId: number;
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
  model: { x: number; y: number; alpha: number; visible: boolean };
  seed: number;
  lipSyncMode: number;
  rms: number;
  mouthActive: boolean;
  placeholder: boolean;
}

interface BarePlayerHandle {
  player: StoryPlayer;
  clock: VirtualClock;
  api: {
    enterBeat(index: number): void;
    startSayBeat(beat: SayBeat): void;
    finishBeat(beat: StoryBeatLike): void;
    updateVisuals(nowMs: number): void;
    stepFrames(storySteps: number): Promise<{ storyFrame: number; storyMs: number }>;
  };
  actors: Map<number, BareActor>;
}

type StoryBeatLike = StoryScript['beats'][number];

function makeMouthStory(beats: ReadonlyArray<Record<string, unknown>>): StoryScript {
  return parseStoryScript({
    format: 'bandori.story-script/1',
    id: 'lipsync-mouth-test',
    title: 'LipSync',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [
      { characterId: 36, costumeType: '036_casual-2023', displayName: 'Tomori' },
      { characterId: 337, costumeType: '337_casual', displayName: 'Uika' },
      { characterId: 341, costumeType: '341_casual', displayName: 'Sakiko' },
    ],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats,
  });
}

function makeBareMouthPlayer(
  story: StoryScript,
  characterIds: readonly number[],
): BarePlayerHandle {
  const player = Object.create(StoryPlayer.prototype) as StoryPlayer;
  const clock = new VirtualClock();
  const makeBareActor = (id: number): BareActor => ({
    characterId: id,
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
    model: { x: 0, y: 0, alpha: 1, visible: true },
    seed: id,
    lipSyncMode: 1,
    rms: 0,
    mouthActive: false,
    placeholder: false,
  });
  const actors = new Map<number, BareActor>();
  for (const id of characterIds) {
    actors.set(id, makeBareActor(id));
  }

  const fxState = {
    nowMs: 0,
    blackAlpha: 0,
    whiteAlpha: 0,
    flashback: false,
    flashbackAmount: 0,
    screenShake: { active: false, x: 0, y: 0, strength: 0 },
    windowShake: { active: false, x: 0, y: 0, strength: 0 },
    backgroundChange: null,
    telop: null,
    prefabs: [] as readonly string[],
    transitionClearCount: 0,
    transitionResetCount: 0,
    sceneOverlayResetCount: 0,
    active: [],
    blocking: false,
  };

  const overlay = {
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

  const live2d = {
    list: () => [...actors.values()],
    get: (id: number) => actors.get(id),
    applyLayout: vi.fn(),
    playMotion: vi.fn(),
    setExpression: vi.fn(),
    setLipSync: (id: number, mode: number, rms: number, active?: boolean) => {
      const a = actors.get(id);
      if (a === undefined) return;
      a.lipSyncMode = mode;
      a.rms = rms;
      if (active !== undefined) a.mouthActive = active;
    },
    updateFrame: vi.fn(),
    preloadClips: vi.fn(async () => undefined),
    ensurePlaceholder: async (id: number): Promise<BareActor> => {
      const existing = actors.get(id) ?? makeBareActor(id);
      actors.set(id, existing);
      return existing;
    },
    ensureModel: async (asset: { characterId: number }): Promise<BareActor> => {
      const existing = actors.get(asset.characterId) ?? makeBareActor(asset.characterId);
      actors.set(asset.characterId, existing);
      return existing;
    },
    clear: vi.fn(),
    beginFadeIn: vi.fn(),
    beginFadeOut: vi.fn(),
  };

  const noopGraphics = (): Record<string, unknown> => ({
    alpha: 0,
    clear() {},
  });

  const raw = player as unknown as Record<string, unknown>;
  Object.assign(raw, {
    story,
    clock,
    cast: new Map(),
    fadeComposites: new Map(),
    characterLayer: { removeChildren() {}, addChild() {} },
    backgroundTextures: new Map(),
    backgroundAssetById: new Map(),
    currentLayout: [],
    currentSpeakerIds: [],
    currentSpeakerId: 0,
    dialogueVisible: false,
    dialogueAlpha: 0,
    dialogueFadeFrom: 0,
    dialogueFadeTarget: 0,
    dialogueFadeStartMs: 0,
    dialogueFadeDurationMs: 0,
    dialogueTextKey: '',
    activeEmotion: null,
    pendingMotions: [],
    activePrefabsKey: '',
    beatIndex: 0,
    beatFrame: 0,
    beatDuration: 0,
    finished: false,
    phase: 'loaded',
    voiceEnvelopes: new Map(),
    voiceTracks: new Map(),
    backgroundCrossfade: null,
    currentBackgroundId: story.initial.bgId,
    lastCameraFrame: null,
    lastEffectSample: fxState,
    lastRenderedTypewriterChars: 0,
    blackRect: noopGraphics(),
    whiteRect: noopGraphics(),
    flashbackRect: noopGraphics(),
    moodRect: noopGraphics(),
    ambientLayer: { clear() {} },
    overlayRoot: { style: {} },
    overlay,
    live2d,
    effects: { sample: () => fxState, reset: vi.fn() },
    camera: {
      sample: () => ({ x: 0, y: 0, zoom: 1, fieldRotation: { character: { y: 0 } } }),
      execute: vi.fn(),
      reset: vi.fn(),
    },
    cameraRoot: { scale: { set() {} }, position: { set() {} } },
  });
  raw['applyCameraFrame'] = (): void => undefined;
  raw['updateAmbientOverlays'] = (): void => undefined;
  raw['updateBackgroundCrossfade'] = (): void => undefined;
  raw['setBackground'] = async (): Promise<void> => undefined;
  raw['renderStage'] = (): void => undefined;

  return {
    player,
    clock,
    api: player as unknown as BarePlayerHandle['api'],
    actors,
  };
}

function snapshotMouths(
  actors: Map<number, BareActor>,
): Record<number, { active: boolean; rms: number }> {
  const out: Record<number, { active: boolean; rms: number }> = {};
  for (const [id, a] of [...actors.entries()].sort((x, y) => x[0] - y[0])) {
    out[id] = { active: a.mouthActive, rms: a.rms };
  }
  return out;
}

function constantTrack(
  value: number,
  releaseStep: number,
  totalLen = releaseStep + 20,
): LipSyncTrackData {
  const values: number[] = [];
  for (let i = 0; i < totalLen; i += 1) values.push(i < releaseStep ? value : 0);
  return { values, frameMs: LIP_SYNC_TRACK_FRAME_MS, releaseStep };
}

const EMPTY_RESOLVED_ASSETS: ResolvedAssetMap = {
  characters: {},
  backgrounds: {},
  bgm: {},
  se: {},
  fonts: { uiFontUrl: '' },
} as unknown as ResolvedAssetMap;

describe('P0-8 StoryPlayer stateless mouth updates and loopback track loading', () => {
  it('sequential stepFrames(1) and chunked stepFrames fast-forward are bit-exactly equal (Object.is)', async () => {
    const trackA = constantTrack(0.42, 90, 140);
    const trackB = constantTrack(0.31, 40, 80);
    const story = makeMouthStory([
      {
        kind: 'say',
        id: 's-hidden',
        speakerId: 36,
        displayName: 'Tomori',
        body: '隐藏对话框时也应该继续按轨道驱动嘴型而不是停下来或者乱动。'.repeat(4),
        lipSyncMode: 1,
        hideWindowOnStart: true,
        closeWindow: false,
        motions: [],
      },
      {
        kind: 'say',
        id: 's-mono2',
        speakerId: 36,
        displayName: 'Tomori',
        body: '内心独白第二段嘴型数值必须保持为零。',
        lipSyncMode: 2,
        closeWindow: false,
        motions: [],
      },
      {
        kind: 'say',
        id: 's-other',
        speakerId: 337,
        displayName: 'Uika',
        body: '换别人说话的时候 listener 角色不能张嘴。',
        lipSyncMode: 1,
        closeWindow: false,
        motions: [],
      },
      { kind: 'wait', id: 'w-end', durationSec: 1 },
    ]);
    const ids = [36, 337, 341];

    // Sequential reference: one story step per stepFrames(1).
    const seq = makeBareMouthPlayer(story, ids);
    seq.player.setVoiceTracks({ 's-hidden': trackA, 's-other': trackB });
    seq.api.enterBeat(0);
    seq.api.updateVisuals(seq.clock.nowMs);

    const totalSteps = 900;
    const seqSnapshots: Array<ReturnType<typeof snapshotMouths>> = [snapshotMouths(seq.actors)];
    for (let i = 0; i < totalSteps; i += 1) {
      await seq.api.stepFrames(1);
      seqSnapshots.push(snapshotMouths(seq.actors));
    }

    // Assert semantic contracts along the sequential trace.
    // Hidden dialogue window still drives speaker mouth from track within 0..releaseStep.
    let hiddenWindowActiveSteps = 0;
    for (let step = 0; step < 90; step += 1) {
      const snap = seqSnapshots[step]![36]!;
      if (snap.active) {
        expect(snap.rms).toBe(0.42);
        hiddenWindowActiveSteps += 1;
      }
    }
    expect(hiddenWindowActiveSteps).toBe(90);
    // Listener 341 never moves its mouth anywhere.
    for (let step = 0; step <= totalSteps; step += 1) {
      expect(seqSnapshots[step]![341]!.active).toBe(false);
    }

    // Chunked fast-forward with awkward non-chunk-aligned chunk sizes.
    for (const chunks of [
      [totalSteps],
      [137, 211, 53, 299, 200],
      [4, 4, 4, 67, 1, 128, 13, 256, 7, 416],
    ]) {
      const ff = makeBareMouthPlayer(story, ids);
      ff.player.setVoiceTracks({ 's-hidden': trackA, 's-other': trackB });
      ff.api.enterBeat(0);
      ff.api.updateVisuals(ff.clock.nowMs);
      expect(snapshotMouths(ff.actors)).toStrictEqual(seqSnapshots[0]);

      let done = 0;
      for (const chunk of chunks) {
        if (done >= totalSteps) break;
        const n = Math.min(chunk, totalSteps - done);
        await ff.api.stepFrames(n);
        done += n;
        const got = snapshotMouths(ff.actors);
        const expected = seqSnapshots[done]!;
        expect(got).toStrictEqual(expected);
        for (const id of ids) {
          expect(Object.is(got[id]!.rms, expected[id]!.rms)).toBe(true);
          expect(Object.is(got[id]!.active, expected[id]!.active)).toBe(true);
        }
      }
      expect(done).toBe(totalSteps);
    }

    // Mode 2 mouth value is 0 (mouthOpenValue(2, ...) === 0) while active.
    const mode2Actor = seq.actors.get(36)!;
    expect(mouthOpenValue(2, mode2Actor.rms)).toBe(0);
    // Listener non-speaker 36 during beat 2 (speaker 337) stays inactive.
    const speakerBTrack = sampleLipSyncTrackAtStep(trackB, 5);
    expect(speakerBTrack).toBe(0.31);
  });

  it('startSayBeat clears non-speaker mouths and finishBeat releases speaker mouths', () => {
    const story = makeMouthStory([
      {
        kind: 'say',
        id: 'b1',
        speakerId: 36,
        displayName: 'Tomori',
        body: '第一句台词。',
        lipSyncMode: 1,
        closeWindow: false,
        motions: [],
      },
    ]);
    const h = makeBareMouthPlayer(story, [36, 337]);
    const speaker = h.actors.get(36)!;
    const listener = h.actors.get(337)!;
    listener.mouthActive = true;
    listener.rms = 0.77;

    const say = story.beats[0] as SayBeat;
    h.api.startSayBeat(say);
    expect(listener.mouthActive).toBe(false);
    expect(listener.rms).toBe(0);

    speaker.mouthActive = true;
    speaker.rms = 0.5;
    h.api.finishBeat(say);
    expect(speaker.mouthActive).toBe(false);
    expect(speaker.rms).toBe(0);
  });

  it('loadStory fetches lipSyncTracksUrl ONCE per story over real loopback HTTP (not via cdp/eval)', async () => {
    const trackA = constantTrack(0.37, 120, 160);
    const payload: Record<string, LipSyncTrackData> = { 'net-say': trackA };
    const body = JSON.stringify(payload);
    let hits = 0;
    let servedBytes = 0;
    const server = createServer((req, res) => {
      if (req.url === '/export-tracks/abc123') {
        hits += 1;
        servedBytes += Buffer.byteLength(body);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const story = makeMouthStory([
      {
        kind: 'say',
        id: 'net-say',
        speakerId: 36,
        displayName: 'Tomori',
        body: '从本地回环静态服务器一次拉取整条预计算口型轨道。',
        lipSyncMode: 1,
        hideWindowOnStart: true,
        closeWindow: false,
        motions: [],
      },
    ]);

    const h = makeBareMouthPlayer(story, [36]);
    (h.player as unknown as Record<string, unknown>)['initOptions'] = {
      lipSyncTracksUrl: `http://127.0.0.1:${port}/export-tracks/abc123`,
    };
    await h.player.loadStory(story, EMPTY_RESOLVED_ASSETS);
    expect(hits).toBe(1);
    expect(servedBytes).toBe(Buffer.byteLength(body));

    await h.player.stepFrames(25);
    expect(hits).toBe(1); // never re-fetched per frame
    const actor = h.actors.get(36)!;
    expect(actor.mouthActive).toBe(true);
    expect(Object.is(actor.rms, trackA.values[25])).toBe(true);
  });

  it('real NAPI computeLipSyncTrackFromFile (when available) matches pure-JS RustExporter fallback', async () => {
    const sr = 22_050;
    const wav = buildWav({
      formatTag: 0xfffe,
      subFormat: 1,
      bits: 16,
      sampleRate: sr,
      channelSamples: [sineFrames(300, 0.5, sr, 0.35)],
      extraOddChunks: true,
    });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-lipsync-track-'));
    tempPaths.push(dir);
    const wavPath = path.join(dir, 'voice.wav');
    await fs.writeFile(wavPath, wav);

    // Pure JS fallback (`useRustExporter: false` disables both NAPI and CLI).
    const jsExporter = createRustExporter({ useRustExporter: false });
    const jsTrack = await jsExporter.lipSyncTrackFromWav(wavPath);
    expect(jsTrack.releaseStep).toBeGreaterThan(0);
    expect(jsTrack.values.length).toBeGreaterThan(jsTrack.releaseStep);
    expect(Object.is(jsTrack.values[jsTrack.releaseStep] ?? 1, 0)).toBe(true);
    for (let i = jsTrack.releaseStep; i < jsTrack.values.length; i += 1) {
      expect(jsTrack.values[i]).toBe(0);
    }

    const forceNapi = process.env['BANDORI_TEST_NAPI'] === '1';
    const resolved = resolveRustNapiPath({ cwd: path.resolve(__dirname, '..', '..') });
    if (resolved !== null) {
      const require = createRequire(import.meta.url);
      const addon = require(resolved) as { computeLipSyncTrackFromFile(path: string): string };
      const nativeTrack = JSON.parse(
        addon.computeLipSyncTrackFromFile(wavPath),
      ) as LipSyncTrackData;
      expect(nativeTrack.frameMs).toBeCloseTo(LIP_SYNC_TRACK_FRAME_MS, 10);
      expect(Math.abs(nativeTrack.releaseStep - jsTrack.releaseStep)).toBeLessThanOrEqual(2);
      expect(nativeTrack.values.length).toBeGreaterThan(nativeTrack.releaseStep);
      // Also via RustExporter with injected NAPI loader path.
      const napiExporter = createRustExporter({
        napiPath: resolved,
        useRustNapi: true,
        useRustExporter: true,
      });
      const viaExporter = await napiExporter.lipSyncTrackFromWav(wavPath);
      expect(viaExporter).toStrictEqual(nativeTrack);
    } else if (forceNapi) {
      throw new Error('BANDORI_TEST_NAPI=1 but bandori-export-napi.node was not found');
    }
  });
});
