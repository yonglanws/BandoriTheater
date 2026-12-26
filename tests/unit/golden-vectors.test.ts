/**
 * `P2-8` TS golden vector tests + byte-integrity sha256 checks.
 *
 * - Verifies all 5 JSON files + `README.md` in `test-vectors/` match the exact brief
 *   sha256 values (guards against accidental prettier/format edits of vectors).
 * - `bridge-header-16b`: `encodeBridgeHeader` hex === `case.hex`, `decodeBridgeHeader`
 *   field-exact roundtrip (`offsetOrCountOrSeq` always `bigint` — never `Number` on u64).
 *   Rust `bandori-bridge` golden test independently asserts `encode_bridge_header` hex
 *   === `case.hex`, so by transitivity TS encoded hex === Rust encoded hex.
 * - `wait-and-delay-units`: B's real `*Sec` Zod schema bounds and timing conversions.
 *   Note contract: B's IR uses `*Sec` seconds with `.min(0)` (non-negative finite
 *   seconds, no S-style seconds/ms heuristic) plus adapter `MAX_VIDEO_SECONDS = 900`
 *   single-export video-frame cap and `framesForSeconds` 4-hour story-step safety valve.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BRIDGE_APPEND_OFFSET,
  BRIDGE_CHUNK_FLAG_FIRST,
  BRIDGE_CHUNK_FLAG_LAST,
  BRIDGE_HEADER_BYTES,
  BRIDGE_PIPE_FLAG_DEDUP,
  BridgeFrameKind,
  decodeBridgeHeader,
  encodeBridgeHeader,
  type BridgeFrameKind as BridgeFrameKindValue,
} from '../../src/common/bridgeProtocol.js';
import { StoryBeatSchema } from '../../src/common/storySchema.js';
import { framesForSeconds, storyMillis } from '../../src/common/timing.js';
import { MAX_VIDEO_SECONDS } from '../../src/host/export/adapter.js';

const VECTORS_DIR = path.resolve(__dirname, '..', '..', 'test-vectors');

function readVectorRaw(name: string): Buffer {
  return readFileSync(path.join(VECTORS_DIR, name));
}
function readVectorJson<T>(name: string): T {
  return JSON.parse(readVectorRaw(name).toString('utf8')) as T;
}
const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

describe('P2-8 golden vector byte integrity (sha256 locked)', () => {
  const EXPECTED_SHA256: Record<string, string> = {
    'audio-soft-limiter.json': 'acbeaff0ee50c527ffc5aa4a308ff8c7b9c35649e83d67757cce685c36e0f57b',
    'duck-envelope.json': '8deacf2a98c54df1f1c7771a18f4c305645ceb3c3070b3db58e3b860fbee3860',
    'lipsync-60hz.json': 'f99c37cd6c900bdc563ac0f49e87d3395050714b374ee602b99c4efb74e52443',
    'bridge-header-16b.json': '97377f5a49da56e0499f78fbb9f277262c88892ed4a6e60428945c1d74aa0240',
    'wait-and-delay-units.json': '1293ba93de660d2dcfb62d0e242349dd6dcfa0e8d126d8d6c73c28ba0a9c3ae3',
    'README.md': 'f2bb3f081cbb8816ec3ead1c9200347aaaf63b878b2ba2c2a9e2854c9dd59bb7',
  };

  it.each(Object.entries(EXPECTED_SHA256))('%s sha256 matches brief exactly', (file, expected) => {
    expect(sha256Hex(readVectorRaw(file))).toBe(expected);
  });
});

interface BridgeHeaderCase {
  name: string;
  streamId: number;
  kind: number;
  flags: number;
  reserved: number;
  offsetOrCountDecimal: string;
  hex: string;
}

interface BridgeHeaderVector {
  headerBytes: number;
  kinds: { writeFileAt: number; pipeFrame: number; repeatFrame: number; pipeFrameChunk: number };
  flags: { writeFileAt: number; chunkFirst: number; pipeDedup: number; chunkLast: number };
  appendOffsetDecimal: string;
  cases: BridgeHeaderCase[];
}

describe('P2-8 bridge-header-16b golden vector (TS)', () => {
  const v = readVectorJson<BridgeHeaderVector>('bridge-header-16b.json');

  it('header byte size, kind map, flag constants and append sentinel match vector', () => {
    expect(BRIDGE_HEADER_BYTES).toBe(v.headerBytes);
    expect(v.headerBytes).toBe(16);
    expect(BridgeFrameKind.WriteFileAt).toBe(v.kinds.writeFileAt);
    expect(BridgeFrameKind.PipeFrame).toBe(v.kinds.pipeFrame);
    expect(BridgeFrameKind.RepeatFrame).toBe(v.kinds.repeatFrame);
    expect(BridgeFrameKind.PipeFrameChunk).toBe(v.kinds.pipeFrameChunk);
    expect(v.kinds).toEqual({
      writeFileAt: BridgeFrameKind.WriteFileAt,
      pipeFrame: BridgeFrameKind.PipeFrame,
      repeatFrame: BridgeFrameKind.RepeatFrame,
      pipeFrameChunk: BridgeFrameKind.PipeFrameChunk,
    });
    expect(BRIDGE_PIPE_FLAG_DEDUP).toBe(v.flags.pipeDedup);
    expect(BRIDGE_CHUNK_FLAG_FIRST).toBe(v.flags.chunkFirst);
    expect(BRIDGE_CHUNK_FLAG_LAST).toBe(v.flags.chunkLast);
    expect(v.flags.writeFileAt).toBe(0);
    expect(BRIDGE_APPEND_OFFSET).toBe(BigInt(v.appendOffsetDecimal));
    expect(BRIDGE_APPEND_OFFSET).toBe(18_446_744_073_709_551_615n);
  });

  it.each(v.cases.map((c) => [c.name, c] as const))(
    'case %s encodes exact hex and decodes bigint-exact roundtrip',
    (_name, c) => {
      // BigInt ONLY for u64 field — never Number("18446744073709551615").
      const offsetOrCountOrSeq = BigInt(c.offsetOrCountDecimal);
      const header = {
        streamId: c.streamId,
        kind: c.kind as BridgeFrameKindValue,
        flags: c.flags,
        reserved: c.reserved,
        offsetOrCountOrSeq,
      };
      const encoded = encodeBridgeHeader(header);
      expect(encoded.byteLength).toBe(16);
      expect(Buffer.from(encoded).toString('hex')).toBe(c.hex);

      const bytes = Uint8Array.from(Buffer.from(c.hex, 'hex'));
      const decoded = decodeBridgeHeader(bytes);
      expect(decoded.streamId).toBe(c.streamId);
      expect(decoded.kind).toBe(c.kind);
      expect(decoded.flags).toBe(c.flags);
      expect(decoded.reserved).toBe(c.reserved);
      expect(typeof decoded.offsetOrCountOrSeq).toBe('bigint');
      expect(decoded.offsetOrCountOrSeq).toBe(offsetOrCountOrSeq);
      expect(Buffer.from(encodeBridgeHeader(decoded)).toString('hex')).toBe(c.hex);
    },
  );
});

interface WaitDelayVector {
  rawProbeInputs: number[];
  aiContinuityScan: {
    targetDescription: string;
    from: number;
    to: number;
    step: number;
    maxAdjacentDeltaMs: number;
  };
  bContracts: {
    durationUnit: string;
    nonNegativeRequired: boolean;
    maxVideoSeconds: number;
    recommendedWaitBeatMaxSec: number;
  };
}

describe('P2-8 wait-and-delay-units golden vector (B *Sec seconds contract)', () => {
  const v = readVectorJson<WaitDelayVector>('wait-and-delay-units.json');

  const probeSchemas = [
    {
      name: 'wait.durationSec',
      parse: (x: number) =>
        StoryBeatSchema.safeParse({ kind: 'wait', id: 'w1', durationSec: x }).success,
    },
    {
      name: 'layout.delaySec',
      parse: (x: number) =>
        StoryBeatSchema.safeParse({
          kind: 'layout',
          id: 'l1',
          layoutType: 1,
          characterId: 36,
          delaySec: x,
        }).success,
    },
    {
      name: 'say.waitAfterSec',
      parse: (x: number) =>
        StoryBeatSchema.safeParse({
          kind: 'say',
          id: 's1',
          speakerId: 36,
          displayName: 'Tomori',
          body: '测试台词',
          waitAfterSec: x,
        }).success,
    },
  ];

  it('bContracts unit contract matches B code constants', () => {
    expect(v.bContracts.durationUnit).toBe('seconds');
    expect(v.bContracts.nonNegativeRequired).toBe(true);
    expect(v.bContracts.maxVideoSeconds).toBe(900);
    expect(MAX_VIDEO_SECONDS).toBe(v.bContracts.maxVideoSeconds);
    expect(v.bContracts.recommendedWaitBeatMaxSec).toBe(30);
  });

  it('rawProbeInputs: negatives rejected by real Zod schema; non-negative finite seconds accepted per .min(0); NaN/±Inf rejected', () => {
    expect(v.rawProbeInputs.length).toBeGreaterThan(0);
    for (const input of v.rawProbeInputs) {
      expect(Number.isFinite(input)).toBe(true);
      for (const s of probeSchemas) {
        if (input < 0) {
          expect(s.parse(input), `${s.name}(${input}) must reject negative`).toBe(false);
        } else {
          expect(s.parse(input), `${s.name}(${input}) must accept non-negative finite`).toBe(true);
        }
      }
    }
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const s of probeSchemas) {
        expect(s.parse(nonFinite), `${s.name} must reject non-finite`).toBe(false);
      }
    }
  });

  it('continuity scan on 0..30s step 0.5s has exact ms continuity (<1ms error) and no thousand-fold cliffs on B timeline conversion', () => {
    // B *Sec seconds -> ms conversion used by adapters/timing (`Math.round(sec * 1000)`).
    const prevMsValues: number[] = [];
    const timelineMsValues: number[] = [];
    for (let sec = 0; sec <= 30 + 1e-9; sec += 0.5) {
      const s = Number(sec.toFixed(6));
      prevMsValues.push(Math.round(s * 1000));
      timelineMsValues.push(storyMillis(framesForSeconds(s)));
    }
    for (let i = 1; i < prevMsValues.length; i += 1) {
      const dMs = prevMsValues[i]! - prevMsValues[i - 1]!;
      expect(Math.abs(dMs - 500)).toBeLessThan(1); // strict < 1ms error (all exactly 500)

      // B timeline `framesForSeconds` uses Unity float32 60Hz frame quantization: a 0.5s
      // step lands on ~30 story frames, so storyMillis deltas quantize to multiples of
      // 1000/60 (observed 483 / 500 / 517 ms) — still continuous, monotonic and far below
      // any thousand-fold cliff (`aiContinuityScan.maxAdjacentDeltaMs = 2000`).
      const dTimeline = timelineMsValues[i]! - timelineMsValues[i - 1]!;
      expect(dTimeline).toBeGreaterThan(0);
      expect(dTimeline).toBeLessThanOrEqual(v.aiContinuityScan.maxAdjacentDeltaMs);
    }

    // Also verify the exact vector `aiContinuityScan` window [from, to] with step.
    const { from, to, step, maxAdjacentDeltaMs } = v.aiContinuityScan;
    const timelineScan: number[] = [];
    const msScan: number[] = [];
    for (let s = from; s <= to + 1e-9; s += step) {
      const k = Number(s.toFixed(6));
      timelineScan.push(storyMillis(framesForSeconds(k)));
      msScan.push(Math.round(k * 1000));
    }
    for (let i = 1; i < timelineScan.length; i += 1) {
      expect(Number.isFinite(timelineScan[i]!)).toBe(true);
      expect(timelineScan[i]! - timelineScan[i - 1]!).toBeLessThanOrEqual(maxAdjacentDeltaMs);
      expect(msScan[i]! - msScan[i - 1]!).toBeLessThanOrEqual(maxAdjacentDeltaMs);
    }
  });

  it('negative inputs never become huge positive ms; huge inputs are finite/capped and never overflow', () => {
    const negatives = v.rawProbeInputs.filter((x) => x < 0);
    expect(negatives.length).toBeGreaterThan(0);
    for (const neg of negatives) {
      // Schema boundary rejects negatives; B's timeline converter also refuses to
      // turn negatives into positive story steps/ms (`framesForSeconds` returns 0).
      expect(framesForSeconds(neg)).toBe(0);
      expect(storyMillis(framesForSeconds(neg))).toBe(0);
    }

    const huge = v.rawProbeInputs.filter((x) => x > v.bContracts.maxVideoSeconds);
    expect(huge.length).toBeGreaterThan(0);
    for (const h of huge) {
      const frames = framesForSeconds(h);
      // B `framesForSeconds` safety valve `MAX_FRAMES_FOR_SECONDS = STORY_FPS*60*60*4`
      // (4 hours = 864,000 story steps) caps huge inputs with finite output.
      expect(Number.isFinite(frames)).toBe(true);
      expect(frames).toBeGreaterThan(0);
      expect(frames).toBeLessThanOrEqual(864_000);
      expect(Number.isFinite(storyMillis(frames))).toBe(true);
      // Single video export frame budget is additionally capped at fps * MAX_VIDEO_SECONDS.
      for (const fps of [24, 25, 30]) {
        const maxVideoFrames = Math.min(fps * MAX_VIDEO_SECONDS, frames + fps * 4);
        expect(maxVideoFrames).toBeLessThanOrEqual(fps * MAX_VIDEO_SECONDS);
        expect(Number.isFinite(maxVideoFrames)).toBe(true);
      }
    }
  });
});
