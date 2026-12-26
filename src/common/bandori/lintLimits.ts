/**
 * Single source of truth for Bandori line-width and on-stage density limits.
 *
 * Pure constants only (no Node/browser imports) so host linter, AI prompts and
 * web/renderer code all share the exact same values without module cycles.
 */

/** Default on-stage cap: solo `(4,)` or duo `(3,7)` — max 2 characters simultaneously. */
export const DEFAULT_MAX_ON_STAGE = 2;

/** Hard/soft line-length thresholds shared by prompts and `BandoriOfficialLinter`. */
export const LINE_LIMITS = {
  cnWarn: 42,
  cnError: 65,
  jpWarn: 52,
  jpError: 75,
  /** Rana (38) / Mutsumi (338) brevity: `WARN` above these. */
  cnShortWarn: 18,
  jpShortWarn: 22,
  /** Single visual row without a break: `WARN` above these (CN 20 / JP 26). */
  cnRowWarn: 20,
  jpRowWarn: 26,
  maxNewlines: 2,
} as const;

export type LineLimits = typeof LINE_LIMITS;
