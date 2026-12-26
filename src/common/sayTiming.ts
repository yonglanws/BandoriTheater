/**
 * Shared say-beat duration & typewriter synchronization (Node host + renderer).
 *
 * Kept free of DOM / Pixi imports so both `src/renderer/player.ts` and
 * `src/host/export/adapter.ts` compute identical say beat lengths from the
 * exact same formula.
 */
import { framesForSeconds } from './timing.js';

/** Fixed speech lead-in before the first character (seconds). */
export const SAY_BASE_SEC = 0.45;
/** Official GBP CN per-character speech cadence (56 ms/char ≈ 18 cps). */
export const SAY_PER_CHAR_SEC = 0.056;
/** Renderer typewriter reveal cadence; must match `TIMINGS_MS.typewriterDefaultMsPerChar`. */
export const SAY_TYPEWRITER_MS_PER_CHAR = 65;
/** Extra reading tail after the final character finishes revealing (seconds). */
export const SAY_TYPEWRITER_TAIL_SEC = 0.35;

/**
 * Milliseconds on the virtual clock at which `typewriterVisibleChars` is
 * guaranteed to have revealed every character.
 *
 * `typewriterVisibleChars` returns `min(total, floor(elapsedMs / msPerChar) + 1)`
 * for `elapsedMs > 0` and `0` at `elapsedMs <= 0`, so:
 *  - N = 1 is visible at any `elapsedMs > 0` (we return one full `msPerChar` margin);
 *  - N >= 2 requires `floor(elapsedMs / msPerChar) >= N - 1`, i.e. `elapsedMs >= (N-1)*msPerChar`.
 */
export function typewriterFullRevealMs(
  charCount: number,
  msPerChar: number = SAY_TYPEWRITER_MS_PER_CHAR,
): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0;
  if (!Number.isFinite(msPerChar) || msPerChar <= 0) return 0;
  return Math.max(msPerChar, (Math.floor(charCount) - 1) * msPerChar);
}

/**
 * Base duration (seconds, before `waitAfterSec` / TTS padding) of a `say` beat.
 *
 * Short lines keep official GBP pacing (`0.45 + 0.056 * len`); once typewriter
 * reveal (65 ms/char) would outlast that official cadence, the beat is extended
 * so the last character always finishes revealing before the beat ends.
 */
export function baseSayDurationSec(
  body: string,
  msPerChar: number = SAY_TYPEWRITER_MS_PER_CHAR,
): number {
  const text = typeof body === 'string' ? body : '';
  const officialSec = SAY_BASE_SEC + text.length * SAY_PER_CHAR_SEC;
  const revealSec = typewriterFullRevealMs(text.length, msPerChar) / 1000 + SAY_TYPEWRITER_TAIL_SEC;
  return Math.max(officialSec, revealSec);
}

/** Deterministic 60 Hz story frames for a `say` beat. */
export function sayDurationFrames(beat: {
  readonly body: string;
  readonly waitAfterSec?: number;
}): number {
  const bodyFrames = framesForSeconds(baseSayDurationSec(beat.body));
  const wait = beat.waitAfterSec ?? 0;
  const waitFrames = Number.isFinite(wait) && wait > 0 ? framesForSeconds(wait) : 0;
  return Math.max(1, bodyFrames + waitFrames);
}
