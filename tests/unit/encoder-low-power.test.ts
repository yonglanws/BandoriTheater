/**
 * Wave 2 P1-9 encoder `low_power` defaults, Intel platform mapping and cached
 * 3-frame trial encode probing tests.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BandoriConfigSchema, VideoConfigSchema } from '../../src/common/configSchema.js';
import { resolveEncoderFamily } from '../../src/host/export/adapter.js';
import {
  clearEncoderProbeCache,
  encoderArgs,
  probeEncoderWorks,
  selectWorkingEncoderArgs,
  type EncoderProbeRunner,
} from '../../src/host/export/ffmpeg.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REAL_FFMPEG = existsSync('D:/ffmpeg/bin/ffmpeg.exe')
  ? 'D:/ffmpeg/bin/ffmpeg.exe'
  : path.join(REPO_ROOT, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');

beforeEach(() => {
  clearEncoderProbeCache();
});

describe('P1-9 encoderArgs and video.lowPower defaults', () => {
  it('defaults encoderArgs lowPower to true (explicit false still disables it)', () => {
    expect(encoderArgs({ family: 'vaapi' })).toContain('-low_power');
    const vaapiDefault = encoderArgs({ family: 'vaapi' });
    const idx = vaapiDefault.indexOf('-low_power');
    expect(idx).toBeGreaterThan(-1);
    expect(vaapiDefault[idx + 1]).toBe('1');
    expect(vaapiDefault).toContain('h264_vaapi');

    const qsvDefault = encoderArgs({ family: 'qsv' });
    expect(qsvDefault.join(' ')).toContain('-low_power 1');
    expect(encoderArgs({ family: 'vaapi', lowPower: false })).not.toContain('-low_power');
    expect(encoderArgs({ family: 'qsv', lowPower: false })).not.toContain('-low_power');
  });

  it('defaults video.lowPower to true in config schema and BandoriConfigSchema', () => {
    expect(VideoConfigSchema.parse({}).lowPower).toBe(true);
    expect(VideoConfigSchema.parse({ lowPower: false }).lowPower).toBe(false);
    expect(BandoriConfigSchema.parse({}).video.lowPower).toBe(true);
  });
});

describe('P1-9 resolveEncoderFamily platform mapping', () => {
  it('honors explicit vaapi and qsv without rewriting them', () => {
    expect(resolveEncoderFamily({ encoder: 'vaapi' }, { platform: 'win32' })).toBe('vaapi');
    expect(resolveEncoderFamily({ encoder: 'vaapi' }, { platform: 'linux' })).toBe('vaapi');
    expect(resolveEncoderFamily({ encoder: 'qsv' }, { platform: 'linux' })).toBe('qsv');
  });

  it('maps intel to qsv on Windows and to vaapi on Linux only with DRI render node + vaapi hwaccel', () => {
    expect(resolveEncoderFamily({ encoder: 'intel' }, { platform: 'win32' })).toBe('qsv');
    expect(
      resolveEncoderFamily(
        { encoder: 'intel' },
        {
          platform: 'linux',
          listDriNodes: () => ['renderD128'],
          listHwaccels: () => 'Hardware acceleration methods:\nvaapi\nqsv\ncuda',
        },
      ),
    ).toBe('vaapi');
    expect(
      resolveEncoderFamily(
        { encoder: 'intel' },
        {
          platform: 'linux',
          listDriNodes: () => ['renderD128'],
          listHwaccels: () => 'cuda\nnvenc',
        },
      ),
    ).toBe('qsv');
    expect(
      resolveEncoderFamily(
        { encoder: 'intel' },
        { platform: 'linux', listDriNodes: () => [], listHwaccels: () => 'vaapi' },
      ),
    ).toBe('qsv');
  });
});

describe('P1-9 probeEncoderWorks cache and fallback chain', () => {
  it('falls back from low_power (exit 1) to same hardware family non-low_power (exit 0) without -low_power', async () => {
    const runner: EncoderProbeRunner = vi.fn(async (args) => {
      const hasLp = args.includes('-low_power');
      return hasLp ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 };
    });
    const sel = await selectWorkingEncoderArgs({
      ffmpegPath: '/usr/bin/ffmpeg',
      family: 'qsv',
      codec: 'h264',
      lowPower: true,
      runner,
    });
    expect(sel.family).toBe('qsv');
    expect(sel.lowPower).toBe(false);
    expect(sel.fellBack).toBe(true);
    expect(sel.args).not.toContain('-low_power');
    expect(sel.args).toContain('h264_qsv');
  });

  it('falls back to CPU libx264 when both LP and non-LP probes exit 1', async () => {
    const runner: EncoderProbeRunner = vi.fn(async () => ({ ok: false, exitCode: 1 }));
    const sel = await selectWorkingEncoderArgs({
      ffmpegPath: '/usr/bin/ffmpeg',
      family: 'vaapi',
      lowPower: true,
      runner,
    });
    expect(sel.family).toBe('software');
    expect(sel.lowPower).toBe(false);
    expect(sel.args).toContain('libx264');
    expect(sel.args).not.toContain('-low_power');
  });

  it('calls underlying runner once for repeated same-key probes, re-probes on different lowPower key', async () => {
    const runner = vi.fn(async (_args: readonly string[]) => ({ ok: true, exitCode: 0 }));
    const base = {
      ffmpegPath: '/usr/bin/ffmpeg',
      family: 'vaapi' as const,
      lowPower: true,
      runner,
    };
    // Concurrent calls with same key also coalesce into one probe.
    const [a, b, c] = await Promise.all([
      probeEncoderWorks(base),
      probeEncoderWorks(base),
      probeEncoderWorks(base),
    ]);
    expect(a && b && c).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);

    // Two more sequential calls with same key still hit resolved cache.
    await probeEncoderWorks(base);
    await probeEncoderWorks(base);
    expect(runner).toHaveBeenCalledTimes(1);

    // Different lowPower key triggers a fresh probe.
    await probeEncoderWorks({ ...base, lowPower: false });
    expect(runner).toHaveBeenCalledTimes(2);

    // selectWorkingEncoderArgs benefits from the same cache across multiple invocations.
    const sel1 = await selectWorkingEncoderArgs(base);
    const sel2 = await selectWorkingEncoderArgs(base);
    expect(sel1.lowPower).toBe(true);
    expect(sel2.lowPower).toBe(true);
    expect(runner).toHaveBeenCalledTimes(2); // no extra probes beyond the two cached keys
  });

  it('runner options receive AbortSignal, timeoutMs and sanitized env (no secret env keys)', async () => {
    const prevKey = process.env.BANDORI_TEST_FAKE_SECRET_TOKEN;
    process.env.BANDORI_TEST_FAKE_SECRET_TOKEN = 'must-not-leak';
    try {
      let seenEnv: NodeJS.ProcessEnv | undefined;
      let seenTimeout: number | undefined;
      const runner: EncoderProbeRunner = async (_args, opts) => {
        seenEnv = opts.env;
        seenTimeout = opts.timeoutMs;
        expect(opts.signal).toBeInstanceOf(AbortSignal);
        return { ok: true, exitCode: 0 };
      };
      await probeEncoderWorks({
        ffmpegPath: '/usr/bin/ffmpeg',
        family: 'qsv',
        timeoutMs: 1234,
        runner,
      });
      expect(seenTimeout).toBe(1234);
      expect(seenEnv?.['BANDORI_TEST_FAKE_SECRET_TOKEN']).toBeUndefined();
    } finally {
      if (prevKey === undefined) delete process.env.BANDORI_TEST_FAKE_SECRET_TOKEN;
      else process.env.BANDORI_TEST_FAKE_SECRET_TOKEN = prevKey;
    }
  });

  it('real default runner encodes 3 lavfi frames with libx264 (true) and fails for unknown encoder (false)', async () => {
    clearEncoderProbeCache();
    const ok = await probeEncoderWorks({
      ffmpegPath: REAL_FFMPEG,
      family: 'software',
      codec: 'h264',
      lowPower: false,
      timeoutMs: 10_000,
    });
    expect(ok).toBe(true);

    const bad = await probeEncoderWorks({
      ffmpegPath: REAL_FFMPEG,
      family: 'software',
      args: ['-c:v', 'definitely_missing_encoder_xyz'],
      timeoutMs: 10_000,
    });
    expect(bad).toBe(false);
  }, 30_000);
});
