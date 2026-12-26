/**
 * Wave 2 P1-4 / P1-10 audio limiter and mixing integrity regression tests.
 *
 * Includes pure span/filtergraph tests, DI-driven `mixExportAudio` tests, and
 * real `.node` NAPI + real ffmpeg integration checks (all temp files in
 * `os.tmpdir()` and cleaned up).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, promises as fs, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseStoryScript } from '../../src/common/storySchema.js';
import { decodeWavToMonoSamples } from '../../src/common/wavDecode.js';
import {
  ALIMITER_SUFFIX,
  buildBgmTrackSpans,
  buildFallbackAmixFilterPart,
  buildFallbackAudioFilterParts,
  createEnsurePcmWav,
} from '../../src/host/export/audioMixPlan.js';
import { mixExportAudio, type MixExportAudioOptions } from '../../src/host/export/audioMux.js';
import {
  createRustExporter,
  resolveRustNapiPath,
  type RustMixReport,
} from '../../src/host/export/rustExporter.js';
import { runProcess } from '../../src/host/export/adapter.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FFMPEG = existsSync('D:/ffmpeg/bin/ffmpeg.exe')
  ? 'D:/ffmpeg/bin/ffmpeg.exe'
  : path.join(REPO_ROOT, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');
const FFPROBE = existsSync('D:/ffmpeg/bin/ffprobe.exe') ? 'D:/ffmpeg/bin/ffprobe.exe' : null;

const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `bandori-audiop1-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch(() => undefined);
  }
});

function writePcm16WavSync(
  filePath: string,
  samples: Float32Array,
  sampleRate = 48_000,
  channels = 1,
): void {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(s * 32768), 44 + i * 2);
  }
  writeFileSync(filePath, buf);
}

function sineBuf(durationSec: number, amp: number, freq: number, sr = 48_000): Float32Array {
  const n = Math.round(durationSec * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  }
  return out;
}

function runFfmpegOk(args: readonly string[]): string {
  const r = spawnSync(FFMPEG, [...args], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(
      `ffmpeg exited ${r.status}: ${Buffer.from(r.stderr).toString('utf8').slice(-2000)}`,
    );
  }
  return Buffer.from(r.stderr).toString('utf8');
}

/**
 * Decode to interleaved stereo f32le (`-ac 2`) without letting modern ffmpeg apply
 * its `1/sqrt(2)` equal-power stereo->mono matrix (which inflates in-phase stereo
 * peaks by sqrt(2)). Peak/RMS over all interleaved samples equals per-channel peak/RMS.
 */
function decodeF32StereoInterleaved(filePath: string): Float32Array {
  const r = spawnSync(
    FFMPEG,
    ['-v', 'error', '-i', filePath, '-f', 'f32le', '-ac', '2', '-ar', '48000', '-'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0) {
    throw new Error(`decode failed: ${Buffer.from(r.stderr).toString('utf8')}`);
  }
  const b = Buffer.from(r.stdout);
  const out = new Float32Array(b.byteLength / 4);
  for (let i = 0; i < out.length; i += 1) out[i] = b.readFloatLE(i * 4);
  return out;
}

const decodeF32MonoFromMedia = decodeF32StereoInterleaved;

function rmsInWindow(samples: Float32Array, sr: number, t0: number, t1: number): number {
  const channels = 2; // decodeF32MonoFromMedia returns interleaved stereo
  const i0 = Math.max(0, Math.floor(t0 * sr) * channels);
  const i1 = Math.min(samples.length, Math.floor(t1 * sr) * channels);
  let sum = 0;
  let count = 0;
  for (let i = i0; i + 1 < i1; i += channels) {
    const l = samples[i] ?? 0;
    const r = samples[i + 1] ?? 0;
    sum += l * l + r * r;
    count += 2;
  }
  return Math.sqrt(sum / Math.max(1, count));
}

function maxAbs(samples: Float32Array): number {
  let m = 0;
  for (const s of samples) m = Math.max(m, Math.abs(s));
  return m;
}

function makeCleanMixReport(overrides: Partial<RustMixReport> = {}): RustMixReport {
  return {
    outPath: 'mix.wav',
    sampleRate: 48_000,
    channels: 2,
    samples: 48_000,
    durationSec: 1,
    bgmTracks: 0,
    seTracks: 0,
    voiceTracks: 0,
    warnings: [],
    failedCues: [],
    droppedCueCount: 0,
    bytes: 44,
    ...overrides,
  };
}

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

  it('real NAPI mixWav limits overlapping full-scale tracks below -1 dBFS and ffprobe/ffmpeg verify it', async () => {
    const resolved = resolveRustNapiPath({ cwd: REPO_ROOT });
    if (resolved === null)
      throw new Error('bandori-export-napi.node missing (run npm run build:rust)');
    const rust = createRustExporter({ useRustNapi: true, napiPath: resolved });
    const dir = await makeTempDir('softlimit');
    const t1 = path.join(dir, 's1.wav');
    const t2 = path.join(dir, 's2.wav');
    const t3 = path.join(dir, 's3.wav');
    writePcm16WavSync(t1, sineBuf(0.5, 0.95, 180));
    writePcm16WavSync(t2, sineBuf(0.5, 0.95, 180));
    writePcm16WavSync(t3, sineBuf(0.5, 0.95, 180));
    const out = path.join(dir, 'out.wav');

    const report = await rust.mixWav(
      {
        sampleRate: 48_000,
        channels: 2,
        totalFrames: 15,
        fps: 30,
        se: [
          { path: t1, atSec: 0, volume: 1 },
          { path: t2, atSec: 0, volume: 1 },
          { path: t3, atSec: 0, volume: 1 },
        ],
        outPath: out,
      },
      {},
    );
    expect(report.warnings).toStrictEqual([]);
    expect(report.failedCues ?? []).toStrictEqual([]);
    expect(report.droppedCueCount ?? 0).toBe(0);

    const decodedNode = decodeWavToMonoSamples(new Uint8Array(await fs.readFile(out)))!;
    const peakNode = maxAbs(decodedNode.samples);
    const decodedFfmpeg = decodeF32MonoFromMedia(out);
    const peakFfmpeg = maxAbs(decodedFfmpeg);
    // 16-bit PCM quantization rounds `0.8912509 * 32768 = 29204.51` to integer LSB `29205`
    // (`29205/32768 = 0.89126587` = -0.99986 dBFS). Allow exact LSB round bound (<= 1 LSB).
    const lsbCeiling = Math.round(0.8912509 * 32768) / 32768;
    expect(peakNode).toBeLessThanOrEqual(lsbCeiling + 1e-9);
    expect(peakFfmpeg).toBeLessThanOrEqual(lsbCeiling + 1e-6);
    expect(peakFfmpeg).toBeGreaterThan(0.8);

    if (FFPROBE !== null) {
      const probe = spawnSync(
        FFPROBE,
        [
          '-v',
          'error',
          '-show_entries',
          'stream=sample_rate,channels,duration',
          '-of',
          'json',
          out,
        ],
        { encoding: 'utf8' },
      );
      expect(probe.status).toBe(0);
      const meta = JSON.parse(probe.stdout) as {
        streams: Array<{ sample_rate: string; duration?: string }>;
      };
      expect(meta.streams[0]?.sample_rate).toBe('48000');
    }
  });
});

describe('P1-10 BGM continuous spans and fallback ducking graph', () => {
  it('merges same track across 3 scene events into 1 span and crossfades once on track switch', () => {
    const paths = new Map<string, string>([
      ['bgma', '/music/a.mp3'],
      ['bgmb', '/music/b.mp3'],
    ]);
    const events = [
      { ms: 0, id: 'bgmA', volume: 1 },
      { ms: 10_000, id: 'bgmA', volume: 0.8 },
      { ms: 20_000, id: 'bgmA', volume: 1 },
      { ms: 30_000, id: 'bgmB', volume: 1 },
    ];
    const opts = {
      totalMs: 45_000,
      resolvePath: (id: string) => paths.get(id.toLowerCase()),
    };
    const spans = buildBgmTrackSpans(events, opts);
    expect(spans).toHaveLength(2);
    const aSpans = spans.filter((s) => s.path === '/music/a.mp3');
    expect(aSpans).toHaveLength(1);
    const a = aSpans[0]!;
    const b = spans.find((s) => s.path === '/music/b.mp3')!;
    expect(a.startMs).toBe(0);
    expect(a.endMs).toBe(31_200); // 1.2 s crossfade overlap with B
    expect(a.fadeInSec).toBeCloseTo(1.2, 6);
    expect(a.fadeOutSec).toBeCloseTo(1.2, 6);
    expect(b.startMs).toBe(30_000);
    expect(b.durationSec).toBeCloseTo(15, 6);
    expect(b.fadeInSec).toBeCloseTo(1.2, 6);

    // With crossfadeSec: 0 spans butt-join cleanly at the switch point.
    const abutted = buildBgmTrackSpans(events, { ...opts, crossfadeSec: 0 });
    expect(abutted).toHaveLength(2);
    expect(abutted[0]!.endMs).toBe(abutted[1]!.startMs);
    expect(abutted[0]!.fadeOutSec).toBeCloseTo(1.4, 6);
  });

  it('ends a BGM span on silence (`bgm: null` / 00_Muon) and restarts cleanly after silence', () => {
    const paths = new Map<string, string>([['bgma', '/music/a.mp3']]);
    const spans = buildBgmTrackSpans(
      [
        { ms: 0, id: 'bgmA', volume: 1 },
        { ms: 5_000, id: null, volume: 1 },
        { ms: 10_000, id: 'bgmA', volume: 1 },
      ],
      {
        totalMs: 20_000,
        resolvePath: (id) => paths.get(id.toLowerCase()),
        isSilence: (id) => id === '00_Muon',
      },
    );
    expect(spans).toHaveLength(2);
    expect(spans[0]!.startMs).toBe(0);
    expect(spans[0]!.endMs).toBe(5_000);
    expect(spans[1]!.startMs).toBe(10_000);
    expect(spans[1]!.endMs).toBe(20_000);
  });

  it('fallback filtergraph only references existing labels and includes sidechaincompress only when voice+BGM coexist', () => {
    const both = buildFallbackAudioFilterParts({
      bgmLabels: ['[bgm_0]', '[bgm_2]'],
      seLabels: ['[se_5]'],
      voiceLabels: ['[v_3]'],
    }).join(';');
    expect(both).toContain('asplit=2');
    expect(both).toContain(
      'sidechaincompress=threshold=0.03:ratio=4:attack=20:release=500:makeup=1',
    );
    expect(both).toContain('[voice_mix]');
    expect(both).toContain('[bgm_ducked]');
    expect(both).toContain('apad');
    expect(both).toContain('[voice_sc]');
    expect(both).toContain('alimiter=limit=0.891251:level=false');
    expect(both).not.toContain('limit=0.95');

    const bgmOnly = buildFallbackAudioFilterParts({
      bgmLabels: ['[bgm_0]'],
      seLabels: [],
      voiceLabels: [],
    }).join(';');
    expect(bgmOnly).not.toContain('sidechaincompress');
    expect(bgmOnly).not.toContain('asplit');
    expect(bgmOnly).not.toContain('apad');
    expect(bgmOnly).toContain('alimiter=limit=0.891251:level=false');

    const voiceOnly = buildFallbackAudioFilterParts({
      bgmLabels: [],
      seLabels: [],
      voiceLabels: ['[v_0]'],
    }).join(';');
    expect(voiceOnly).not.toContain('sidechaincompress');
    expect(voiceOnly).not.toContain('asplit');
    expect(voiceOnly).not.toContain('apad');
  });

  it('real ffmpeg accepts BGM-only, voice-only, voice+BGM+SE filtergraphs (exit 0)', async () => {
    const dir = await makeTempDir('filtergraph');
    const bgm = path.join(dir, 'bgm.wav');
    const voice = path.join(dir, 'voice.wav');
    const se = path.join(dir, 'se.wav');
    writePcm16WavSync(bgm, sineBuf(2, 0.3, 220));
    writePcm16WavSync(voice, sineBuf(2, 0.4, 600));
    writePcm16WavSync(se, sineBuf(0.3, 0.5, 900));

    const cases: Array<{
      args: string[];
      labels: Parameters<typeof buildFallbackAudioFilterParts>[0];
      base: string[];
    }> = [
      {
        args: ['-i', bgm],
        labels: { bgmLabels: ['[bgm_0]'], seLabels: [], voiceLabels: [] },
        base: ['[0:a]aresample=48000[bgm_0]'],
      },
      {
        args: ['-i', voice],
        labels: { bgmLabels: [], seLabels: [], voiceLabels: ['[v_0]'] },
        base: ['[0:a]aresample=48000[v_0]'],
      },
      {
        args: ['-i', bgm, '-i', voice, '-i', se],
        labels: { bgmLabels: ['[bgm_0]'], seLabels: ['[se_2]'], voiceLabels: ['[v_1]'] },
        base: [
          '[0:a]aresample=48000[bgm_0]',
          '[1:a]aresample=48000[v_1]',
          '[2:a]aresample=48000[se_2]',
        ],
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const parts = [...c.base, ...buildFallbackAudioFilterParts(c.labels)];
      const out = path.join(dir, `out-${i}.wav`);
      const stderr = runFfmpegOk([
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        ...c.args,
        '-filter_complex',
        parts.join(';'),
        '-map',
        '[aout]',
        '-c:a',
        'pcm_s16le',
        out,
      ]);
      expect(stderr).toBe('');
      const decoded = decodeWavToMonoSamples(new Uint8Array(await fs.readFile(out)))!;
      expect(decoded.samples.length).toBeGreaterThan(40_000);
      expect(maxAbs(decoded.samples)).toBeGreaterThan(0.05);
    }
  });
});

describe('P1-10 ensurePcmWav dedup, concurrency limit and failedCues fallback', () => {
  it('deduplicates concurrent same-source requests, normalizes voice to WAV, and caps concurrency at 4', async () => {
    const dir = await makeTempDir('dedup');
    let active = 0;
    let peak = 0;
    let calls = 0;
    const normalize = createEnsurePcmWav({
      tempDir: dir,
      maxConcurrency: 4,
      runTranscode: async (args) => {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise((r) => setTimeout(r, 20));
          expect(args).toContain('-c:a');
          expect(args[args.length - 1]).toMatch(/\.wav$/);
        } finally {
          active -= 1;
        }
      },
    });
    // 6 concurrent identical SE requests + 2 distinct voice requests.
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => normalize.normalize('D:/assets/se_boom.mp3')),
      normalize.normalize('D:/assets/voiceA.mp3'),
      normalize.normalize('D:/assets/voiceB.mp3'),
    ]);
    expect(calls).toBe(3); // 1 for shared SE + 2 distinct voices
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(results[0]).toBe(results[5]);
    expect(results[0]).not.toBe(results[6]);

    // 12 distinct sources -> concurrency still capped at <= 4.
    peak = 0;
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => normalize.normalize(`D:/assets/se_${i}.mp3`)),
    );
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBe(4);
  });

  it('evicts rejected transcode promises from cache so a later retry can succeed', async () => {
    const dir = await makeTempDir('dedup-err');
    let n = 0;
    const norm = createEnsurePcmWav({
      tempDir: dir,
      runTranscode: async () => {
        n += 1;
        if (n === 1) throw new Error('ffmpeg transient failure');
      },
    });
    await expect(norm.normalize('D:/assets/bgm.wav')).rejects.toThrow('transient');
    await expect(norm.normalize('D:/assets/bgm.wav')).resolves.toMatch(/\.wav$/);
    expect(n).toBe(2);
  });

  it('mixExportAudio deduplicates 6 identical SE sources + 2 voices and passes voice WAVs to mixWav', async () => {
    const dir = await makeTempDir('mix-dedup');
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'mix-se-story',
      title: 't',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
      initial: { bgId: 'bg1', bgBundle: 'b', bgm: null, bgmVolume: 1 },
      beats: [
        ...Array.from({ length: 6 }, (_, i) => ({
          kind: 'sound',
          id: `se-${i}`,
          channel: 'se',
          seBundleName: 'pack',
          se: 'SE_BOOM',
          volume: 1,
        })),
        {
          kind: 'say',
          id: 'v1',
          speakerId: 36,
          displayName: 't',
          body: 'a',
          lipSyncMode: 1,
          motions: [],
        },
        {
          kind: 'say',
          id: 'v2',
          speakerId: 36,
          displayName: 't',
          body: 'b',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });

    let transcodeCalls = 0;
    let active = 0;
    let peak = 0;
    let capturedSpec:
      Parameters<NonNullable<MixExportAudioOptions['rustExporter']>['mixWav']>[0] | null = null;
    const rustMock = {
      available: true,
      mixWav: vi.fn(
        async (
          spec: Parameters<NonNullable<MixExportAudioOptions['rustExporter']>['mixWav']>[0],
        ) => {
          capturedSpec = spec;
          return makeCleanMixReport({
            bgmTracks: spec.bgm?.length ?? 0,
            seTracks: spec.se?.length ?? 0,
            voiceTracks: spec.voice?.length ?? 0,
          });
        },
      ),
    };
    const runFfmpeg = vi.fn(
      async (_args: readonly string[], _signal?: AbortSignal): Promise<void> => undefined,
    );
    const transcode = vi.fn(async () => {
      transcodeCalls += 1;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
    });
    const moveFile = vi.fn(async () => undefined);
    const beatStartMs = new Map<string, number>();
    story.beats.forEach((b, i) => beatStartMs.set(b.id, i * 200));

    const res = await mixExportAudio({
      bgmEvents: [],
      beats: story.beats,
      beatStartMs,
      bgmPaths: new Map(),
      sePaths: new Map([['pack:SE_BOOM', 'D:/assets/se_boom.mp3']]),
      voiceWavs: new Map([
        ['v1', { path: 'D:/assets/voice1.mp3', durationSec: 1, volume: 1 }],
        ['v2', { path: 'D:/assets/voice2.mp3', durationSec: 1, volume: 1 }],
      ]),
      totalMs: 4000,
      totalSec: 4,
      fps: 30,
      frameCount: 120,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: rustMock,
      tempVideoPath: path.join(dir, 'v.mp4'),
      tempMuxPath: path.join(dir, 'mux.mp4'),
      finalMp4Path: path.join(dir, 'out.mp4'),
      warn: vi.fn(),
      deps: { runFfmpeg, moveFile, transcode },
    });

    expect(res.mixedByRust).toBe(true);
    expect(transcodeCalls).toBe(3); // 1 shared SE + 2 distinct voices
    expect(peak).toBeLessThanOrEqual(4);
    expect(capturedSpec).not.toBeNull();
    const spec = capturedSpec!;
    expect(spec.voice).toHaveLength(2);
    for (const v of spec.voice ?? []) {
      expect(v.path.endsWith('.wav')).toBe(true);
      expect(path.resolve(path.dirname(v.path))).toBe(path.resolve(dir));
      expect(v.path).not.toBe('D:/assets/voice1.mp3');
    }
    const sePathsInSpec = new Set((spec.se ?? []).map((s) => s.path));
    expect(sePathsInSpec.size).toBe(1); // all 6 SE cues share the single normalized WAV
  });

  it('mock mixWav returning droppedCueCount>0 retries once then falls back to ffmpeg with sidechain ducking and records reason', async () => {
    const dir = await makeTempDir('mix-fallback');
    const rustMock = {
      available: true,
      mixWav: vi
        .fn()
        .mockResolvedValueOnce(
          makeCleanMixReport({ failedCues: ['bad-source.wav'], droppedCueCount: 1 }),
        )
        .mockResolvedValueOnce(
          makeCleanMixReport({ failedCues: ['bad-source.wav'], droppedCueCount: 1 }),
        ),
    };
    const runFfmpeg = vi.fn(
      async (_args: readonly string[], _signal?: AbortSignal): Promise<void> => undefined,
    );
    const moveFile = vi.fn(async () => undefined);
    const transcode = vi.fn(async () => undefined);
    const warn = vi.fn();
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'fallback-story',
      title: 't',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
      initial: { bgId: 'bg1', bgBundle: 'b', bgm: 'bgm1', bgmVolume: 1 },
      beats: [
        {
          kind: 'say',
          id: 'say1',
          speakerId: 36,
          displayName: 't',
          body: 'hi',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });

    const res = await mixExportAudio({
      bgmEvents: [{ ms: 0, id: 'bgm1', volume: 1 }],
      beats: story.beats,
      beatStartMs: new Map([['say1', 500]]),
      bgmPaths: new Map([['bgm1', 'D:/assets/bgm.mp3']]),
      sePaths: new Map(),
      voiceWavs: new Map([['say1', { path: 'D:/assets/v.wav', durationSec: 1, volume: 1 }]]),
      totalMs: 4000,
      totalSec: 4,
      fps: 30,
      frameCount: 120,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: rustMock,
      tempVideoPath: path.join(dir, 'v.mp4'),
      tempMuxPath: path.join(dir, 'mux.mp4'),
      finalMp4Path: path.join(dir, 'out.mp4'),
      warn,
      deps: { runFfmpeg, moveFile, transcode },
    });

    expect(rustMock.mixWav).toHaveBeenCalledTimes(2); // initial + one PCM16 retry
    expect(res.mixedByRust).toBe(false);
    expect(res.audioMixerEngine).toBe('ffmpeg');
    expect(res.rustMixFallbackReason).toBeTruthy();
    expect(res.rustMixFailedCues).toContain('bad-source.wav');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fallback'), 'rust_mix_fallback');
    const muxCall = runFfmpeg.mock.calls.find((c) =>
      (c[0] as readonly string[]).includes('-filter_complex'),
    );
    expect(muxCall).toBeDefined();
    const args = muxCall![0] as readonly string[];
    const fc = args[args.indexOf('-filter_complex') + 1]!;
    expect(fc).toContain('sidechaincompress');
    expect(fc).toContain('alimiter=limit=0.891251:level=false');
    expect(moveFile).toHaveBeenCalledWith(path.join(dir, 'mux.mp4'), path.join(dir, 'out.mp4'));
  });

  it('succeeds on the PCM16 retry when second mixWav has no dropped cues (mixedByRust stays true)', async () => {
    const dir = await makeTempDir('mix-retry-ok');
    const rustMock = {
      available: true,
      mixWav: vi
        .fn()
        .mockResolvedValueOnce(makeCleanMixReport({ failedCues: ['x.wav'], droppedCueCount: 1 }))
        .mockResolvedValueOnce(makeCleanMixReport({ droppedCueCount: 0, failedCues: [] })),
    };
    const runFfmpeg = vi.fn(
      async (_args: readonly string[], _signal?: AbortSignal): Promise<void> => undefined,
    );
    const res = await mixExportAudio({
      bgmEvents: [{ ms: 0, id: 'bgm1', volume: 1 }],
      beats: [],
      beatStartMs: new Map(),
      bgmPaths: new Map([['bgm1', 'D:/assets/bgm.mp3']]),
      sePaths: new Map(),
      voiceWavs: new Map(),
      totalMs: 3000,
      totalSec: 3,
      fps: 30,
      frameCount: 90,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: rustMock,
      tempVideoPath: path.join(dir, 'v.mp4'),
      tempMuxPath: path.join(dir, 'mux.mp4'),
      finalMp4Path: path.join(dir, 'out.mp4'),
      warn: vi.fn(),
      deps: {
        runFfmpeg,
        moveFile: vi.fn(async () => undefined),
        transcode: vi.fn(async () => undefined),
      },
    });
    expect(res.mixedByRust).toBe(true);
    expect(res.audioMixerEngine).toBe('rust');
    expect(rustMock.mixWav).toHaveBeenCalledTimes(2);
    // Fallback filtergraph (which uses -filter_complex) was never invoked.
    expect(
      runFfmpeg.mock.calls.some((c) => (c[0] as readonly string[]).includes('-filter_complex')),
    ).toBe(false);
  });

  it('real NAPI mixWav with a missing clip drops it (failedCues on real .node) and mixExportAudio falls back to real ffmpeg output', async () => {
    const resolved = resolveRustNapiPath({ cwd: REPO_ROOT });
    if (resolved === null) throw new Error('bandori-export-napi.node missing');
    const realRust = createRustExporter({ useRustNapi: true, napiPath: resolved });

    // Verify real .node serializes camelCase failedCues / droppedCueCount.
    const dir = await makeTempDir('real-napi-drop');
    const realBgm = path.join(dir, 'bgm.wav');
    writePcm16WavSync(realBgm, sineBuf(2, 0.4, 330));
    const direct = await realRust.mixWav(
      {
        sampleRate: 48_000,
        channels: 2,
        totalFrames: 30,
        fps: 30,
        bgm: [
          {
            path: realBgm,
            startSec: 0,
            durationSec: 1,
            volume: 1,
            fadeInSec: 0,
            fadeOutSec: 0,
            loop: true,
          },
          {
            path: path.join(dir, 'does-not-exist.wav'),
            startSec: 0,
            durationSec: 1,
            volume: 1,
            loop: true,
          },
        ],
        outPath: path.join(dir, 'direct.wav'),
      },
      {},
    );
    expect(direct.droppedCueCount).toBe(1);
    expect(direct.failedCues).toHaveLength(1);
    expect(direct.failedCues![0]).toContain('does-not-exist.wav');

    // Wrapper delegates to REAL .node mixWav but appends one nonexistent SE cue each call,
    // so real Rust genuinely reports droppedCueCount>0/failedCues while fallback ffmpeg
    // receives valid BGM audio and must succeed.
    const droppedPath = path.join(dir, 'missing-injected-se.wav');
    const wrappedRust: Pick<typeof realRust, 'available' | 'mixWav'> = {
      available: true,
      mixWav: (spec, opts) =>
        realRust.mixWav(
          {
            ...spec,
            se: [...(spec.se ?? []), { path: droppedPath, atSec: 0, volume: 1 }],
          },
          opts,
        ),
    };
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'real-drop',
      title: 't',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
      initial: { bgId: 'bg1', bgBundle: 'b', bgm: 'bgmBad', bgmVolume: 1 },
      beats: [{ kind: 'wait', id: 'w0', durationSec: 2 }],
    });
    const videoPath = path.join(dir, 'video.mp4');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=64x64:r=10:d=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      videoPath,
    ]);
    const finalMp4 = path.join(dir, 'final.mp4');
    const res = await mixExportAudio({
      bgmEvents: [{ ms: 0, id: 'bgmBad', volume: 1 }],
      beats: story.beats,
      beatStartMs: new Map([['w0', 0]]),
      bgmPaths: new Map([['bgmbad', realBgm]]),
      sePaths: new Map(),
      voiceWavs: new Map(),
      totalMs: 2000,
      totalSec: 2,
      fps: 30,
      frameCount: 20,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: wrappedRust,
      tempVideoPath: videoPath,
      tempMuxPath: path.join(dir, 'mux.mp4'),
      finalMp4Path: finalMp4,
      warn: vi.fn(),
      deps: {
        runFfmpeg: (args, signal) => runProcess(FFMPEG, args, signal),
        moveFile: async (src, dest) => fs.rename(src, dest),
      },
    });
    expect(res.rustMixRetried).toBe(true);
    expect(res.mixedByRust).toBe(false);
    expect(res.audioMixerEngine).toBe('ffmpeg');
    expect(res.rustMixFallbackReason).toContain('failed');
    expect(existsSync(finalMp4)).toBe(true);
  });
});

describe('P1-10 real ffmpeg sidechain ducking measurement and fallback output', () => {
  it('sidechaincompress lowers BGM RMS during loud voice and full mixExportAudio ffmpeg fallback produces bounded non-silent audio', async () => {
    const dir = await makeTempDir('duck-rms');
    const sr = 48_000;
    const dur = 4;
    const n = sr * dur;
    const bgmSamples = new Float32Array(n);
    const voiceSamples = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      bgmSamples[i] = 0.45 * Math.sin(2 * Math.PI * 180 * t);
      if (t >= 1.5 && t < 3.5) {
        voiceSamples[i] = 0.9 * Math.sin(2 * Math.PI * 600 * t);
      }
    }
    const bgmWav = path.join(dir, 'bgm.wav');
    const voiceWav = path.join(dir, 'voice.wav');
    writePcm16WavSync(bgmWav, bgmSamples, sr);
    writePcm16WavSync(voiceWav, voiceSamples, sr);

    // 1) Isolate BGM-only gain vs sidechain-compressed BGM (no limiter on this probe).
    const soloOut = path.join(dir, 'bgm-solo.wav');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      bgmWav,
      '-af',
      'volume=0.38',
      '-c:a',
      'pcm_s16le',
      soloOut,
    ]);
    const duckedOut = path.join(dir, 'bgm-ducked.wav');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      bgmWav,
      '-i',
      voiceWav,
      '-filter_complex',
      '[0:a]aresample=48000,volume=0.38[bgm];[bgm][1:a]sidechaincompress=threshold=0.03:ratio=4:attack=20:release=500:makeup=1[bgm_d]',
      '-map',
      '[bgm_d]',
      '-c:a',
      'pcm_s16le',
      duckedOut,
    ]);
    const solo = decodeF32MonoFromMedia(soloOut);
    const ducked = decodeF32MonoFromMedia(duckedOut);
    const soloRmsNoVoice = rmsInWindow(solo, sr, 0.2, 1.2);
    const soloRmsInVoice = rmsInWindow(solo, sr, 1.8, 3.2);
    const duckRmsNoVoice = rmsInWindow(ducked, sr, 0.2, 1.2);
    const duckRmsInVoice = rmsInWindow(ducked, sr, 1.8, 3.2);
    expect(duckRmsInVoice).toBeLessThan(soloRmsInVoice * 0.7); // strong BGM attenuation while voice plays
    expect(duckRmsNoVoice / Math.max(1e-6, soloRmsNoVoice)).toBeGreaterThan(0.75); // non-voice mostly unaffected

    // 2) Full mixExportAudio ffmpeg fallback (voice + BGM) with real video and real ffmpeg.
    const videoPath = path.join(dir, 'video.mp4');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=64x64:r=10:d=4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      videoPath,
    ]);
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'real-fallback',
      title: 't',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
      initial: { bgId: 'bg1', bgBundle: 'b', bgm: 'bgm1', bgmVolume: 1 },
      beats: [
        {
          kind: 'say',
          id: 'say1',
          speakerId: 36,
          displayName: 't',
          body: 'hi',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });
    const finalMp4 = path.join(dir, 'final-fallback.mp4');
    const res = await mixExportAudio({
      bgmEvents: [{ ms: 0, id: 'bgm1', volume: 1 }],
      beats: story.beats,
      beatStartMs: new Map([['say1', 0]]),
      bgmPaths: new Map([['bgm1', bgmWav]]),
      sePaths: new Map(),
      voiceWavs: new Map([['say1', { path: voiceWav, durationSec: 4, volume: 1 }]]),
      totalMs: 4000,
      totalSec: 4,
      fps: 10,
      frameCount: 40,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: null, // force ffmpeg fallback path
      tempVideoPath: videoPath,
      tempMuxPath: path.join(dir, 'mux.mp4'),
      finalMp4Path: finalMp4,
      warn: vi.fn(),
      deps: {
        runFfmpeg: (args, signal) => runProcess(FFMPEG, args, signal),
        moveFile: async (src, dest) => fs.rename(src, dest),
      },
    });
    expect(res.mixedByRust).toBe(false);
    expect(res.audioMixerEngine).toBe('ffmpeg');
    expect(existsSync(finalMp4)).toBe(true);
    const outPcm = decodeF32MonoFromMedia(finalMp4);
    const peak = maxAbs(outPcm);
    expect(peak).toBeGreaterThan(0.05); // non-silent
    expect(peak).toBeLessThan(1.0); // bounded below full scale (record exact AAC post-limiter peak)

    // Also measure the fallback filtergraph straight to PCM WAV (pre-AAC) to separate
    // `alimiter` peak vs AAC MDCT reconstruction overshoot.
    const bgmLabels = ['[bgm_wav]'];
    const voiceLabels = ['[voice_wav]'];
    const graph = [
      '[0:a]aresample=48000[bgm_wav]',
      '[1:a]aresample=48000[voice_wav]',
      ...buildFallbackAudioFilterParts({ bgmLabels, seLabels: [], voiceLabels }),
    ].join(';');
    const pcmOut = path.join(dir, 'fallback-pcm.wav');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      bgmWav,
      '-i',
      voiceWav,
      '-filter_complex',
      graph,
      '-map',
      '[aout]',
      '-c:a',
      'pcm_s16le',
      pcmOut,
    ]);
    const pcmPeak = maxAbs(decodeF32MonoFromMedia(pcmOut));
    expect(pcmPeak).toBeGreaterThan(0.05);
    expect(pcmPeak).toBeLessThanOrEqual(0.95); // pure PCM alimiter peak near -1 dBFS
  });

  it('ffmpeg fallback keeps BGM tail audible after last voice ends (sidechain apad, no early EOF)', async () => {
    const dir = await makeTempDir('duck-tail');
    const sr = 48_000;
    const bgmWav = path.join(dir, 'bgm-tail.wav');
    const voiceWav = path.join(dir, 'voice-short.wav');
    writePcm16WavSync(bgmWav, sineBuf(6, 0.45, 180, sr), sr);
    writePcm16WavSync(voiceWav, sineBuf(1.5, 0.9, 600, sr), sr);

    const videoPath = path.join(dir, 'video-tail.mp4');
    runFfmpegOk([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=64x64:r=10:d=6',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      videoPath,
    ]);
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'tail-fallback',
      title: 't',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual', displayName: 'Tomori' }],
      initial: { bgId: 'bg1', bgBundle: 'b', bgm: 'bgm1', bgmVolume: 1 },
      beats: [
        {
          kind: 'say',
          id: 'say1',
          speakerId: 36,
          displayName: 't',
          body: 'hi',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });
    const finalMp4 = path.join(dir, 'final-tail.mp4');
    const res = await mixExportAudio({
      bgmEvents: [{ ms: 0, id: 'bgm1', volume: 1 }],
      beats: story.beats,
      beatStartMs: new Map([['say1', 500]]), // voice plays 0.5s..2.0s only
      bgmPaths: new Map([['bgm1', bgmWav]]),
      sePaths: new Map(),
      voiceWavs: new Map([['say1', { path: voiceWav, durationSec: 1.5, volume: 1 }]]),
      totalMs: 6000,
      totalSec: 6,
      fps: 10,
      frameCount: 60,
      codec: 'h264',
      ffmpegPath: FFMPEG,
      jobTempDir: dir,
      tempFiles: [],
      rustExporter: null, // force ffmpeg fallback path
      tempVideoPath: videoPath,
      tempMuxPath: path.join(dir, 'mux-tail.mp4'),
      finalMp4Path: finalMp4,
      warn: vi.fn(),
      deps: {
        runFfmpeg: (args, signal) => runProcess(FFMPEG, args, signal),
        moveFile: async (src, dest) => fs.rename(src, dest),
      },
    });
    expect(res.mixedByRust).toBe(false);
    expect(res.audioMixerEngine).toBe('ffmpeg');
    const outPcm = decodeF32MonoFromMedia(finalMp4); // interleaved stereo
    const decodedSec = outPcm.length / (sr * 2);
    // Before apad, sidechain EOF truncated audio at ~2.0s even though video/BGM run 6s.
    expect(decodedSec).toBeGreaterThan(5.5);
    expect(decodedSec).toBeLessThan(6.2);
    const preVoiceRms = rmsInWindow(outPcm, sr, 0.05, 0.4);
    const tailBgmRms = rmsInWindow(outPcm, sr, 3.0, 4.5); // after voice & 500ms release, before 1.2s fade-out
    expect(tailBgmRms).toBeGreaterThan(0.05);
    expect(tailBgmRms).toBeGreaterThan(preVoiceRms * 0.5);
  });
});
