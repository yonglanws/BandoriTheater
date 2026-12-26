/**
 * Real `.node` NAPI binary contract test (`P2-5` Wave 1).
 *
 * Unlike mocked `loadAddon` tests, this loads `bandori-export-napi.node` via
 * `createRequire` and verifies:
 *  1. Every `REQUIRED_NAPI_EXPORTS` entry is a real function on the binary.
 *  2. Static subset guard: `REQUIRED_NAPI_EXPORTS` ⊆ `lib.rs` `#[napi]` functions
 *     (and ghost names like `startBridgeServer` / `writePipeFrame` are caught).
 *  3. Pure side-effect-free NAPI functions return shapes matching `rustTypes.ts`
 *     (JSON strings that `JSON.parse`, `Vec<f32>` plain number arrays, booleans).
 *
 * When `BANDORI_TEST_NAPI=1`, a missing or unloadable `.node` FAILS the run.
 * Otherwise local runs without a built addon skip the runtime block with a
 * console warning (static guards always run).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  REQUIRED_NAPI_EXPORTS,
  findMissingNativeExports,
  listNativeNapiFunctions,
  napiExportToSnakeCase,
  type BandoriNativeAddon,
} from '../../src/common/rustTypes.js';
import { resolveRustNapiPath } from '../../src/host/export/rustExporter.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB_RS_PATH = path.join(
  REPO_ROOT,
  'native',
  'bandori-export-rs',
  'crates',
  'bandori-napi',
  'src',
  'lib.rs',
);
const TARGET_DIR = path.join(REPO_ROOT, 'native', 'bandori-export-rs', 'target');

const forceNapi = process.env['BANDORI_TEST_NAPI'] === '1';
const resolvedPath = resolveRustNapiPath({ cwd: REPO_ROOT });

if (forceNapi && resolvedPath === null) {
  throw new Error(
    'BANDORI_TEST_NAPI=1 but bandori-export-napi.node was missing in target/{release,debug}',
  );
}
if (resolvedPath === null) {
  console.warn(
    '[napi-contract] bandori-export-napi.node not built — runtime NAPI tests skipped; ' +
      'run `npm run build:rust` (or BANDORI_TEST_NAPI=1 to enforce).',
  );
}

const require = createRequire(import.meta.url);

function loadAddonOrThrow(): BandoriNativeAddon {
  if (resolvedPath === null) {
    throw new Error('bandori-export-napi.node path unresolved');
  }
  const mod: unknown = require(resolvedPath);
  if (typeof mod !== 'object' || mod === null) {
    throw new Error(`NAPI addon did not export an object: ${typeof mod}`);
  }
  return mod as BandoriNativeAddon;
}

describe('NAPI static contract and ghost-export guards', () => {
  it('resolves bandori-export-napi.node with release preferred over debug and env over both', () => {
    const resolvedRelease = path.join(TARGET_DIR, 'release', 'bandori-export-napi.node');
    const resolvedDebug = path.join(TARGET_DIR, 'debug', 'bandori-export-napi.node');
    expect(
      resolveRustNapiPath({
        cwd: REPO_ROOT,
        env: {},
        exists: (c) => c === resolvedRelease || c === resolvedDebug,
      }),
    ).toBe(resolvedRelease);
    expect(
      resolveRustNapiPath({ cwd: REPO_ROOT, env: {}, exists: (c) => c === resolvedDebug }),
    ).toBe(resolvedDebug);
    expect(
      resolveRustNapiPath({
        cwd: REPO_ROOT,
        env: { BANDORI_RUST_NAPI_PATH: '/custom/addon.node' },
        exists: (c) => c === '/custom/addon.node',
      }),
    ).toBe('/custom/addon.node');
  });

  it('every REQUIRED_NAPI_EXPORTS entry exists as a #[napi] pub fn in lib.rs', () => {
    const libRs = readFileSync(LIB_RS_PATH, 'utf8');
    expect(findMissingNativeExports(REQUIRED_NAPI_EXPORTS, libRs)).toEqual([]);
    const nativeFns = listNativeNapiFunctions(libRs);
    // Native may expose extra helpers (e.g. guarded debug_panic_selftest): subset, not equality.
    expect(nativeFns.length).toBeGreaterThanOrEqual(REQUIRED_NAPI_EXPORTS.length);
    expect(REQUIRED_NAPI_EXPORTS).not.toContain('startBridgeServer');
    expect(REQUIRED_NAPI_EXPORTS).not.toContain('stopBridgeServer');
    expect(REQUIRED_NAPI_EXPORTS).not.toContain('getBridgeServerInfo');
  });

  it('red-proof: findMissingNativeExports catches ghost or wrong-arity names', () => {
    const libRs = readFileSync(LIB_RS_PATH, 'utf8');
    expect(findMissingNativeExports(['startBridgeServer'], libRs)).toEqual(['startBridgeServer']);
    expect(findMissingNativeExports(['stopBridgeServer'], libRs)).toContain('stopBridgeServer');
    expect(findMissingNativeExports(['getBridgeServerInfo'], libRs)).toContain(
      'getBridgeServerInfo',
    );
    // B exports writePipeFrameAsync (async), never sync writePipeFrame.
    expect(findMissingNativeExports(['writePipeFrame'], libRs)).toEqual(['writePipeFrame']);
    expect(findMissingNativeExports(['totallyMadeUpExport'], libRs)).toEqual([
      'totallyMadeUpExport',
    ]);
  });

  it('napiExportToSnakeCase converts camelCase NAPI names accurately', () => {
    expect(napiExportToSnakeCase('computeLipSyncFromPcm')).toBe('compute_lip_sync_from_pcm');
    expect(napiExportToSnakeCase('concatSegmentsAsync')).toBe('concat_segments_async');
    expect(napiExportToSnakeCase('analyzeStaticSpansJson')).toBe('analyze_static_spans_json');
    expect(napiExportToSnakeCase('writePipeFrameAsync')).toBe('write_pipe_frame_async');
    expect(napiExportToSnakeCase('version')).toBe('version');
  });
});

const describeNapi = resolvedPath === null ? describe.skip : describe;

describeNapi('real bandori-export-napi.node binary ABI contract', () => {
  it('loads via createRequire and exposes all REQUIRED_NAPI_EXPORTS functions', () => {
    expect(resolvedPath).not.toBeNull();
    expect(path.basename(resolvedPath ?? '')).toBe('bandori-export-napi.node');
    const mod = loadAddonOrThrow() as unknown as Record<string, unknown>;
    for (const name of REQUIRED_NAPI_EXPORTS) {
      expect(typeof mod[name], `missing or non-function export ${name}`).toBe('function');
    }
  });

  it('reports version and protocol matching rustTypes.ts', () => {
    const addon = loadAddonOrThrow();
    expect(typeof addon.version()).toBe('string');
    expect(addon.version().length).toBeGreaterThan(0);
    expect(addon.protocolVersion()).toBe(1);
  });

  it('returns JSON strings for planner/story/static-span methods', () => {
    const addon = loadAddonOrThrow();
    const segJson = addon.planSegments(
      JSON.stringify({ startFrame: 0, endFrame: 3600, fps: 30 }),
      2,
    );
    expect(typeof segJson).toBe('string');
    const seg = JSON.parse(segJson) as {
      jobs: number;
      totalFrames: number;
      segments: Array<{ startFrame: number; endFrame: number; frameCount: number }>;
    };
    expect(seg.jobs).toBe(2);
    expect(seg.totalFrames).toBe(3600);
    expect(seg.segments).toHaveLength(2);

    const planJson = addon.bakeStoryPlan(
      JSON.stringify({
        beats: [
          { kind: 'say', startFrame: 30, endFrame: 60 },
          { kind: 'wait', startFrame: 0, endFrame: 30 },
        ],
      }),
    );
    expect(typeof planJson).toBe('string');
    const plan = JSON.parse(planJson) as {
      fps: number;
      totalFrames: number;
      beats: Array<{ kind: string; startFrame: number }>;
    };
    expect(plan.fps).toBe(60);
    expect(plan.totalFrames).toBe(60);
    expect(plan.beats[0]?.kind).toBe('wait');

    const spansJson = addon.analyzeStaticSpansJson(
      JSON.stringify({
        fps: 30,
        totalFrames: 90,
        beats: [{ kind: 'wait', startFrame: 0, endFrame: 60 }],
      }),
    );
    expect(typeof spansJson).toBe('string');
    const spans = JSON.parse(spansJson) as {
      totalFrames: number;
      spans: Array<{ kind: string }>;
    };
    expect(spans.totalFrames).toBe(90);
    expect(spans.spans.some((s) => s.kind === 'wait')).toBe(true);
  });

  it('returns number[] for computeLipSync* and rejects bad input cleanly', async () => {
    const addon = loadAddonOrThrow();
    const sampleRate = 48_000;
    const pcm = new Uint8Array(sampleRate * 2);
    for (let i = 0; i < sampleRate; i += 1) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.6 * 32767);
      pcm[i * 2] = v & 0xff;
      pcm[i * 2 + 1] = (v >> 8) & 0xff;
    }
    const fromPcm = addon.computeLipSyncFromPcm(pcm, sampleRate, 30);
    expect(Array.isArray(fromPcm)).toBe(true);
    expect(fromPcm).toHaveLength(30);
    for (const v of fromPcm) {
      expect(typeof v).toBe('number');
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }

    const fromBytes = addon.computeLipSyncFromBytes(pcm, 'pcm', 30);
    expect(Array.isArray(fromBytes)).toBe(true);
    expect(fromBytes.length).toBeGreaterThan(0);

    expect(() => addon.computeLipSyncFromBytes(new Uint8Array(16), 'ogg', 30)).toThrow(
      /unsupported/,
    );
  });

  it('rejects unknown pipe session handles with abortPipeSession returning false', async () => {
    const addon = loadAddonOrThrow();
    const missingHandle = 987_654_321;
    expect(addon.abortPipeSession(missingHandle)).toBe(false);
    await expect(
      (async () => addon.writePipeFrameAsync(missingHandle, new Uint8Array(16)))(),
    ).rejects.toThrow(/unknown pipe session handle/);
    await expect((async () => addon.finishPipeSessionAsync(missingHandle))()).rejects.toThrow(
      /unknown pipe session handle/,
    );
  });
});
