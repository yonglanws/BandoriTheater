/**
 * Wave 2 P1-4 / P1-10 audio limiter and mixing integrity regression tests.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  ALIMITER_SUFFIX,
  buildFallbackAmixFilterPart,
} from '../../src/host/export/audioMixPlan.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

describe('P1-4 -1 dBFS limiter and fallback alimiter', () => {
  it('exports the -1 dBFS level=false alimiter tail and uses it in the fallback filtergraph', () => {
    expect(ALIMITER_SUFFIX).toBe('alimiter=limit=0.891251:level=false');
    const part = buildFallbackAmixFilterPart(['[bgm_0]', '[v_1]']);
    expect(part).toContain('alimiter=limit=0.891251:level=false');
    expect(part).not.toContain('limit=0.95');
    expect(part).toContain('amix=inputs=2');

    const adapterSrc = readFileSync(path.join(REPO_ROOT, 'src/host/export/adapter.ts'), 'utf8');
    expect(adapterSrc).not.toContain('alimiter=limit=0.95');
  });
});
