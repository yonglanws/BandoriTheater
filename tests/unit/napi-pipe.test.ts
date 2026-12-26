/**
 * Real `.node` NAPI pipe session lifecycle tests (`P0-12` B, `P0-14` B).
 *
 * Uses the built `bandori-export-napi.node` via `createRequire` and a real
 * FFmpeg binary (`resolveFfmpeg` — `ffmpeg-static` or PATH/env). Verifies:
 *  - normal open -> write -> finish renames output and reaps the handle
 *  - abort DURING `finishPipeSessionAsync` returns `true`, cancels the encode,
 *    never creates/renames the output file, and reaps the handle on settle
 *  - writes after `finish` started are rejected by the `finishing` flag
 */
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import type { BandoriNativeAddon } from '../../src/common/rustTypes.js';
import { resolveFfmpeg } from '../../src/host/export/ffmpeg.js';
import { resolveRustNapiPath } from '../../src/host/export/rustExporter.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const forceNapi = process.env['BANDORI_TEST_NAPI'] === '1';
const napiPath = resolveRustNapiPath({ cwd: REPO_ROOT });
const ffmpegInfo = resolveFfmpeg();

if (forceNapi) {
  if (napiPath === null) {
    throw new Error('BANDORI_TEST_NAPI=1 requires bandori-export-napi.node');
  }
  if (ffmpegInfo === null) {
    throw new Error('BANDORI_TEST_NAPI=1 requires an FFmpeg binary (ffmpeg-static or PATH)');
  }
}
if (napiPath === null || ffmpegInfo === null) {
  console.warn('[napi-pipe] addon or ffmpeg unavailable — skipping NAPI pipe runtime tests');
}

const describeNapi = napiPath === null || ffmpegInfo === null ? describe.skip : describe;
const require = createRequire(import.meta.url);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'bandori-napi-pipe-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describeNapi('real NAPI pipe sessions (finish / abort race and registry cleanup)', () => {
  function loadAddon(): BandoriNativeAddon {
    if (napiPath === null) throw new Error('no napi path');
    return require(napiPath) as BandoriNativeAddon;
  }

  const FRAME_W = 64;
  const FRAME_H = 64;
  const FRAME_BYTES = (FRAME_W * FRAME_H * 3) / 2;

  function makeOpts(outPath: string): string {
    return JSON.stringify({
      outPath,
      width: FRAME_W,
      height: FRAME_H,
      fps: 30,
      format: 'nv12',
      codec: 'h264',
      encoder: 'cpu',
      crf: 30,
      dedup: false,
      ffmpegPath: ffmpegInfo?.path ?? 'ffmpeg',
    });
  }

  it('open -> write -> finish produces output file and reaps handle', async () => {
    const mod = loadAddon();
    const dir = await makeTempDir();
    const outPath = path.join(dir, 'ok.mp4');
    const handle = mod.openPipeSession(makeOpts(outPath));
    expect(typeof handle).toBe('number');

    const frame = new Uint8Array(FRAME_BYTES).fill(0x80);
    const written = await mod.writePipeFrameAsync(handle, frame, 2);
    expect(written).toBe(2);

    const reportJson = await mod.finishPipeSessionAsync(handle);
    expect(typeof reportJson).toBe('string');
    const report = JSON.parse(reportJson) as {
      frames: number;
      bytes: number;
      outPath: string;
      aborted: boolean;
    };
    expect(report.frames).toBe(2);
    expect(report.aborted).toBe(false);
    expect(existsSync(outPath)).toBe(true);
    expect(report.bytes).toBeGreaterThan(0);
    expect(existsSync(`${outPath}.partial.mp4`)).toBe(false);

    // Handle reaped on settle: further abort is `false`, writes are rejected.
    expect(mod.abortPipeSession(handle)).toBe(false);
    await expect((async () => mod.writePipeFrameAsync(handle, frame))()).rejects.toThrow(
      /unknown pipe session handle/,
    );
  });

  it('abort during finishPipeSessionAsync returns true, blocks rename, and reaps handle after settle', async () => {
    const mod = loadAddon();
    const dir = await makeTempDir();
    const outPath = path.join(dir, 'aborted.mp4');
    const handle = mod.openPipeSession(makeOpts(outPath));

    const frame = new Uint8Array(FRAME_BYTES).fill(0x40);
    await mod.writePipeFrameAsync(handle, frame, 16);

    // Do NOT await immediately: finish is now in-flight on a libuv worker.
    const finishP = mod.finishPipeSessionAsync(handle);

    // New writes must be rejected while finishing (before the handle is reaped).
    await expect((async () => mod.writePipeFrameAsync(handle, frame))()).rejects.toThrow(
      /finishing or finished/,
    );

    const firstAbort = mod.abortPipeSession(handle);
    expect(firstAbort).toBe(true);

    // A second abort before settle still finds the entry (returns true) unless
    // finish already reaped it; after settle it MUST be false.
    await expect(finishP).rejects.toThrow();

    expect(existsSync(outPath)).toBe(false);
    expect(existsSync(`${outPath}.partial.mp4`)).toBe(false);
    // Handle reaped from registry map after finish settle/drop (no leak).
    expect(mod.abortPipeSession(handle)).toBe(false);
  });

  it('standalone abort returns true once and false afterwards (no stale handle)', async () => {
    const mod = loadAddon();
    const dir = await makeTempDir();
    const outPath = path.join(dir, 'standalone-abort.mp4');
    const handle = mod.openPipeSession(makeOpts(outPath));
    expect(mod.abortPipeSession(handle)).toBe(true);
    expect(mod.abortPipeSession(handle)).toBe(false);
    expect(existsSync(outPath)).toBe(false);
    expect(existsSync(`${outPath}.partial.mp4`)).toBe(false);
  });
});
