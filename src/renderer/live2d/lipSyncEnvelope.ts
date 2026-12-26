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
