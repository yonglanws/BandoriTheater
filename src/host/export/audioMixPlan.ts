/**
 * Pure audio-mix planning helpers for export fallback and Rust `mix-wav` bridge.
 *
 * Contains BGM continuous-span aggregation (no per-scene BGM restart / fade
 * stacking), fallback ffmpeg ducking filtergraph assembly, and a request-scoped
 * Promise-deduplicating + FIFO-concurrency-limited WAV normalizer.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

/** ffmpeg peak limiter tail aligned to -1 dBFS with auto-level disabled. */
export const ALIMITER_SUFFIX = 'alimiter=limit=0.891251:level=false';

/** Default sidechain compressor string (CRI-like voice-ducking on BGM). */
export const SIDECOMPRESSOR_FILTER =
  'sidechaincompress=threshold=0.03:ratio=4:attack=20:release=500:makeup=1';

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

// ---------------------------------------------------------------------------
// BGM continuous track spans
// ---------------------------------------------------------------------------

export interface BgmEventInput {
  readonly ms: number;
  readonly id: string | null;
  readonly volume: number;
}

export interface BgmTrackSpan {
  readonly path: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly startSec: number;
  readonly durationSec: number;
  readonly volume: number;
  readonly fadeInSec: number;
  readonly fadeOutSec: number;
  readonly loop: boolean;
}

export interface BgmSpanBuildOptions {
  readonly totalMs: number;
  readonly resolvePath: (bgmId: string) => string | undefined;
  readonly crossfadeSec?: number;
  readonly fadeInSec?: number;
  readonly fadeOutSec?: number;
  readonly isSilence?: (bgmId: string) => boolean;
}

interface OpenBgmSpan {
  path: string;
  startMs: number;
  volume: number;
}

/**
 * Aggregate BGM events into continuous per-track spans:
 * - Consecutive events resolving to the same file extend one span (no restart,
 *   no repeated fade-in/out at scene boundaries; first segment volume kept).
 * - Silence (`bgm: null` / `00_Muon` sentinel) stops the span immediately.
 * - Track A -> B switch closes A with an optional short crossfade overlap
 *   (bounded by span length and `totalMs`) and opens B at the switch point; each
 *   span carries exactly one fade-in and one fade-out.
 */
export function buildBgmTrackSpans(
  events: readonly BgmEventInput[],
  opts: BgmSpanBuildOptions,
): BgmTrackSpan[] {
  const totalMs = Math.max(0, opts.totalMs);
  const crossfadeSec = Math.max(0, opts.crossfadeSec ?? 1.2);
  const defaultFadeIn = Math.max(0, opts.fadeInSec ?? 1.2);
  const defaultFadeOut = Math.max(0, opts.fadeOutSec ?? 1.4);
  const ordered = [...events].sort((a, b) => a.ms - b.ms);
  const spans: BgmTrackSpan[] = [];

  const emitClosed = (
    open: OpenBgmSpan,
    closeMs: number,
    fadeOutSec: number,
    fadeInSec = defaultFadeIn,
  ): void => {
    const startMs = Math.max(0, open.startMs);
    const endMs = Math.min(totalMs, closeMs);
    if (endMs - startMs < 50) return; // ignore degenerate zero-length spans
    const durationSec = (endMs - startMs) / 1000;
    spans.push({
      path: open.path,
      startMs,
      endMs,
      startSec: startMs / 1000,
      durationSec,
      volume: open.volume,
      fadeInSec: Math.min(fadeInSec, durationSec),
      fadeOutSec: Math.min(fadeOutSec, durationSec),
      loop: true,
    });
  };

  let open: OpenBgmSpan | null = null;
  for (const ev of ordered) {
    const ms = Math.max(0, ev.ms);
    if (ms >= totalMs) {
      if (open !== null) emitClosed(open, totalMs, defaultFadeOut);
      open = null;
      break;
    }
    const silence =
      ev.id === null || (opts.isSilence !== undefined ? opts.isSilence(ev.id) : ev.id === '');
    if (silence) {
      if (open !== null) emitClosed(open, ms, defaultFadeOut);
      open = null;
      continue;
    }
    const bgmId = ev.id as string;
    const fp = opts.resolvePath(bgmId);
    if (fp === undefined) {
      if (open !== null) emitClosed(open, ms, defaultFadeOut);
      open = null;
      continue;
    }
    if (open === null) {
      open = { path: fp, startMs: ms, volume: ev.volume };
      continue;
    }
    if (open.path === fp) {
      continue; // same track continues uninterrupted
    }
    // Track switch A -> B at `ms`.
    const prevSpanDurSec = (ms - open.startMs) / 1000;
    const overlapSec = Math.max(0, Math.min(crossfadeSec, prevSpanDurSec * 0.5));
    emitClosed(
      open,
      ms + overlapSec * 1000,
      overlapSec > 0.001 ? overlapSec : defaultFadeOut,
      defaultFadeIn,
    );
    open = { path: fp, startMs: ms, volume: ev.volume };
  }
  if (open !== null) emitClosed(open, totalMs, defaultFadeOut);
  return spans;
}

// ---------------------------------------------------------------------------
// Fallback ffmpeg filtergraph with BGM sidechain ducking
// ---------------------------------------------------------------------------

export interface FallbackAudioGraphLabels {
  readonly bgmLabels: readonly string[];
  readonly seLabels: readonly string[];
  readonly voiceLabels: readonly string[];
}

function collapseBus(
  labels: readonly string[],
  busName: string,
): { parts: string[]; tag: string | null } {
  if (labels.length === 0) return { parts: [], tag: null };
  const tags = labels.map(bracketLabel);
  if (tags.length === 1) return { parts: [], tag: tags[0] as string };
  return {
    parts: [
      `${tags.join('')}amix=inputs=${tags.length}:duration=longest:dropout_transition=0:normalize=0[${busName}]`,
    ],
    tag: `[${busName}]`,
  };
}

/**
 * Build fallback filter parts producing `[aout]`:
 * - Voice + BGM: voice bus is `asplit=2` into `[voice_mix]` (goes to mix) and
 *   `[voice_sc]` (sidechain key after `apad`), BGM is ducked by
 *   `[bgm][voice_sc]sidechaincompress=...` into `[bgm_ducked]`, then mixed with
 *   `[voice_mix]` and SE labels. `apad` is required on the sidechain key because
 *   `sidechaincompress` propagates sidechain EOF to its output: without it, BGM
 *   is cut off as soon as the last voice cue ends. With silence-padded key, the
 *   ducking gain recovers to unity and `[bgm_ducked]` lasts as long as `[bgm]`.
 * - Only existing buses are referenced (BGM-only and voice-only graphs contain
 *   neither `asplit` nor `sidechaincompress`/`apad` and never reference missing labels).
 * - Tail always applies `amix=...:normalize=0` (when >1 input) and `alimiter=...level=false`.
 */
export function buildFallbackAudioFilterParts(labels: FallbackAudioGraphLabels): string[] {
  const parts: string[] = [];
  const bgm = collapseBus(labels.bgmLabels, 'bgm_bus');
  const voice = collapseBus(labels.voiceLabels, 'voice_bus');
  parts.push(...bgm.parts, ...voice.parts);

  const finalTags: string[] = [];
  if (bgm.tag !== null && voice.tag !== null) {
    parts.push(`${voice.tag}asplit=2[voice_mix][voice_sc_raw]`);
    parts.push('[voice_sc_raw]apad[voice_sc]');
    parts.push(`${bgm.tag}[voice_sc]${SIDECOMPRESSOR_FILTER}[bgm_ducked]`);
    finalTags.push('[voice_mix]', '[bgm_ducked]');
  } else {
    if (voice.tag !== null) finalTags.push(voice.tag);
    if (bgm.tag !== null) finalTags.push(bgm.tag);
  }
  for (const se of labels.seLabels) finalTags.push(bracketLabel(se));

  if (finalTags.length === 0) return parts;
  parts.push(buildFallbackAmixFilterPart(finalTags));
  return parts;
}

// ---------------------------------------------------------------------------
// Request-scoped WAV normalizer (Promise dedup + FIFO concurrency semaphore)
// ---------------------------------------------------------------------------

export interface PcmWavNormalizeOptions {
  readonly ambient?: boolean;
  readonly startSec?: number;
  readonly durationSec?: number;
  /** Bypass cache and run a fresh transcode (used on failed-cue retry). */
  readonly forceFresh?: boolean;
}

export interface EnsurePcmWavOptions {
  readonly tempDir: string;
  readonly signal?: AbortSignal;
  readonly maxConcurrency?: number;
  readonly runTranscode: (args: readonly string[], signal?: AbortSignal) => Promise<void>;
  readonly ambientFilter?: string;
}

export interface WavNormalizerStats {
  transcodeCalls: number;
  cacheHits: number;
  activeTranscodes: number;
  peakConcurrentTranscodes: number;
}

export interface WavNormalizer {
  normalize(srcPath: string, options?: PcmWavNormalizeOptions): Promise<string>;
  readonly stats: WavNormalizerStats;
  clear(): void;
}

function throwIfSignalAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Export cancelled');
  }
}

/**
 * Create a WAV normalizer that:
 * - Shares one `Promise<string>` per `(srcPath, ambient, offsets, 48k/2ch/pcm16)` key
 *   across concurrent and sequential calls (failed promises are evicted so retries work).
 * - Limits simultaneous `runTranscode` invocations with a FIFO semaphore
 *   (`maxConcurrency` default `4`, released in `finally`).
 * - Writes canonical 48 kHz / stereo / `pcm_s16le` WAVs into `tempDir`.
 */
export function createEnsurePcmWav(opts: EnsurePcmWavOptions): WavNormalizer {
  const limit = Math.max(1, Math.floor(opts.maxConcurrency ?? 4));
  const ambientFilter = opts.ambientFilter ?? 'lowpass=f=3200,afade=t=in:st=0:d=1.5';
  const cache = new Map<string, Promise<string>>();
  const queue: Array<() => void> = [];
  let active = 0;

  const stats: WavNormalizerStats = {
    transcodeCalls: 0,
    cacheHits: 0,
    activeTranscodes: 0,
    peakConcurrentTranscodes: 0,
  };

  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(resolve);
    });
  };

  const release = (): void => {
    const next = queue.shift();
    if (next !== undefined) {
      next(); // hand the slot directly to the next FIFO waiter
    } else {
      active -= 1;
    }
  };

  const normalize = (srcPath: string, options: PcmWavNormalizeOptions = {}): Promise<string> => {
    throwIfSignalAborted(opts.signal);
    const ambient = options.ambient === true;
    const key = [
      srcPath,
      `ambient=${ambient ? 1 : 0}`,
      `ss=${options.startSec ?? ''}`,
      `dur=${options.durationSec ?? ''}`,
      'sr=48000,ch=2,fmt=pcm_s16le',
    ].join('|');

    if (!options.forceFresh) {
      const existing = cache.get(key);
      if (existing !== undefined) {
        stats.cacheHits += 1;
        return existing;
      }
    }

    const hash = createHash('sha256')
      .update(`${key}|fresh=${options.forceFresh ? Date.now() + Math.random() : ''}`)
      .digest('hex')
      .slice(0, 16);
    const outPath = path.join(opts.tempDir, `pcm-${hash}.wav`);

    const task: Promise<string> = (async () => {
      await acquire();
      stats.transcodeCalls += 1;
      stats.activeTranscodes += 1;
      if (stats.activeTranscodes > stats.peakConcurrentTranscodes) {
        stats.peakConcurrentTranscodes = stats.activeTranscodes;
      }
      try {
        throwIfSignalAborted(opts.signal);
        const args: string[] = ['-y'];
        if (options.startSec !== undefined && options.startSec > 0) {
          args.push('-ss', String(options.startSec));
        }
        args.push('-i', srcPath);
        if (options.durationSec !== undefined && options.durationSec > 0) {
          args.push('-t', String(options.durationSec));
        }
        if (ambient) args.push('-af', ambientFilter);
        args.push('-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', outPath);
        await opts.runTranscode(args, opts.signal);
        return outPath;
      } finally {
        stats.activeTranscodes -= 1;
        release();
      }
    })();

    if (!options.forceFresh) {
      cache.set(key, task);
      void task.catch(() => {
        if (cache.get(key) === task) cache.delete(key);
      });
    }
    return task;
  };

  return {
    normalize,
    stats,
    clear: () => cache.clear(),
  };
}
