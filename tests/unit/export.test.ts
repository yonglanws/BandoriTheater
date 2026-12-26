/**
 * Export pipeline unit tests.
 *
 * - `ffmpeg.ts`: binary lookup (`BANDORI_FFMPEG_PATH` -> `ffmpeg-static` ->
 *   PATH + POSIX exec bit), the FFmpeg 7.0.2-safe BT.709 filter chain
 *   (`setparams` before `scale`), the 4-layer VUI colour tags and the
 *   CPU / QSV / VAAPI / NVENC argument builders.
 * - `rustExporter.ts`: envelope parsing, binary/addon resolution and the
 *   NAPI -> CLI -> `none` fallback chain.
 * - `segmentCoordinator.ts`: activation gates (`MIN_PARALLEL_SEGMENT_FRAMES`),
 *   `idleWorkerCount`, single-pass prepare, `plan-segments`, parallel render
 *   with one retry per failed segment, `concat-mix`.
 * - Real `bandori-export-rs` CLI: `version`, `plan-segments`, `mix-wav` and
 *   `lipsync` against the release binary.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  RUST_EXPORT_DEFAULTS,
  type MixAudioPlanRequest,
  type SegmentPlan,
  type SegmentRange,
} from '../../src/common/rustTypes.js';
import {
  BT709_COLOR_TAG_ARGS,
  BT709_SETPARAMS,
  DEFAULT_CRF,
  DEFAULT_VAAPI_DEVICE,
  H264_VUI_BSF,
  HEVC_VUI_BSF,
  backendPixelFormat,
  buildRawvideoInputArgs,
  buildVideoFilterChain,
  codecTagFor,
  colorTagArgs,
  encoderArgs,
  encoderName,
  findFfmpegOnPath,
  inputColorTagArgs,
  isExecutableFile,
  requireFfmpegPath,
  resolveFfmpeg,
  resolveFfmpegPath,
  scaleFilter,
  setparamsPrecedesScale,
  trimFloat,
  validateFilterChain,
  vuiBsfArgs,
  vuiBsfForCodec,
} from '../../src/host/export/ffmpeg.js';
import {
  RustCliError,
  createRustExporter,
  loadNativeAddon,
  parseRustCliEnvelope,
  resolveRustCliPath,
  resolveRustNapiPath,
  runRustCli,
  type ConcatMixSpec,
  type RustCliOptions,
  type RustConcatMixReport,
} from '../../src/host/export/rustExporter.js';
import {
  MAX_SEGMENT_RETRIES,
  MIN_PARALLEL_SEGMENT_FRAMES,
  MIN_PARALLEL_SNIPPETS,
  PARALLEL_SEGMENT_MIN_FRAMES,
  SegmentCoordinator,
  readIdleWorkerCount,
  readQueuedPeerCount,
  shouldUseParallelSegments,
  type SegmentExporterLike,
  type SegmentPoolJob,
  type SegmentPoolLike,
  type SegmentRenderRequest,
} from '../../src/host/export/segmentCoordinator.js';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const workspaceRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

let tempRoot = '';

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'bandori-export-test-'));
});

afterAll(async () => {
  if (tempRoot.length > 0) await rm(tempRoot, { recursive: true, force: true });
});

/** Write a canonical 44-byte-header 16-bit mono PCM WAV sine tone. */
function writeToneWav(
  filePath: string,
  options: { sampleRate?: number; seconds?: number; frequency?: number; amplitude?: number } = {},
): void {
  const sampleRate = options.sampleRate ?? 48_000;
  const seconds = options.seconds ?? 1;
  const frequency = options.frequency ?? 440;
  const amplitude = options.amplitude ?? 0.6;
  const sampleCount = Math.round(sampleRate * seconds);
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.sin(2 * Math.PI * frequency * (i / sampleRate)) * amplitude;
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), 44 + i * 2);
  }
  writeFileSync(filePath, buffer);
}

// ---------------------------------------------------------------------------
// ffmpeg.ts — filter chain + colour tags
// ---------------------------------------------------------------------------

describe('ffmpeg filter chain (FFmpeg 7.0.2-safe)', () => {
  it('pins the BT.709 setparams constant and the default CRF', () => {
    expect(BT709_SETPARAMS).toBe(
      'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    );
    expect(DEFAULT_CRF).toBe(30);
    expect(DEFAULT_CRF).toBe(RUST_EXPORT_DEFAULTS.crf);
  });

  it('places setparams BEFORE scale and appends format + setsar', () => {
    const chain = buildVideoFilterChain({ width: 1920, height: 1080 });
    expect(chain.startsWith(`${BT709_SETPARAMS},`)).toBe(true);
    expect(chain.indexOf(BT709_SETPARAMS)).toBeLessThan(chain.indexOf('scale='));
    expect(chain).toContain('scale=1920:1080:flags=bicubic:out_color_matrix=bt709:out_range=tv');
    expect(chain.endsWith(',format=yuv420p,setsar=1')).toBe(true);
    expect(setparamsPrecedesScale(chain)).toBe(true);
    expect(() => validateFilterChain(chain)).not.toThrow();
  });

  it('orders setparams -> fps -> scale -> format -> setsar', () => {
    const chain = buildVideoFilterChain({
      width: 1280,
      height: 720,
      outputFormat: 'nv12',
      fps: 30,
    });
    const order = [
      BT709_SETPARAMS,
      'fps=30',
      'scale=1280:720:flags=bicubic:out_color_matrix=bt709:out_range=tv',
      'format=nv12',
      'setsar=1',
    ];
    let cursor = 0;
    for (const needle of order) {
      const index = chain.indexOf(needle, cursor);
      expect(index, `missing ${needle} after byte ${cursor} in ${chain}`).toBeGreaterThanOrEqual(0);
      cursor = index + needle.length;
    }
    expect(trimFloat(30)).toBe('30');
    expect(trimFloat(29.97)).toBe('29.97');
  });

  it('skips scale when the input is already sized but keeps the colour tag', () => {
    const chain = buildVideoFilterChain({ width: 1920, height: 1080, needsScale: false });
    expect(chain).not.toContain('scale=');
    expect(chain.startsWith(BT709_SETPARAMS)).toBe(true);
    expect(setparamsPrecedesScale(chain)).toBe(true);
  });

  it('rejects a chain where scale precedes setparams (regression guard)', () => {
    const unsafe = 'scale=1920:1080:out_color_matrix=bt709,format=yuv420p';
    expect(setparamsPrecedesScale(unsafe)).toBe(false);
    expect(() => validateFilterChain(unsafe)).toThrow(/FFmpeg 7\.0\.2/);

    const disabled = buildVideoFilterChain({
      width: 1920,
      height: 1080,
      tagBt709: false,
    });
    expect(disabled).not.toContain('setparams=');
    expect(setparamsPrecedesScale(disabled)).toBe(false);
    expect(() => validateFilterChain(disabled)).toThrow(/setparams/);
  });

  it('rejects odd dimensions and non-positive fps', () => {
    expect(() => buildVideoFilterChain({ width: 1921, height: 1080 })).toThrow(/even/);
    expect(() => buildVideoFilterChain({ width: 0, height: 1080 })).toThrow(/positive/);
    expect(() => buildVideoFilterChain({ width: 1280, height: 720, fps: 0 })).toThrow(/fps/);
    expect(scaleFilter(640, 360, 'lanczos')).toBe(
      'scale=640:360:flags=lanczos:out_color_matrix=bt709:out_range=tv',
    );
  });

  it('tags all four BT.709 limited-range fields on output and input', () => {
    expect([...BT709_COLOR_TAG_ARGS]).toEqual([
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
    ]);
    expect(colorTagArgs()).toEqual([...BT709_COLOR_TAG_ARGS]);
    expect(inputColorTagArgs()).toEqual(colorTagArgs());

    const input = buildRawvideoInputArgs({
      width: 1920,
      height: 1080,
      fps: 30,
      format: 'nv12',
    });
    expect(input.slice(0, 8)).toEqual([
      '-f',
      'rawvideo',
      '-pix_fmt',
      'nv12',
      '-s',
      '1920x1080',
      '-r',
      '30',
    ]);
    expect(input).toContain('-colorspace');
    expect(input.slice(-4)).toEqual(['-color_range', 'tv', '-i', '-']);
  });

  it('pins the VUI bitstream filters and the hvc1 tag', () => {
    expect(vuiBsfForCodec('h264')).toBe(H264_VUI_BSF);
    expect(vuiBsfForCodec('hevc')).toBe(HEVC_VUI_BSF);
    expect(H264_VUI_BSF).toBe(
      'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
    );
    expect(HEVC_VUI_BSF).toBe(
      'hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
    );
    expect(vuiBsfArgs('hevc')).toEqual(['-bsf:v', HEVC_VUI_BSF]);
    expect(codecTagFor('hevc')).toBe('hvc1');
    expect(codecTagFor('h264')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ffmpeg.ts — encoder args
// ---------------------------------------------------------------------------

describe('ffmpeg encoder args', () => {
  it('builds CPU (libx264 / libx265) args with the default crf 30', () => {
    const h264 = encoderArgs({ family: 'software' });
    expect(h264.join(' ')).toBe(
      '-c:v libx264 -preset veryfast -crf 30 -x264-params aq-mode=3:deblock=2,2:rc-lookahead=20',
    );

    const hevc = encoderArgs({ family: 'software', codec: 'hevc', crf: 27 });
    expect(hevc.join(' ')).toBe(
      '-c:v libx265 -preset medium -crf 27 -x265-params log-level=error -tag:v hvc1',
    );
  });

  it('builds QSV args (veryfast + async_depth 4, default low_power 1 before global_quality, explicit false disables)', () => {
    expect(encoderArgs({ family: 'qsv' }).join(' ')).toBe(
      '-c:v h264_qsv -preset veryfast -async_depth 4 -low_power 1 -global_quality 30',
    );
    expect(encoderArgs({ family: 'qsv', lowPower: false }).join(' ')).toBe(
      '-c:v h264_qsv -preset veryfast -async_depth 4 -global_quality 30',
    );
    const lowPower = encoderArgs({ family: 'qsv', codec: 'hevc', crf: 27, lowPower: true });
    expect(lowPower.join(' ')).toBe(
      '-c:v hevc_qsv -preset veryfast -async_depth 4 -low_power 1 -global_quality 27 -tag:v hvc1',
    );
    expect(lowPower.indexOf('-low_power')).toBeLessThan(lowPower.indexOf('-global_quality'));
  });

  it('builds VAAPI args with -vaapi_device, CQP and default -low_power 1 (explicit false disables)', () => {
    expect(encoderArgs({ family: 'vaapi' }).join(' ')).toBe(
      `-vaapi_device ${DEFAULT_VAAPI_DEVICE} -c:v h264_vaapi -low_power 1 -rc_mode CQP -qp 30`,
    );
    expect(encoderArgs({ family: 'vaapi', lowPower: false }).join(' ')).toBe(
      `-vaapi_device ${DEFAULT_VAAPI_DEVICE} -c:v h264_vaapi -rc_mode CQP -qp 30`,
    );
    expect(
      encoderArgs({
        family: 'vaapi',
        codec: 'hevc',
        crf: 28,
        lowPower: true,
        vaapiDevice: '/dev/dri/renderD129',
      }).join(' '),
    ).toBe(
      '-vaapi_device /dev/dri/renderD129 -c:v hevc_vaapi -low_power 1 -rc_mode CQP -qp 28 -tag:v hvc1',
    );
  });

  it('builds NVENC args (p4 + vbr + cq + -b:v 0) and adds hvc1 for HEVC', () => {
    expect(encoderArgs({ family: 'nvenc' }).join(' ')).toBe(
      '-c:v h264_nvenc -preset p4 -rc vbr -cq 30 -b:v 0',
    );
    expect(encoderArgs({ family: 'nvenc', codec: 'hevc', crf: 25 }).join(' ')).toBe(
      '-c:v hevc_nvenc -preset p4 -rc vbr -cq 25 -b:v 0 -tag:v hvc1',
    );
  });

  it('builds AMF / VideoToolbox args and reports the encoder names + pixel formats', () => {
    expect(encoderArgs({ family: 'amf', crf: 30 }).join(' ')).toBe(
      '-c:v h264_amf -rc cqp -qp_i 30 -qp_p 30',
    );
    expect(encoderArgs({ family: 'videotoolbox', crf: 30 }).join(' ')).toBe(
      '-c:v h264_videotoolbox -q:v 53',
    );
    expect(encoderName('qsv', 'hevc')).toBe('hevc_qsv');
    expect(encoderName('software', 'hevc')).toBe('libx265');
    expect(backendPixelFormat('qsv')).toBe('nv12');
    expect(backendPixelFormat('vaapi')).toBe('nv12');
    expect(backendPixelFormat('nvenc')).toBe('yuv420p');
    expect(backendPixelFormat('software')).toBe('yuv420p');
  });
});

// ---------------------------------------------------------------------------
// ffmpeg.ts — binary lookup
// ---------------------------------------------------------------------------

describe('ffmpeg binary lookup', () => {
  it('prefers BANDORI_FFMPEG_PATH, then ffmpeg-static, then PATH', () => {
    const envHit = resolveFfmpeg({
      env: { BANDORI_FFMPEG_PATH: '/opt/ffmpeg/bin/ffmpeg', PATH: '/usr/bin' },
      platform: 'linux',
      ffmpegStaticPath: '/static/ffmpeg',
      isExecutable: (candidate) => candidate === '/opt/ffmpeg/bin/ffmpeg',
    });
    expect(envHit).toEqual({ path: '/opt/ffmpeg/bin/ffmpeg', source: 'env' });

    const staticHit = resolveFfmpeg({
      env: { BANDORI_FFMPEG_PATH: '/missing/ffmpeg', PATH: '/usr/bin' },
      platform: 'linux',
      ffmpegStaticPath: '/static/ffmpeg',
      isExecutable: (candidate) => candidate === '/static/ffmpeg',
    });
    expect(staticHit).toEqual({ path: '/static/ffmpeg', source: 'ffmpeg-static' });

    const linuxOnPath = path.join('/opt/bin', 'ffmpeg');
    const pathHit = resolveFfmpeg({
      env: { PATH: '/usr/bin:/opt/bin' },
      platform: 'linux',
      ffmpegStaticPath: null,
      isExecutable: (candidate) => candidate === linuxOnPath,
    });
    expect(pathHit).toEqual({ path: linuxOnPath, source: 'path' });

    const winDir = 'D:\\tools';
    const winExpected = path.join(winDir, 'ffmpeg.exe');
    const winHit = resolveFfmpeg({
      env: { PATH: `C:\\missing;${winDir}` },
      platform: 'win32',
      ffmpegStaticPath: null,
      isExecutable: (candidate) => candidate === winExpected,
    });
    expect(winHit).toEqual({ path: winExpected, source: 'path' });

    const none = { env: { PATH: '' }, platform: 'linux' as const, ffmpegStaticPath: null };
    expect(resolveFfmpeg({ ...none, isExecutable: () => false })).toBeNull();
    expect(resolveFfmpegPath({ ...none, isExecutable: () => false })).toBeNull();
    expect(() => requireFfmpegPath({ ...none, isExecutable: () => false })).toThrow(
      /FFmpeg binary not found/,
    );
    expect(
      requireFfmpegPath({
        env: { PATH: '/opt/bin' },
        platform: 'linux',
        ffmpegStaticPath: null,
        isExecutable: (c) => c === linuxOnPath,
      }),
    ).toBe(linuxOnPath);
  });

  it('falls back to the bundled ffmpeg-static binary', () => {
    if (ffmpegStatic === null) return;
    const resolved = resolveFfmpeg({ env: {}, isExecutable: () => true });
    expect(resolved).toEqual({ path: ffmpegStatic, source: 'ffmpeg-static' });
  });

  it('scans PATH directories and ignores empty entries', () => {
    const hit = path.join('/usr/local/bin', 'ffmpeg');
    expect(findFfmpegOnPath(':/usr/local/bin:', 'linux', (candidate) => candidate === hit)).toBe(
      hit,
    );
    expect(findFfmpegOnPath('', 'linux', () => true)).toBeNull();
    expect(findFfmpegOnPath(undefined, 'linux', () => true)).toBeNull();
  });

  it('checks the real filesystem (isFile + POSIX exec bit)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bandori-ffmpeg-lookup-'));
    try {
      const binary = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
      writeFileSync(binary, 'stub');
      if (process.platform !== 'win32') chmodSync(binary, 0o755);

      expect(isExecutableFile(binary)).toBe(true);
      expect(isExecutableFile(dir)).toBe(false);
      expect(isExecutableFile(path.join(dir, 'missing'))).toBe(false);

      const viaPath = resolveFfmpeg({ env: { PATH: dir }, ffmpegStaticPath: null });
      expect(viaPath).toEqual({ path: binary, source: 'path' });

      const viaEnv = resolveFfmpeg({
        env: { BANDORI_FFMPEG_PATH: binary, PATH: dir },
        ffmpegStaticPath: null,
      });
      expect(viaEnv).toEqual({ path: binary, source: 'env' });

      if (process.platform !== 'win32') {
        chmodSync(binary, 0o644);
        expect(isExecutableFile(binary)).toBe(false);
        expect(
          resolveFfmpeg({ env: { BANDORI_FFMPEG_PATH: binary }, ffmpegStaticPath: null }),
        ).toBeNull();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// rustExporter.ts — envelope, path resolution, NAPI / CLI fallback
// ---------------------------------------------------------------------------

describe('rustExporter CLI wrapper', () => {
  it('parses the single-line JSON envelope and rejects garbage', () => {
    expect(parseRustCliEnvelope('{"ok":true,"result":{"a":1}}\n')).toEqual({
      ok: true,
      result: { a: 1 },
    });
    expect(parseRustCliEnvelope('{"ok":false,"error":"boom","code":"invalid-argument"}')).toEqual({
      ok: false,
      error: 'boom',
      code: 'invalid-argument',
    });
    expect(() => parseRustCliEnvelope('')).toThrow(RustCliError);
    expect(() => parseRustCliEnvelope('not json')).toThrow(RustCliError);
    expect(() => parseRustCliEnvelope('{"result":1}')).toThrow(/ok/);
  });

  it('resolves the CLI binary from explicit path -> env -> target/{release,debug}', () => {
    const targetDir = path.resolve('/repo', 'native', 'bandori-export-rs', 'target');
    const release = path.join(targetDir, 'release', 'bandori-export-rs');
    const debug = path.join(targetDir, 'debug', 'bandori-export-rs');
    const seen: string[] = [];

    expect(
      resolveRustCliPath({
        cwd: '/repo',
        platform: 'linux',
        env: {},
        exists: (candidate) => {
          seen.push(candidate);
          return candidate === debug;
        },
      }),
    ).toBe(debug);
    expect(seen).toEqual([release, debug]);

    expect(
      resolveRustCliPath({
        explicitPath: '/custom/bandori-export-rs',
        cwd: '/repo',
        platform: 'linux',
        env: {},
        exists: (candidate) => candidate === '/custom/bandori-export-rs',
      }),
    ).toBe('/custom/bandori-export-rs');

    expect(
      resolveRustCliPath({
        cwd: '/repo',
        platform: 'linux',
        env: { BANDORI_RUST_CLI_PATH: '/env/bandori-export-rs' },
        exists: (candidate) => candidate === '/env/bandori-export-rs',
      }),
    ).toBe('/env/bandori-export-rs');

    expect(
      resolveRustCliPath({ cwd: '/repo', platform: 'linux', env: {}, exists: () => false }),
    ).toBeNull();

    const winRelease = path.join(targetDir, 'release', 'bandori-export-rs.exe');
    expect(
      resolveRustCliPath({
        cwd: '/repo',
        platform: 'win32',
        env: {},
        exists: (candidate) => candidate.endsWith('.exe'),
      }),
    ).toBe(winRelease);
  });

  it('resolves the optional NAPI addon path', () => {
    const targetDir = path.resolve('/repo', 'native', 'bandori-export-rs', 'target');
    const release = path.join(targetDir, 'release', 'bandori-export-napi.node');
    expect(
      resolveRustNapiPath({ cwd: '/repo', env: {}, exists: (candidate) => candidate === release }),
    ).toBe(release);
    expect(
      resolveRustNapiPath({
        cwd: '/repo',
        env: { BANDORI_RUST_NAPI_PATH: '/x/addon.node' },
        exists: (candidate) => candidate === '/x/addon.node',
      }),
    ).toBe('/x/addon.node');
    expect(resolveRustNapiPath({ cwd: '/repo', env: {}, exists: () => false })).toBeNull();
  });

  it('loads the NAPI addon defensively (load failure -> null)', () => {
    const exists = (candidate: string): boolean => candidate.endsWith('bandori-export-napi.node');
    const fakeAddon = {
      version: () => '9.9.9',
      planSegments: () => '{}',
      concatSegmentsAsync: async () => '{}',
    };
    expect(loadNativeAddon({ cwd: '/repo', env: {}, exists, load: () => fakeAddon })).toBe(
      fakeAddon,
    );
    expect(
      loadNativeAddon({
        cwd: '/repo',
        env: {},
        exists,
        load: () => {
          throw new Error('ABI mismatch');
        },
      }),
    ).toBeNull();
    expect(
      loadNativeAddon({ cwd: '/repo', env: {}, exists, load: () => ({ version: 1 }) }),
    ).toBeNull();
    expect(loadNativeAddon({ cwd: '/repo', env: {}, exists: () => false })).toBeNull();
  });

  it('is disabled when useRustExporter is false', async () => {
    const exporter = createRustExporter({ useRustExporter: false, env: {}, exists: () => true });
    expect(exporter.mode).toBe('none');
    expect(exporter.available).toBe(false);
    expect(exporter.cliPath).toBeNull();
    expect(exporter.napiPath).toBeNull();
    expect(await exporter.version()).toBeNull();
    expect(await exporter.describe()).toEqual({ available: false, mode: 'none' });
    await expect(
      exporter.planSegments({ startFrame: 0, endFrame: 1800, fps: 30 }, 2),
    ).rejects.toBeInstanceOf(RustCliError);
  });

  it('prefers the NAPI addon when it loads and falls back to the CLI otherwise', async () => {
    const addonCalls: string[] = [];
    const fakeAddon = {
      version: () => '9.9.9',
      planSegments: (rangeJson: string, jobs: number) => {
        addonCalls.push(`plan:${rangeJson}:${jobs}`);
        return JSON.stringify({
          jobs,
          totalFrames: 1800,
          segments: [
            { index: 0, startFrame: 0, endFrame: 900, frameCount: 900 },
            { index: 1, startFrame: 900, endFrame: 1800, frameCount: 900 },
          ],
        });
      },
      concatSegmentsAsync: async () => {
        addonCalls.push('concat');
        return JSON.stringify({
          outPath: 'out.mp4',
          listPath: 'list.ffconcat',
          segments: 2,
          frames: 1800,
          durationSec: 60,
          codec: 'h264',
          bsfUsed: true,
          bytes: 5,
        });
      },
    };

    const napiExporter = createRustExporter({
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (candidate) => candidate.endsWith('bandori-export-napi.node'),
      loadAddon: () => fakeAddon,
    });
    expect(napiExporter.mode).toBe('napi');
    expect(await napiExporter.version()).toBe('9.9.9');
    const plan = await napiExporter.planSegments({ startFrame: 0, endFrame: 1800, fps: 30 }, 2);
    expect(plan.jobs).toBe(2);
    const report = await napiExporter.concatMix({
      outPath: 'out.mp4',
      fps: 30,
      segments: [
        { path: 'a.mp4', frames: 900 },
        { path: 'b.mp4', frames: 900 },
      ],
    });
    expect(report.bsfUsed).toBe(true);
    expect(addonCalls.length).toBe(2);

    // Same setup, but the addon fails to load -> CLI fallback.
    const calls: Array<{ args: string[]; options: RustCliOptions }> = [];
    const fallback = createRustExporter({
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (candidate) =>
        candidate.endsWith('bandori-export-napi.node') ||
        candidate.endsWith(path.join('target', 'release', 'bandori-export-rs')),
      loadAddon: () => {
        throw new Error('ABI mismatch');
      },
      runCli: async <T>(args: readonly string[], options: RustCliOptions): Promise<T> => {
        calls.push({ args: [...args], options });
        return {
          name: 'bandori-export-rs',
          version: '1.2.3',
          protocol: 1,
          crates: {},
        } as unknown as T;
      },
    });
    expect(fallback.mode).toBe('cli');
    expect(await fallback.version()).toBe('1.2.3');
    expect(calls[0]?.args).toEqual(['version']);
  });

  it('maps every wrapper call to the kebab-case CLI flags', async () => {
    const calls: Array<{ args: string[]; options: RustCliOptions }> = [];
    const fakeRunCli = async <T>(args: readonly string[], options: RustCliOptions): Promise<T> => {
      calls.push({ args: [...args], options });
      if (args[0] === 'version') {
        return {
          name: 'bandori-export-rs',
          version: '1.2.3',
          protocol: 1,
          crates: {},
        } as unknown as T;
      }
      if (args[0] === 'plan-segments') {
        return { jobs: 4, totalFrames: 7200, segments: [] } as unknown as T;
      }
      if (args[0] === 'mix-wav') {
        return {
          outPath: 'mix.wav',
          sampleRate: 48000,
          channels: 2,
          samples: 48000,
          durationSec: 1,
          bgmTracks: 1,
          seTracks: 0,
          voiceTracks: 0,
          warnings: [],
          bytes: 100,
        } as unknown as T;
      }
      if (args[0] === 'lipsync') {
        return { fps: 30, values: [0, 0.5] } as unknown as T;
      }
      if (args[0] === 'concat-mix') {
        return {
          outPath: 'out.mp4',
          listPath: 'list.ffconcat',
          segments: 2,
          frames: 1800,
          durationSec: 60,
          codec: 'h264',
          bsfUsed: true,
          bytes: 10,
        } as unknown as T;
      }
      throw new Error(`unexpected command ${args[0]}`);
    };

    const exporter = createRustExporter({
      useRustNapi: false,
      cwd: '/repo',
      platform: 'linux',
      env: {},
      exists: (candidate) =>
        candidate.endsWith(path.join('target', 'release', 'bandori-export-rs')),
      runCli: fakeRunCli,
    });
    expect(exporter.mode).toBe('cli');
    expect(exporter.available).toBe(true);
    expect(exporter.cliPath).not.toBeNull();

    expect(await exporter.version()).toBe('1.2.3');
    expect(calls[0]?.args).toEqual(['version']);
    expect(calls[0]?.options.cwd).toBe('/repo');

    const range: SegmentRange = { startFrame: 0, endFrame: 7200, fps: 30 };
    const plan = await exporter.planSegments(range, 4);
    expect(plan.jobs).toBe(4);
    expect(calls[1]?.args).toEqual([
      'plan-segments',
      '--range',
      JSON.stringify(range),
      '--jobs',
      '4',
    ]);

    const spec: MixAudioPlanRequest = {
      sampleRate: 48000,
      channels: 2,
      totalFrames: 30,
      fps: 30,
      outPath: 'mix.wav',
    };
    await exporter.mixWav(spec);
    expect(calls[2]?.args).toEqual(['mix-wav', '--spec', JSON.stringify(spec)]);

    const envelope = await exporter.lipSyncFromWav('tone.wav', 30);
    expect(envelope.fps).toBe(30);
    expect(calls[3]?.args).toEqual(['lipsync', '--wav', 'tone.wav', '--fps', '30']);

    const concatSpec: ConcatMixSpec = {
      outPath: 'out.mp4',
      fps: 30,
      segments: [
        { path: 'a.mp4', frames: 900 },
        { path: 'b.mp4', frames: 900 },
      ],
    };
    await exporter.concatMix(concatSpec, { ffmpegPath: '/usr/bin/ffmpeg' });
    expect(calls[4]?.args).toEqual([
      'concat-mix',
      '--spec',
      JSON.stringify(concatSpec),
      '--ffmpeg',
      '/usr/bin/ffmpeg',
    ]);

    const described = await exporter.describe();
    expect(described.available).toBe(true);
    expect(described.mode).toBe('cli');
    expect(described.version).toBe('1.2.3');
    expect(described.cliPath).toBe(exporter.cliPath);
  });

  it('reports mode none when neither addon nor CLI binary exists', () => {
    const exporter = createRustExporter({ cwd: '/repo', env: {}, exists: () => false });
    expect(exporter.mode).toBe('none');
    expect(exporter.available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// segmentCoordinator.ts — activation gates + mocked orchestration
// ---------------------------------------------------------------------------

class FakePool implements SegmentPoolLike {
  idleWorkerCount: number;
  queuedJobCount = 0;
  readonly submitted: string[] = [];

  constructor(idleWorkerCount = 4) {
    this.idleWorkerCount = idleWorkerCount;
  }

  async submit<T>(job: SegmentPoolJob<T>): Promise<T> {
    this.submitted.push(job.id);
    const controller = new AbortController();
    if (job.signal !== undefined) {
      if (job.signal.aborted) controller.abort(job.signal.reason);
      else
        job.signal.addEventListener('abort', () => controller.abort(job.signal?.reason), {
          once: true,
        });
    }
    return await job.execute({ jobId: job.id, workerId: 'worker-1', signal: controller.signal });
  }
}

interface ExporterCalls {
  readonly plans: Array<{ range: SegmentRange; jobs: number }>;
  readonly concats: Array<{ spec: ConcatMixSpec; options: { ffmpegPath?: string } | undefined }>;
}

function makePlan(totalFrames: number, jobs: number): SegmentPlan {
  const slice = Math.floor(totalFrames / jobs);
  const segments = Array.from({ length: jobs }, (_, index) => {
    const startFrame = index * slice;
    const endFrame = index === jobs - 1 ? totalFrames : startFrame + slice;
    return { index, startFrame, endFrame, frameCount: endFrame - startFrame };
  });
  return { jobs, totalFrames, segments };
}

function createFakeExporter(calls: ExporterCalls): SegmentExporterLike {
  return {
    async planSegments(range, jobs) {
      calls.plans.push({ range, jobs });
      return makePlan(range.endFrame - range.startFrame, jobs);
    },
    async concatMix(spec, options) {
      calls.concats.push({ spec, options });
      const report: RustConcatMixReport = {
        outPath: spec.outPath,
        listPath: spec.listPath ?? '',
        segments: spec.segments.length,
        frames: spec.totalFrames ?? spec.segments.reduce((sum, segment) => sum + segment.frames, 0),
        durationSec: (spec.totalFrames ?? 0) / spec.fps,
        codec: spec.codec ?? 'h264',
        bsfUsed: true,
        bytes: 4096,
      };
      return report;
    },
  };
}

describe('SegmentCoordinator activation gates', () => {
  const eligible = {
    totalFrames: 1800,
    exportJobs: 2,
    useRustExporter: true,
    memoryGuardrailOk: true,
    idleWorkers: 2,
    queuedPeers: 0,
    snippetCount: 10,
  };

  it('pins the threshold constants', () => {
    expect(MIN_PARALLEL_SEGMENT_FRAMES).toBe(900);
    expect(PARALLEL_SEGMENT_MIN_FRAMES).toBe(1800);
    expect(PARALLEL_SEGMENT_MIN_FRAMES).toBe(RUST_EXPORT_DEFAULTS.minParallelSegmentFrames);
    expect(MIN_PARALLEL_SNIPPETS).toBe(4);
    expect(MAX_SEGMENT_RETRIES).toBe(1);
  });

  it('requires every gate: jobs > 1, rust exporter, memory, idle workers, peers, snippets, 1800 frames', () => {
    expect(shouldUseParallelSegments(eligible)).toBe(true);
    expect(shouldUseParallelSegments({ ...eligible, totalFrames: 1799 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, exportJobs: 1 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, useRustExporter: false })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, memoryGuardrailOk: false })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, idleWorkers: 1 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, idleWorkers: 2, queuedPeers: 1 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, idleWorkers: 4, queuedPeers: 1 })).toBe(true);
    expect(shouldUseParallelSegments({ ...eligible, idleWorkers: 3, queuedPeers: 1 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, snippetCount: 3 })).toBe(false);
    expect(shouldUseParallelSegments({ ...eligible, snippetCount: undefined })).toBe(true);
  });

  it('reads idle workers / queued peers from getters or stats', () => {
    const pool = new FakePool(4);
    expect(readIdleWorkerCount(pool)).toBe(4);
    pool.queuedJobCount = 2;
    expect(readQueuedPeerCount(pool)).toBe(2);

    const statsOnly: SegmentPoolLike = {
      stats: { idleWorkerCount: 3, queuedJobs: 1 },
      submit: async <T>(job: SegmentPoolJob<T>): Promise<T> =>
        job.execute({ jobId: job.id, workerId: 'w', signal: new AbortController().signal }),
    };
    expect(readIdleWorkerCount(statsOnly)).toBe(3);
    expect(readQueuedPeerCount(statsOnly)).toBe(1);

    const bare: SegmentPoolLike = {
      submit: async <T>(job: SegmentPoolJob<T>): Promise<T> =>
        job.execute({ jobId: job.id, workerId: 'w', signal: new AbortController().signal }),
    };
    expect(readIdleWorkerCount(bare)).toBe(0);
    expect(readQueuedPeerCount(bare)).toBe(0);
  });
});

describe('SegmentCoordinator mocked orchestration', () => {
  function makeCoordinator(overrides: {
    pool?: FakePool;
    calls?: ExporterCalls;
    prepare?: (jobId: string) => Promise<{ audioPath?: string }>;
    renderSegment?: (request: SegmentRenderRequest) => Promise<void>;
    exportJobs?: number;
    removed?: string[];
  }): {
    coordinator: SegmentCoordinator;
    pool: FakePool;
    calls: ExporterCalls;
    prepareCalls: string[];
    renderCalls: SegmentRenderRequest[];
    removed: string[];
  } {
    const pool = overrides.pool ?? new FakePool(4);
    const calls = overrides.calls ?? { plans: [], concats: [] };
    const prepareCalls: string[] = [];
    const renderCalls: SegmentRenderRequest[] = [];
    const removed = overrides.removed ?? [];
    let clock = 0;
    const coordinator = new SegmentCoordinator({
      pool,
      exporter: createFakeExporter(calls),
      exportJobs: overrides.exportJobs ?? 2,
      snippetCount: 10,
      ffmpegPath: '/usr/bin/ffmpeg',
      makeTempDir: async () => '/tmp/bandori-segs-job-1',
      removeTempDir: async (dir) => {
        removed.push(dir);
      },
      now: () => (clock += 100),
      prepare: async (request) => {
        prepareCalls.push(request.jobId);
        return overrides.prepare
          ? await overrides.prepare(request.jobId)
          : { audioPath: path.join('/tmp/bandori-segs-job-1', 'mix.wav') };
      },
      renderSegment: async (request) => {
        renderCalls.push(request);
        if (overrides.renderSegment) await overrides.renderSegment(request);
      },
    });
    return { coordinator, pool, calls, prepareCalls, renderCalls, removed };
  }

  const request = {
    jobId: 'job-1',
    totalFrames: 1800,
    fps: 30,
    outPath: 'output/final.mp4',
    snippetCount: 10,
  };

  it('runs single-pass prepare -> plan-segments -> parallel render -> concat-mix', async () => {
    const { coordinator, pool, calls, prepareCalls, renderCalls, removed } = makeCoordinator({});
    const result = await coordinator.run(request);

    expect(result).not.toBeNull();
    expect(prepareCalls).toEqual(['job-1']);
    expect(pool.submitted).toEqual(['job-1:__prep', 'job-1:seg-0:0', 'job-1:seg-1:0']);
    expect(coordinator.idleWorkerCount()).toBe(4);

    expect(calls.plans).toEqual([{ range: { startFrame: 0, endFrame: 1800, fps: 30 }, jobs: 2 }]);

    const tempDir = '/tmp/bandori-segs-job-1';
    expect(renderCalls).toEqual([
      {
        jobId: 'job-1',
        index: 0,
        startFrame: 0,
        endFrame: 900,
        frameCount: 900,
        fps: 30,
        totalFrames: 1800,
        outPath: path.join(tempDir, 'segment-0000.mp4'),
        audioPath: path.join(tempDir, 'mix.wav'),
        attempt: 0,
        signal: expect.any(AbortSignal),
      },
      {
        jobId: 'job-1',
        index: 1,
        startFrame: 900,
        endFrame: 1800,
        frameCount: 900,
        fps: 30,
        totalFrames: 1800,
        outPath: path.join(tempDir, 'segment-0001.mp4'),
        audioPath: path.join(tempDir, 'mix.wav'),
        attempt: 0,
        signal: expect.any(AbortSignal),
      },
    ]);

    expect(calls.concats.length).toBe(1);
    const concat = calls.concats[0];
    expect(concat?.spec).toEqual({
      outPath: 'output/final.mp4',
      fps: 30,
      segments: [
        { path: path.join(tempDir, 'segment-0000.mp4'), frames: 900 },
        { path: path.join(tempDir, 'segment-0001.mp4'), frames: 900 },
      ],
      audioPath: path.join(tempDir, 'mix.wav'),
      codec: undefined,
      listPath: path.join(tempDir, 'concat.ffconcat'),
      totalFrames: 1800,
    });
    expect(concat?.options).toEqual({ ffmpegPath: '/usr/bin/ffmpeg' });

    expect(result).toMatchObject({
      outPath: 'output/final.mp4',
      totalFrames: 1800,
      fps: 30,
      jobs: 2,
      segments: 2,
      retries: 0,
      audioPath: path.join(tempDir, 'mix.wav'),
      durationMs: 100,
    });
    expect(result?.concat.bsfUsed).toBe(true);
    expect(removed).toEqual([tempDir]);
  });

  it('runs prepare only once for concurrent runs of the same job', async () => {
    const { coordinator, pool, prepareCalls } = makeCoordinator({});
    const [first, second] = await Promise.all([coordinator.run(request), coordinator.run(request)]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(prepareCalls).toEqual(['job-1']);
    expect(pool.submitted.filter((id) => id.endsWith(':__prep'))).toEqual(['job-1:__prep']);
  });

  it('retries a failed segment exactly once', async () => {
    const renderCalls: SegmentRenderRequest[] = [];
    const { coordinator, pool, calls } = makeCoordinator({
      renderSegment: async (segmentRequest) => {
        renderCalls.push(segmentRequest);
        if (segmentRequest.index === 1 && segmentRequest.attempt === 0) {
          throw new Error('segment 1 failed');
        }
      },
    });

    const result = await coordinator.run(request);
    expect(result?.retries).toBe(1);
    expect(renderCalls.filter((call) => call.index === 0).map((call) => call.attempt)).toEqual([0]);
    expect(renderCalls.filter((call) => call.index === 1).map((call) => call.attempt)).toEqual([
      0, 1,
    ]);
    expect(pool.submitted).toContain('job-1:seg-1:1');
    expect(calls.concats.length).toBe(1);
  });

  it('propagates a permanent segment failure after the retry budget is spent', async () => {
    const renderCalls: SegmentRenderRequest[] = [];
    const { coordinator, calls, removed } = makeCoordinator({
      renderSegment: async (segmentRequest) => {
        renderCalls.push(segmentRequest);
        if (segmentRequest.index === 1) throw new Error('segment 1 always fails');
      },
    });

    await expect(coordinator.run(request)).rejects.toThrow('segment 1 always fails');
    expect(renderCalls.filter((call) => call.index === 1).length).toBe(2);
    expect(calls.concats.length).toBe(0);
    expect(removed).toEqual(['/tmp/bandori-segs-job-1']);
  });

  it('returns null when the activation gates fail', async () => {
    const { coordinator, prepareCalls, renderCalls, removed } = makeCoordinator({
      exportJobs: 1,
    });
    expect(coordinator.shouldUseParallelSegments(request)).toBe(false);
    expect(await coordinator.run(request)).toBeNull();
    expect(prepareCalls).toEqual([]);
    expect(renderCalls).toEqual([]);
    expect(removed).toEqual([]);

    const idlePool = new FakePool(1);
    const idle = makeCoordinator({ pool: idlePool });
    expect(idle.coordinator.shouldUseParallelSegments(request)).toBe(false);
    expect(await idle.coordinator.run(request)).toBeNull();

    const busyPool = new FakePool(2);
    busyPool.queuedJobCount = 1;
    const busy = makeCoordinator({ pool: busyPool });
    expect(busy.coordinator.shouldUseParallelSegments(request)).toBe(false);

    const small = makeCoordinator({});
    expect(small.coordinator.shouldUseParallelSegments({ ...request, totalFrames: 1799 })).toBe(
      false,
    );
  });

  it('honours a pre-aborted signal before touching the temp dir or the pool', async () => {
    const { coordinator, pool, prepareCalls, removed } = makeCoordinator({});
    const controller = new AbortController();
    controller.abort(new Error('cancelled by user'));

    await expect(coordinator.run({ ...request, signal: controller.signal })).rejects.toThrow(
      'cancelled by user',
    );
    expect(prepareCalls).toEqual([]);
    expect(pool.submitted).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('passes request.jobs to plan-segments and forwards the concat-mix report', async () => {
    const { coordinator, calls } = makeCoordinator({});
    const result = await coordinator.run({ ...request, jobs: 2 });
    expect(calls.plans[0]?.jobs).toBe(2);
    expect(result?.concat.outPath).toBe('output/final.mp4');
    expect(result?.concat.frames).toBe(1800);
  });
});

// ---------------------------------------------------------------------------
// Real bandori-export-rs CLI (release binary built before this suite)
// ---------------------------------------------------------------------------

describe('bandori-export-rs CLI (real binary)', () => {
  let cliPath = '';

  beforeAll(() => {
    const resolved = resolveRustCliPath({ cwd: workspaceRoot, env: {} });
    if (resolved === null) {
      throw new Error(
        'bandori-export-rs release binary missing — run `cargo build --release --manifest-path native/bandori-export-rs/Cargo.toml --bin bandori-export-rs` first',
      );
    }
    cliPath = resolved;
  });

  it('version reports name, protocol and crate versions', async () => {
    const info = await runRustCli<{
      name: string;
      version: string;
      protocol: number;
      crates: Record<string, string>;
    }>(['version'], { binaryPath: cliPath });
    expect(info.name).toBe('bandori-export-rs');
    expect(info.protocol).toBe(1);
    expect(info.version.length).toBeGreaterThan(0);
    expect(typeof info.crates['bandori-core']).toBe('string');
  });

  it('plan-segments splits a 7200-frame range into 4 GOP-aligned slices', async () => {
    const exporter = createRustExporter({
      useRustNapi: false,
      cliPath,
      cwd: workspaceRoot,
      env: {},
    });
    expect(exporter.mode).toBe('cli');

    const plan = await exporter.planSegments({ startFrame: 0, endFrame: 7200, fps: 30 }, 4);
    expect(plan.jobs).toBe(4);
    expect(plan.totalFrames).toBe(7200);
    expect(plan.segments.length).toBe(4);
    expect(plan.segments[0]?.startFrame).toBe(0);
    expect(plan.segments[3]?.endFrame).toBe(7200);
    expect(plan.segments.reduce((sum, segment) => sum + segment.frameCount, 0)).toBe(7200);
    expect(plan.segments.every((segment) => segment.frameCount % 240 === 0)).toBe(true);

    const viaFlags = await runRustCli<SegmentPlan>(
      ['plan-segments', '--start-frame', '0', '--end-frame', '1800', '--fps', '30', '--jobs', '2'],
      { binaryPath: cliPath },
    );
    expect(viaFlags.jobs).toBe(2);
    expect(viaFlags.segments.map((segment) => segment.frameCount)).toEqual([900, 900]);
  });

  it('mix-wav mixes a BGM cue into a 48 kHz stereo WAV', async () => {
    const toneWav = path.join(tempRoot, 'tone.wav');
    const mixOut = path.join(tempRoot, 'mix.wav');
    writeToneWav(toneWav);

    const spec: MixAudioPlanRequest = {
      sampleRate: 48000,
      channels: 2,
      totalFrames: 30,
      fps: 30,
      bgm: [
        {
          path: toneWav,
          startSec: 0,
          durationSec: 0.5,
          volume: 1,
          fadeInSec: 0,
          fadeOutSec: 0,
          loop: false,
        },
      ],
      outPath: mixOut,
    };

    const exporter = createRustExporter({
      useRustNapi: false,
      cliPath,
      cwd: workspaceRoot,
      env: {},
    });
    const report = await exporter.mixWav(spec);
    expect(report.sampleRate).toBe(48000);
    expect(report.channels).toBe(2);
    expect(report.samples).toBe(48000);
    expect(report.bgmTracks).toBe(1);
    expect(report.warnings).toEqual([]);
    expect(existsSync(mixOut)).toBe(true);
    const bytes = readFileSync(mixOut);
    expect(bytes.length).toBeGreaterThan(44);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
  });

  it('lipsync returns one bounded envelope value per video frame', async () => {
    const toneWav = path.join(tempRoot, 'lipsync-tone.wav');
    writeToneWav(toneWav, { seconds: 1, frequency: 440, amplitude: 0.6 });

    const exporter = createRustExporter({
      useRustNapi: false,
      cliPath,
      cwd: workspaceRoot,
      env: {},
    });
    const envelope = await exporter.lipSyncFromWav(toneWav, 30);
    expect(envelope.fps).toBe(30);
    expect(envelope.values.length).toBe(30);
    expect(envelope.values.some((value) => value > 0.3)).toBe(true);
    expect(envelope.values.every((value) => value >= 0 && value <= 1)).toBe(true);
  });

  it('surfaces CLI error envelopes as RustCliError with the stable code', async () => {
    await expect(runRustCli(['definitely-not-a-command'], { binaryPath: cliPath })).rejects.toThrow(
      RustCliError,
    );
    try {
      await runRustCli(['plan-segments'], { binaryPath: cliPath });
      throw new Error('expected plan-segments without a range to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(RustCliError);
      expect((error as RustCliError).code).toBe('invalid-argument');
    }
  });
});
