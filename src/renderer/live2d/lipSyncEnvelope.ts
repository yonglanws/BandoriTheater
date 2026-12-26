/**
 * Waveform-grade vowel-aware lip-sync envelope extractor & smoother.
 *
 * Approximates CRI LipSync vocal openness without WebAudio runtime decoding:
 * - Splits PCM audio into fixed-rate windows (default 30 Hz).
 * - Measures window RMS energy AND zero-crossing rate (ZCR): high-ZCR
 *   fricatives/sibilants (s/sh/ch/ts) are damped so the mouth shapes naturally
 *   on vowels instead of flapping wide open on noise.
 * - Applies asymmetric attack/release smoothing (`attack > release` wait: fast
 *   open, softer close) and clamps strictly to `0` for `lipSyncMode !== 1`.
 */
import type { LipSyncMode } from '../../common/storySchema.js';
import type { LipSyncTrackData } from '../../common/rustTypes.js';

export type { LipSyncTrackData } from '../../common/rustTypes.js';

export interface LipSyncEnvelopeData {
  readonly fps: number;
  readonly durationSec: number;
  readonly rms: readonly number[];
}

export interface VowelEnvelopeOptions {
  readonly fps?: number;
  readonly attack?: number;
  readonly release?: number;
  readonly noiseFloor?: number;
  readonly maxOpen?: number;
}

/** Compute smoothed, ZCR-damped mouth-open keyframes from mono/stereo PCM samples. */
export function computeVowelAwareEnvelope(
  samples: Float32Array,
  sampleRate: number,
  options: VowelEnvelopeOptions = {},
): LipSyncEnvelopeData {
  const fps = Math.max(1, options.fps ?? 30);
  const attack = Math.max(0.05, Math.min(1, options.attack ?? 0.65));
  const release = Math.max(0.05, Math.min(1, options.release ?? 0.32));
  const noiseFloor = Math.max(0, options.noiseFloor ?? 0.08);
  const maxOpen = Math.max(0.2, Math.min(1, options.maxOpen ?? 0.92));

  if (samples.length === 0 || sampleRate <= 0) {
    return { fps, durationSec: 0, rms: [] };
  }

  const win = Math.max(1, Math.round(sampleRate / fps));
  const durationSec = samples.length / sampleRate;
  const rawEnergies: number[] = [];
  const zcrDamps: number[] = [];
  let peak = 0.001;

  for (let start = 0; start < samples.length; start += win) {
    const end = Math.min(samples.length, start + win);
    let sumSq = 0;
    let crossings = 0;
    let prev = samples[start] ?? 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) crossings += 1;
      prev = s;
    }
    const len = Math.max(1, end - start);
    const rms = Math.sqrt(sumSq / len);
    const zcr = crossings / len;
    // Voiced vowels sit around low ZCR (<0.12); high ZCR (>0.22) is mostly sibilants/breath.
    // Carry the previous window's damping for tiny trailing remainders so 1-sample tails don't spike.
    const damp =
      len < 8 && zcrDamps.length > 0
        ? (zcrDamps[zcrDamps.length - 1] ?? 1)
        : zcr <= 0.12
          ? 1
          : zcr >= 0.32
            ? 0.38
            : 1 - ((zcr - 0.12) / 0.2) * 0.62;
    rawEnergies.push(rms);
    zcrDamps.push(damp);
    if (rms > peak) peak = rms;
  }

  const normDenom = Math.max(peak * 0.85, 0.04);
  let smoothed = 0;
  const out: number[] = [];
  for (let i = 0; i < rawEnergies.length; i += 1) {
    const norm = ((rawEnergies[i] ?? 0) / normDenom) * (zcrDamps[i] ?? 1);
    const target = norm < noiseFloor ? 0 : Math.min(maxOpen, norm ** 0.82);
    const coeff = target > smoothed ? attack : release;
    smoothed += (target - smoothed) * coeff;
    out.push(smoothed < 0.02 ? 0 : Number(smoothed.toFixed(4)));
  }

  return { fps, durationSec, rms: out };
}

/** Sample a precomputed envelope at `timeSec` with linear interpolation and closed-mouth lock. */
export function sampleLipSyncEnvelope(
  envelope: LipSyncEnvelopeData | undefined,
  timeSec: number,
  lipSyncMode: LipSyncMode,
): number {
  if (lipSyncMode !== 1 || envelope === undefined || envelope.rms.length === 0 || timeSec < 0) {
    return 0;
  }
  const pos = timeSec * envelope.fps;
  const i0 = Math.floor(pos);
  if (i0 >= envelope.rms.length) return 0;
  const i1 = Math.min(envelope.rms.length - 1, i0 + 1);
  const frac = pos - i0;
  const v0 = envelope.rms[i0] ?? 0;
  const v1 = envelope.rms[i1] ?? v0;
  return v0 + (v1 - v0) * frac;
}

// ---------------------------------------------------------------------------
// Precomputed 60 Hz lip-sync track (drift-free windows, tail release, stateless lookup)
// ---------------------------------------------------------------------------

export const LIP_SYNC_TRACK_FRAME_MS = 1000 / 60;
const TRACK_LIPSYNC_FLOOR = 0.06;
const TRACK_LIPSYNC_MIN_OPEN = 0.2;

function shapeTrackLipsync(rms: number): number {
  const a = Math.max(0, rms);
  const shaped = a * Math.pow(a + 1, 1.75);
  if (shaped < TRACK_LIPSYNC_FLOOR) return 0;
  return Math.min(1, Math.max(TRACK_LIPSYNC_MIN_OPEN, shaped));
}

function smoothTrackStep(prev: number, cur: number): number {
  let prevWeight: number;
  let curWeight: number;
  if (prev < 0.1) {
    prevWeight = 0.6;
    curWeight = 0.4;
  } else if (Math.abs(cur - prev) < 0.1) {
    prevWeight = 0.2;
    curWeight = 0.8;
  } else {
    prevWeight = 0.25;
    curWeight = 0.75;
  }
  return prev * prevWeight + cur * curWeight;
}

/**
 * Pure JS builder of the precomputed 60 Hz lip-sync track (mirrors Rust
 * `bandori_audio::build_lip_sync_track` semantics): exact floor windows at
 * 22.05 kHz / 44.1 kHz without cumulative drift, piecewise EMA smoothing done
 * ONCE at precompute time, and EMA tail decay after samples end until `< 0.001`
 * (`releaseStep`, all values from `releaseStep` onward are `0`).
 */
export function buildLipSyncTrackFromMono(
  samples: Float32Array | readonly number[],
  sampleRate: number,
  channels = 1,
): LipSyncTrackData {
  const ch = Math.max(1, Math.floor(channels));
  if (sampleRate <= 0 || samples.length === 0) {
    return { values: [], frameMs: LIP_SYNC_TRACK_FRAME_MS, releaseStep: 0 };
  }
  const mono: number[] = [];
  if (ch === 1) {
    for (let i = 0; i < samples.length; i += 1) mono.push(samples[i] ?? 0);
  } else {
    const frames = Math.floor(samples.length / ch);
    for (let f = 0; f < frames; f += 1) {
      let sum = 0;
      for (let c = 0; c < ch; c += 1) sum += samples[f * ch + c] ?? 0;
      mono.push(sum / ch);
    }
  }
  const monoLen = mono.length;
  const stepSamples = Math.max(1, Math.floor(sampleRate / 60));
  const audioSteps = Math.ceil(monoLen / stepSamples);
  const maxSteps = audioSteps + 64;

  const values: number[] = new Array<number>(maxSteps).fill(0);
  let prev = 0;
  let releaseStep: number | null = null;

  for (let step = 0; step < maxSteps; step += 1) {
    const start = Math.floor((step * sampleRate) / 60);
    if (releaseStep === null && start >= monoLen) {
      const nextDecay = smoothTrackStep(prev, 0);
      if (nextDecay < 0.001) {
        releaseStep = step;
        prev = 0;
        values[step] = 0;
        continue;
      }
    }
    if (releaseStep !== null && step >= releaseStep) {
      prev = 0;
      values[step] = 0;
      continue;
    }

    let shaped = 0;
    if (start < monoLen) {
      const end = Math.min(Math.floor(((step + 1) * sampleRate) / 60), monoLen);
      const hi = Math.min(Math.max(end, start + 1), monoLen);
      const lo = Math.min(start, monoLen);
      if (hi > lo) {
        let sumSq = 0;
        for (let i = lo; i < hi; i += 1) {
          const s = mono[i] ?? 0;
          sumSq += s * s;
        }
        shaped = shapeTrackLipsync(Math.sqrt(sumSq / (hi - lo)));
      }
    }
    const next = smoothTrackStep(prev, shaped);
    prev = next;
    values[step] = next;
  }

  return {
    values,
    frameMs: LIP_SYNC_TRACK_FRAME_MS,
    releaseStep: releaseStep ?? maxSteps,
  };
}

/**
 * Stateless pure lookup by story-step offset from the start of the say beat
 * (`beatFrame` at 60 Hz = 60 Hz track index). Returns `null` outside the active
 * `0 .. releaseStep` window so callers can set `mouthActive = false` and leave
 * the mouth parameter to `.mtn` / expression curves.
 */
export function sampleLipSyncTrackAtStep(
  track: LipSyncTrackData | undefined,
  relStoryStep: number,
): number | null {
  if (track === undefined || !Number.isFinite(relStoryStep)) return null;
  const idx = Math.floor(relStoryStep);
  if (idx < 0 || idx >= track.releaseStep || idx >= track.values.length) return null;
  const v = track.values[idx];
  if (v === undefined || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/** Stateless pure lookup by elapsed milliseconds since the voice started. */
export function sampleLipSyncTrackAtMs(
  track: LipSyncTrackData | undefined,
  elapsedMs: number,
): number | null {
  if (track === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  const frameMs = track.frameMs > 0 ? track.frameMs : LIP_SYNC_TRACK_FRAME_MS;
  const idx = Math.floor(elapsedMs / frameMs);
  return sampleLipSyncTrackAtStep(track, idx);
}
