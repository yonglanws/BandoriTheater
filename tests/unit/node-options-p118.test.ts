/**
 * Wave 3 `P1-18` tests: docker-compose `NODE_OPTIONS` heap cap paired with
 * `mem_limit`, `.env.example` scaling guidance (no `envSpec` changes), and a real
 * child `node` process proving `NODE_OPTIONS=--max-old-space-size=4096` sets the
 * V8 heap ceiling. Never invokes the `docker` CLI.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { BANDORI_ENV_SPECS } from '../../src/common/configSchema.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

interface ComposeFile {
  services: Record<
    string,
    {
      environment?: Record<string, unknown>;
      mem_limit?: string;
      memswap_limit?: string;
    }
  >;
}

describe('P1-18 NODE_OPTIONS and mem_limit pairing', () => {
  it('docker-compose.yml sets NODE_OPTIONS default --max-old-space-size=4096 next to mem_limit: 8g', () => {
    const compose = yaml.load(
      readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8'),
    ) as ComposeFile;
    const svc = compose.services['bandori-theater']!;
    expect(svc.mem_limit).toBe('8g');
    expect(svc.memswap_limit).toBe('8g');
    expect(svc.environment?.NODE_OPTIONS).toBe('${NODE_OPTIONS:---max-old-space-size=4096}');
    expect(svc.environment?.MALLOC_ARENA_MAX).toBe('2');
  });

  it('.env.example documents NODE_OPTIONS scaling rule in comments without breaking envSpec alignment', () => {
    const text = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
    expect(text).toContain('--max-old-space-size');
    expect(text).toMatch(/mem_limit/);
    expect(text).toContain('# NODE_OPTIONS=--max-old-space-size=4096');

    // Every BANDORI_ENV_SPECS key must still have a non-comment `KEY=` line.
    const documented = new Set(
      text
        .split(/\r?\n/)
        .map((line) => /^\s*([A-Z0-9_]+)=/.exec(line)?.[1])
        .filter(Boolean),
    );
    for (const spec of BANDORI_ENV_SPECS) {
      expect(documented.has(spec.env)).toBe(true);
    }
  });

  it('package.json start script stays cross-platform with no POSIX inline NODE_OPTIONS assignment', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const start = pkg.scripts['start'] ?? '';
    expect(start).toMatch(/^node\s+/);
    expect(start).not.toContain('NODE_OPTIONS=');
  });

  it('real Node child with NODE_OPTIONS=--max-old-space-size=4096 gets ~4 GiB V8 heap limit', () => {
    const r = spawnSync(
      process.execPath,
      ['-e', 'process.stdout.write(String(require("v8").getHeapStatistics().heap_size_limit))'],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' },
      },
    );
    expect(r.status).toBe(0);
    const limitMb = Number(r.stdout.trim()) / (1024 * 1024);
    expect(Number.isFinite(limitMb)).toBe(true);
    expect(limitMb).toBeGreaterThan(4096 * 0.9);
    expect(limitMb).toBeLessThan(4096 * 1.15);
  });
});
