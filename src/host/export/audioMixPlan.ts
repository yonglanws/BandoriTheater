/**
 * Pure audio-mix planning helpers for export fallback and Rust `mix-wav` bridge.
 *
 * Kept dependency-light (no child_process / DOM) so both `adapter.ts` and unit
 * tests can build and assert BGM spans and filtergraphs directly.
 */

/** ffmpeg peak limiter tail aligned to -1 dBFS with auto-level disabled. */
export const ALIMITER_SUFFIX = 'alimiter=limit=0.891251:level=false';

function bracketLabel(label: string): string {
  const trimmed = label.trim().replace(/^\[|\]$/g, '');
  return `[${trimmed}]`;
}

/** Build the `amix` + `-1 dBFS` `alimiter` tail from already-tagged input labels. */
export function buildFallbackAmixFilterPart(labels: readonly string[]): string {
  if (labels.length === 0) {
    throw new Error('buildFallbackAmixFilterPart requires at least one input label');
  }
  const tags = labels.map(bracketLabel);
  if (tags.length === 1) {
    return `${tags[0]}${ALIMITER_SUFFIX}[aout]`;
  }
  return `${tags.join('')}amix=inputs=${tags.length}:duration=longest:dropout_transition=0:normalize=0,${ALIMITER_SUFFIX}[aout]`;
}
