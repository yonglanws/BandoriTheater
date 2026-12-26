/**
 * Phase 4 audio mux orchestration: Rust `mix-wav` primary path with PCM16 WAV
 * normalization of every source (BGM, SE and voice), deduplicated transcodes,
 * `failedCues` detection + one retry + ffmpeg `amix` sidechain-ducking fallback.
 *
 * All subprocess and filesystem side effects are injected via `options.deps` so
 * tests can drive the real orchestration with `mixWav` / transcode spies.
 */

import path from 'node:path';

import { isSilenceBgm, type StoryBeat } from '../../common/storySchema.js';
import type { VideoCodec } from '../../common/rustTypes.js';
import type { RustExporter, RustMixReport } from './rustExporter.js';
import { vuiBsfForCodec } from './ffmpeg.js';
import {
  buildBgmTrackSpans,
  buildFallbackAudioFilterParts,
  createEnsurePcmWav,
  type BgmEventInput,
  type BgmTrackSpan,
  type WavNormalizerStats,
} from './audioMixPlan.js';

const AMBIENT_SE_RE = /RAIN|WIND|WATERFALL|CROWD|AUDIENCE|CITY|TRAIN|CICADA|WAVE|NOISE/i;

export interface AudioVoiceWavInfo {
  readonly path: string;
  readonly durationSec: number;
  readonly volume: number;
}

export interface MixExportAudioOptions {
  readonly bgmEvents: readonly BgmEventInput[];
  readonly beats: readonly StoryBeat[];
  readonly beatStartMs: ReadonlyMap<string, number>;
  readonly bgmPaths: ReadonlyMap<string, string>;
  readonly sePaths: ReadonlyMap<string, string>;
  readonly voiceWavs: ReadonlyMap<string, AudioVoiceWavInfo>;
  readonly totalMs: number;
  readonly totalSec: number;
  readonly fps: number;
  readonly frameCount: number;
  readonly codec: VideoCodec;
  readonly ffmpegPath: string;
  readonly jobTempDir: string;
  readonly tempFiles: string[];
  readonly signal?: AbortSignal;
  readonly rustExporter: Pick<RustExporter, 'available' | 'mixWav'> | null;
  readonly tempVideoPath: string;
  readonly tempMuxPath: string;
  readonly finalMp4Path: string;
  readonly warn: (message: string, code?: string) => void;
  readonly crossfadeSec?: number;
  readonly deps: {
    readonly runFfmpeg: (args: readonly string[], signal?: AbortSignal) => Promise<void>;
    readonly moveFile: (src: string, dest: string) => Promise<void>;
    /** Optional separate transcode runner spy (defaults to `runFfmpeg`). */
    readonly transcode?: (args: readonly string[], signal?: AbortSignal) => Promise<void>;
  };
}

export interface MixExportAudioResult {
  readonly mixedByRust: boolean;
  readonly audioMixerEngine: 'rust' | 'ffmpeg' | 'none';
  readonly rustMixFallbackReason: string | null;
  readonly rustMixFailedCues: readonly string[];
  readonly rustMixRetried: boolean;
  readonly bgmSpans: readonly BgmTrackSpan[];
  readonly bgmTracks: number;
  readonly seTracks: number;
  readonly voiceTracks: number;
  readonly transcodeStats: WavNormalizerStats;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Export cancelled');
  }
}

function mixHasDroppedCues(report: RustMixReport): boolean {
  const failed = Array.isArray(report.failedCues) ? report.failedCues : [];
  const dropped = report.droppedCueCount ?? failed.length;
  return dropped > 0 || failed.length > 0;
}

export async function mixExportAudio(
  options: MixExportAudioOptions,
): Promise<MixExportAudioResult> {
  const { signal } = options;
  const isSilence = (bgmId: string): boolean => isSilenceBgm(bgmId);
  const bgmSpans = buildBgmTrackSpans(options.bgmEvents, {
    totalMs: options.totalMs,
    resolvePath: (bgmId) => options.bgmPaths.get(bgmId.toLowerCase()),
    crossfadeSec: options.crossfadeSec ?? 1.2,
    isSilence,
  });

  const ffInputs: string[] = ['-i', options.tempVideoPath];
  const filterParts: string[] = [];
  const mixLabels: string[] = [];
  const bgmLabels: string[] = [];
  const seLabels: string[] = [];
  const voiceLabels: string[] = [];
  let inputIdx = 1;
  let bgmTracks = 0;
  let seTracks = 0;
  let voiceTracks = 0;

  for (let i = 0; i < bgmSpans.length; i += 1) {
    const span = bgmSpans[i];
    if (span === undefined) continue;
    ffInputs.push('-stream_loop', '-1', '-i', span.path);
    const lbl = `bgm_span_${i}`;
    const vol = Math.max(0.05, Math.min(1, span.volume)) * 0.38;
    const fadeIn = span.fadeInSec > 0.001 ? `,afade=t=in:st=0:d=${span.fadeInSec.toFixed(3)}` : '';
    const fadeOut =
      span.fadeOutSec > 0.001
        ? `,afade=t=out:st=${Math.max(0, span.durationSec - span.fadeOutSec).toFixed(3)}:d=${span.fadeOutSec.toFixed(3)}`
        : '';
    const delayMs = Math.round(span.startMs);
    filterParts.push(
      `[${inputIdx}:a]atrim=0:${span.durationSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,volume=${vol.toFixed(3)}${fadeIn}${fadeOut},adelay=${delayMs}|${delayMs}[${lbl}]`,
    );
    const bracketed = `[${lbl}]`;
    mixLabels.push(bracketed);
    bgmLabels.push(bracketed);
    inputIdx += 1;
    bgmTracks += 1;
  }

  const pushSeFilter = (
    srcPath: string,
    ms: number,
    isAmb: boolean,
    volumeFactor: number,
    prefix: string,
  ): void => {
    ffInputs.push('-i', srcPath);
    const lbl = `${prefix}_${inputIdx}`;
    const seVol = (isAmb ? 0.16 : 0.48) * volumeFactor;
    const ambFx = isAmb ? ',lowpass=f=3200,afade=t=in:st=0:d=1.5' : '';
    const delayMs = Math.round(ms);
    filterParts.push(
      `[${inputIdx}:a]aresample=48000${ambFx},volume=${seVol.toFixed(3)},adelay=${delayMs}|${delayMs}[${lbl}]`,
    );
    const bracketed = `[${lbl}]`;
    mixLabels.push(bracketed);
    seLabels.push(bracketed);
    inputIdx += 1;
    seTracks += 1;
  };

  for (const beat of options.beats) {
    const ms = options.beatStartMs.get(beat.id);
    if (ms === undefined) continue;
    if (beat.kind === 'sound' && beat.channel === 'se' && beat.seBundleName && beat.se) {
      const p = options.sePaths.get(`${beat.seBundleName}:${beat.se}`);
      if (p === undefined) continue;
      pushSeFilter(p, ms, AMBIENT_SE_RE.test(beat.se), beat.volume, 'se');
    } else if (beat.kind === 'say' && beat.inlineSound !== undefined) {
      const p = options.sePaths.get(`${beat.inlineSound.seBundleName}:${beat.inlineSound.se}`);
      if (p === undefined) continue;
      pushSeFilter(p, ms, AMBIENT_SE_RE.test(beat.inlineSound.se), beat.inlineSound.volume, 'ise');
    }
  }

  for (const [beatId, wav] of options.voiceWavs.entries()) {
    const ms = options.beatStartMs.get(beatId);
    if (ms === undefined) continue;
    ffInputs.push('-i', wav.path);
    const lbl = `v_${inputIdx}`;
    const delayMs = Math.round(ms);
    filterParts.push(
      `[${inputIdx}:a]aresample=48000,volume=${(1.05 * wav.volume).toFixed(3)},adelay=${delayMs}|${delayMs}[${lbl}]`,
    );
    const bracketed = `[${lbl}]`;
    mixLabels.push(bracketed);
    voiceLabels.push(bracketed);
    inputIdx += 1;
    voiceTracks += 1;
  }

  const normalizer = createEnsurePcmWav({
    tempDir: options.jobTempDir,
    ...(signal !== undefined ? { signal } : {}),
    maxConcurrency: 4,
    runTranscode: (args, sig) =>
      (options.deps.transcode ?? options.deps.runFfmpeg)(args, sig ?? signal),
  });

  const runFfmpeg = options.deps.runFfmpeg;
  const moveFile = options.deps.moveFile;

  const muxRustMixedWav = async (wavPath: string): Promise<void> => {
    await runFfmpeg(
      [
        '-y',
        '-i',
        options.tempVideoPath,
        '-i',
        wavPath,
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'copy',
        '-bsf:v',
        vuiBsfForCodec(options.codec),
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-b:a',
        '160k',
        '-t',
        options.totalSec.toFixed(3),
        '-movflags',
        '+faststart',
        options.tempMuxPath,
      ],
      signal,
    );
    throwIfAborted(signal);
    await moveFile(options.tempMuxPath, options.finalMp4Path);
  };

  const buildRustSpec = async (
    outPath: string,
    forceFresh: boolean,
  ): Promise<Parameters<RustExporter['mixWav']>[0]> => {
    const [rustBgm, rustSe, rustVoice] = await Promise.all([
      Promise.all(
        bgmSpans.map(async (s) => ({
          path: await normalizer.normalize(s.path, { ambient: false, forceFresh }),
          startSec: s.startSec,
          durationSec: s.durationSec,
          volume: Math.max(0.05, Math.min(1, s.volume)) * 0.38,
          fadeInSec: s.fadeInSec,
          fadeOutSec: s.fadeOutSec,
          loop: s.loop,
        })),
      ),
      (async () => {
        const tasks: Array<Promise<{ path: string; atSec: number; volume: number }>> = [];
        for (const beat of options.beats) {
          const ms = options.beatStartMs.get(beat.id);
          if (ms === undefined) continue;
          if (beat.kind === 'sound' && beat.channel === 'se' && beat.seBundleName && beat.se) {
            const fp = options.sePaths.get(`${beat.seBundleName}:${beat.se}`);
            if (fp === undefined) continue;
            const isAmb = AMBIENT_SE_RE.test(beat.se);
            tasks.push(
              normalizer
                .normalize(fp, { ambient: isAmb, forceFresh })
                .then((p) => ({
                  path: p,
                  atSec: ms / 1000,
                  volume: (isAmb ? 0.16 : 0.48) * beat.volume,
                })),
            );
          } else if (beat.kind === 'say' && beat.inlineSound !== undefined) {
            const fp = options.sePaths.get(
              `${beat.inlineSound.seBundleName}:${beat.inlineSound.se}`,
            );
            if (fp === undefined) continue;
            const isAmb = AMBIENT_SE_RE.test(beat.inlineSound.se);
            tasks.push(
              normalizer.normalize(fp, { ambient: isAmb, forceFresh }).then((p) => ({
                path: p,
                atSec: ms / 1000,
                volume: (isAmb ? 0.16 : 0.48) * beat.inlineSound!.volume,
              })),
            );
          }
        }
        return Promise.all(tasks);
      })(),
      (async () => {
        const tasks: Array<Promise<{ path: string; atSec: number; volume: number }>> = [];
        for (const [beatId, wav] of options.voiceWavs.entries()) {
          const ms = options.beatStartMs.get(beatId);
          if (ms === undefined) continue;
          // Voice is ALWAYS normalized to canonical PCM16 WAV before Rust mixer.
          tasks.push(
            normalizer
              .normalize(wav.path, { ambient: false, forceFresh })
              .then((p) => ({ path: p, atSec: ms / 1000, volume: 1.05 * wav.volume })),
          );
        }
        return Promise.all(tasks);
      })(),
    ]);
    return {
      sampleRate: 48_000,
      channels: 2,
      totalFrames: options.frameCount,
      fps: options.fps,
      bgm: rustBgm,
      se: rustSe,
      voice: rustVoice,
      outPath,
    };
  };

  const activeRust = options.rustExporter;
  let mixedByRust = false;
  let audioMixerEngine: 'rust' | 'ffmpeg' | 'none' = mixLabels.length > 0 ? 'ffmpeg' : 'none';
  let rustMixFallbackReason: string | null = null;
  let rustMixFailedCues: string[] = [];
  let rustMixRetried = false;

  if (activeRust !== null && activeRust.available && mixLabels.length > 0) {
    try {
      throwIfAborted(signal);
      const mixOut1 = path.join(options.jobTempDir, 'rust-mix.wav');
      const mixOut2 = path.join(options.jobTempDir, 'rust-mix-retry.wav');
      options.tempFiles.push(mixOut1, mixOut2);

      const spec1 = await buildRustSpec(mixOut1, false);
      throwIfAborted(signal);
      const res1 = await activeRust.mixWav(spec1, { signal });
      throwIfAborted(signal);

      if (!mixHasDroppedCues(res1)) {
        await muxRustMixedWav(mixOut1);
        mixedByRust = true;
      } else {
        rustMixRetried = true;
        rustMixFailedCues = [...(res1.failedCues ?? [])];
        options.warn(
          `Rust mixWav dropped ${res1.droppedCueCount ?? rustMixFailedCues.length} cue(s); retrying once after PCM16 WAV normalization`,
          'rust_mix_drop_retry',
        );
        const spec2 = await buildRustSpec(mixOut2, true);
        throwIfAborted(signal);
        const res2 = await activeRust.mixWav(spec2, { signal });
        throwIfAborted(signal);
        if (!mixHasDroppedCues(res2)) {
          await muxRustMixedWav(mixOut2);
          mixedByRust = true;
        } else {
          rustMixFailedCues = [...(res2.failedCues ?? rustMixFailedCues)];
          throw new Error(
            `Rust mixWav dropped ${res2.droppedCueCount ?? rustMixFailedCues.length} cue(s) after PCM16 retry (failedCues: ${(res2.failedCues ?? rustMixFailedCues).slice(0, 5).join(', ')})`,
          );
        }
      }
      if (mixedByRust) audioMixerEngine = 'rust';
    } catch (error) {
      throwIfAborted(signal);
      mixedByRust = false;
      audioMixerEngine = 'ffmpeg';
      rustMixFallbackReason = error instanceof Error ? error.message : String(error);
      options.warn(`Rust mixWav fallback to FFmpeg: ${rustMixFallbackReason}`, 'rust_mix_fallback');
    }
  }

  if (!mixedByRust && mixLabels.length > 0) {
    filterParts.push(...buildFallbackAudioFilterParts({ bgmLabels, seLabels, voiceLabels }));
    const muxArgs = [
      '-y',
      ...ffInputs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '0:v',
      '-map',
      '[aout]',
      '-c:v',
      'copy',
      '-bsf:v',
      vuiBsfForCodec(options.codec),
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '160k',
      '-t',
      options.totalSec.toFixed(3),
      '-movflags',
      '+faststart',
      options.tempMuxPath,
    ];
    await runFfmpeg(muxArgs, signal);
    throwIfAborted(signal);
    await moveFile(options.tempMuxPath, options.finalMp4Path);
  } else if (!mixedByRust) {
    throwIfAborted(signal);
    await moveFile(options.tempVideoPath, options.finalMp4Path);
  }

  return {
    mixedByRust,
    audioMixerEngine: mixedByRust ? 'rust' : audioMixerEngine,
    rustMixFallbackReason,
    rustMixFailedCues,
    rustMixRetried,
    bgmSpans,
    bgmTracks,
    seTracks,
    voiceTracks,
    transcodeStats: normalizer.stats,
  };
}
