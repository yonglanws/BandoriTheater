/**
 * `P0-17` release panic containment proof.
 *
 * Spawns a fresh `node` child against the real release NAPI addon, triggers a
 * real Rust slice out-of-bounds panic through the env-guarded self-test entry,
 * catches it in JS, and verifies the process did NOT die with SIGABRT / 0xC0000409
 * and subsequent NAPI calls still succeed.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { resolveRustNapiPath } from '../../src/host/export/rustExporter.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const forceNapi = process.env['BANDORI_TEST_NAPI'] === '1';
const napiPath = resolveRustNapiPath({ cwd: REPO_ROOT });

if (forceNapi && napiPath === null) {
  throw new Error(
    'BANDORI_TEST_NAPI=1 but bandori-export-napi.node was not found (run `npm run build:rust`)',
  );
}
if (napiPath === null) {
  console.warn(
    '[napi-panic] bandori-export-napi.node not built — skipping child panic test (run `npm run build:rust`)',
  );
}

const describeChild = napiPath === null ? describe.skip : describe;

describe('P0-17 Cargo release profile panic strategy', () => {
  it('keeps panic unwind (no panic = "abort" in [profile.release])', () => {
    const cargoToml = readFileSync(
      path.join(REPO_ROOT, 'native', 'bandori-export-rs', 'Cargo.toml'),
      'utf8',
    );
    const releaseSection = cargoToml.split(/^\[/m).find((s) => s.startsWith('profile.release]'));
    expect(releaseSection).toBeDefined();
    expect(releaseSection).not.toMatch(/panic\s*=\s*"abort"/);
  });
});

describeChild('release NAPI panic survives inside child Node process', () => {
  it('guarded self-test is refused unless BANDORI_NAPI_PANIC_SELFTEST=1', () => {
    const script = `
      const mod = require(${JSON.stringify(napiPath)});
      let msg = '';
      try { mod.debugPanicSelftest(); } catch (e) { msg = String(e && e.message || e); }
      if (!/disabled|BANDORI_NAPI_PANIC_SELFTEST/.test(msg)) {
        console.error('unexpected guard result: ' + msg);
        process.exit(3);
      }
      console.log('GUARD_OK');
    `;
    const env = { ...process.env };
    delete env['BANDORI_NAPI_PANIC_SELFTEST'];
    const result = spawnSync(process.execPath, ['-e', script], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(result.status).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toContain('GUARD_OK');
  });

  it('catches a real Rust panic as a JS Error and keeps serving NAPI calls (no SIGABRT)', () => {
    const script = `
      const mod = require(${JSON.stringify(napiPath)});
      let caught = null;
      try {
        mod.debugPanicSelftest();
      } catch (e) {
        caught = e;
      }
      if (!(caught instanceof Error)) {
        console.error('expected an Error instance from Rust panic, got: ' + String(caught));
        process.exit(2);
      }
      console.log('PANIC_CAUGHT=' + caught.message);
      // Normal NAPI calls after the panic must still succeed.
      const v = mod.version();
      const plan = JSON.parse(mod.planSegments(JSON.stringify({ startFrame: 0, endFrame: 3600, fps: 30 }), 2));
      console.log('SURVIVED_VERSION=' + v);
      console.log('SURVIVED_JOBS=' + plan.jobs);
      if (!v || plan.jobs !== 2) process.exit(4);
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, BANDORI_NAPI_PANIC_SELFTEST: '1' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(result.signal).toBeNull();
    expect(result.status, `stderr was:\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('PANIC_CAUGHT=');
    expect(result.stdout).toContain('index out of bounds');
    expect(result.stdout).toContain('SURVIVED_VERSION=0.1.0');
    expect(result.stdout).toContain('SURVIVED_JOBS=2');
  });
});
