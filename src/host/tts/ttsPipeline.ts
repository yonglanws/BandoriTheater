/**
 * Concurrent lookahead TTS pipeline.
 *
 * The timeline walks beats in order; the pipeline synthesizes up to `lookahead`
 * lines ahead of the playback cursor with at most `concurrency` requests in
 * flight. `waitFor(beatId)` blocks only until that line's audio is ready.
 *
 * Bypasses (never hit the TTS server):
 *   - `lipSyncMode === 0` — unvoiced / narration (mouth closed)
 *   - `lipSyncMode === 2` — internal monologue: voice plays in-game but the
 *     export pipeline **skips synthesis entirely** (mouth stays closed)
 *   - non-verbal text (punctuation / whitespace only) — `non_verbal_skip`
 *
 * Every line carries `emotion` / `caption` / `ref_wav` telemetry.
 */
import { DEFAULT_CONFIG, type TtsConfig, type TtsProvider } from '../../common/configSchema.js';
import type { LipSyncMode } from '../../common/storySchema.js';
import {
  isNonVerbalText,
  type TtsAudioResult,
  type TtsSynthesisRequest,
  type TtsVoiceProfile,
} from './ttsClient.js';

export const TTS_PIPELINE_DEFAULTS = {
  lookahead: DEFAULT_CONFIG.tts.lookahead,
  maxConcurrency: 4,
} as const;

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

/** Structural subset of `TtsClient` the pipeline needs (fakeable in tests). */
export interface TtsSynthesisClient {
  readonly effectiveConcurrency: number;
  readonly config?: TtsConfig;
  synthesize(request: TtsSynthesisRequest): Promise<TtsAudioResult>;
  voiceFor(characterId: number, explicit?: TtsVoiceProfile): TtsVoiceProfile | undefined;
}

export interface TtsPipelineBeat {
  readonly id: string;
  readonly text: string;
  readonly speakerId: number;
  readonly lipSyncMode?: LipSyncMode;
  /** Character id used for voice lookup; defaults to `speakerId`. */
  readonly characterId?: number;
  readonly voice?: TtsVoiceProfile;
  readonly emotion?: string;
  readonly caption?: string;
  readonly speed?: number;
  readonly specialScene?: boolean;
  readonly signal?: AbortSignal;
}

export type TtsPipelineStatus = 'pending' | 'synthesizing' | 'ready' | 'skipped' | 'cancelled';

export interface TtsPipelineEntry {
  readonly beatId: string;
  readonly index: number;
  readonly status: TtsPipelineStatus;
  readonly lipSyncMode: LipSyncMode;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly result: TtsAudioResult | null;
  readonly error: string | null;
  readonly chars: number;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
}

export interface TtsPipelineOptions {
  readonly client: TtsSynthesisClient;
  /** Lines ahead of the playback cursor that may be synthesized. */
  readonly lookahead?: number;
  /** Max concurrent syntheses (default `client.effectiveConcurrency`). */
  readonly concurrency?: number;
  readonly now?: () => number;
  readonly onEntry?: (entry: TtsPipelineEntry) => void;
}

export interface TtsTelemetryLine {
  readonly beatId: string;
  readonly status: TtsPipelineStatus;
  readonly provider: TtsProvider;
  readonly characterId: number;
  readonly emotion: string;
  readonly caption: string;
  readonly refWav: string;
  readonly unit: string;
  readonly pack: string;
  readonly silent: boolean;
  readonly cached: boolean;
  readonly durationSec: number;
  readonly chars: number;
  readonly waitedMs: number;
  readonly skipReason: string | null;
}

export interface TtsTelemetrySummary {
  readonly total: number;
  readonly ready: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly silentFallbacks: number;
  readonly cacheHits: number;
  readonly lines: readonly TtsTelemetryLine[];
}

export interface TtsPipelineResult {
  readonly entries: readonly TtsPipelineEntry[];
  readonly telemetry: TtsTelemetrySummary;
}

interface MutableEntry {
  beatId: string;
  index: number;
  status: TtsPipelineStatus;
  lipSyncMode: LipSyncMode;
  skipped: boolean;
  skipReason: string | null;
  result: TtsAudioResult | null;
  error: string | null;
  chars: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
}

// ---------------------------------------------------------------------------
// Skip rules
// ---------------------------------------------------------------------------

/** Returns the skip reason for a beat, or `null` when it needs synthesis. */
export function ttsSkipReason(beat: Pick<TtsPipelineBeat, 'text' | 'lipSyncMode'>): string | null {
  const lipSyncMode = beat.lipSyncMode ?? 1;
  if (lipSyncMode === 2) return 'lip_sync_mode_2_bypass';
  if (lipSyncMode === 0) return 'lip_sync_mode_0';
  if (beat.text.trim().length === 0) return 'empty_text';
  if (isNonVerbalText(beat.text)) return 'non_verbal_skip';
  return null;
}

function isTerminal(status: TtsPipelineStatus): boolean {
  return status === 'ready' || status === 'skipped' || status === 'cancelled';
}

function anySignal(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const list = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  const controller = new AbortController();
  if (list.length === 0) return controller.signal;
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

export class TtsPipeline {
  private readonly beats: readonly TtsPipelineBeat[];
  private readonly entries: MutableEntry[] = [];
  private readonly indexById = new Map<string, number>();
  private readonly waiters = new Map<number, Array<() => void>>();
  private readonly client: TtsSynthesisClient;
  private readonly now: () => number;
  private readonly onEntry: ((entry: TtsPipelineEntry) => void) | undefined;
  private readonly lookaheadLines: number;
  private readonly maxConcurrency: number;
  private readonly cancelController = new AbortController();

  private playbackIndex = 0;
  private nextStartIndex = 0;
  private running = 0;
  private started = false;
  private cancelled = false;
  private cancelReason: string | null = null;

  constructor(beats: readonly TtsPipelineBeat[], options: TtsPipelineOptions) {
    this.beats = beats;
    this.client = options.client;
    this.now = options.now ?? (() => Date.now());
    this.onEntry = options.onEntry;
    this.lookaheadLines = Math.max(
      1,
      options.lookahead ?? options.client.config?.lookahead ?? TTS_PIPELINE_DEFAULTS.lookahead,
    );
    this.maxConcurrency = Math.max(
      1,
      options.concurrency ??
        Math.min(options.client.effectiveConcurrency, TTS_PIPELINE_DEFAULTS.maxConcurrency),
    );

    beats.forEach((beat, index) => {
      this.indexById.set(beat.id, index);
      this.entries.push({
        beatId: beat.id,
        index,
        status: 'pending',
        lipSyncMode: beat.lipSyncMode ?? 1,
        skipped: false,
        skipReason: null,
        result: null,
        error: null,
        chars: beat.text.length,
        startedAtMs: null,
        finishedAtMs: null,
      });
    });
  }

  get lookahead(): number {
    return this.lookaheadLines;
  }

  get concurrency(): number {
    return this.maxConcurrency;
  }

  get inFlight(): number {
    return this.running;
  }

  /** Reason passed to `cancel()`, or `null` while the pipeline is still running. */
  get cancellationReason(): string | null {
    return this.cancelReason;
  }

  /** Begin synthesizing the first lookahead window. */
  start(): void {
    if (this.started || this.cancelled) return;
    this.started = true;
    this.pump();
  }

  /**
   * Await the entry for `beatId`. Advances the playback cursor and slides the
   * lookahead window forward.
   */
  async waitFor(beatId: string): Promise<TtsPipelineEntry> {
    const index = this.indexById.get(beatId);
    if (index === undefined) throw new Error(`Unknown TTS beat: ${beatId}`);
    const entry = this.entries[index];
    if (entry === undefined) throw new Error(`Missing TTS entry for beat: ${beatId}`);

    if (!this.started && !this.cancelled) this.started = true;
    if (index > this.playbackIndex) this.playbackIndex = index;
    this.pump();

    if (isTerminal(entry.status)) return entry;

    await new Promise<void>((resolve) => {
      const list = this.waiters.get(index) ?? [];
      list.push(resolve);
      this.waiters.set(index, list);
    });
    return entry;
  }

  getEntry(beatId: string): TtsPipelineEntry | undefined {
    const index = this.indexById.get(beatId);
    return index === undefined ? undefined : this.entries[index];
  }

  /** Snapshot of every entry in script order. */
  snapshot(): TtsPipelineEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** Cancel everything in flight; pending entries become `cancelled`. */
  cancel(reason = 'cancelled'): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.cancelReason = reason;
    this.cancelController.abort(new Error(`TTS pipeline cancelled: ${reason}`));

    for (const entry of this.entries) {
      if (isTerminal(entry.status)) continue;
      entry.status = 'cancelled';
      entry.skipReason = reason;
      entry.finishedAtMs = this.now();
      this.notify(entry);
    }
  }

  /** Run the whole script in order and return the final result. */
  async runAll(): Promise<TtsPipelineResult> {
    this.start();
    for (const beat of this.beats) {
      await this.waitFor(beat.id);
    }
    return { entries: this.snapshot(), telemetry: this.telemetry() };
  }

  /** Wire-level telemetry summary (`emo=`, `caption=`, `ref_wav=`, …). */
  telemetry(): TtsTelemetrySummary {
    const lines: TtsTelemetryLine[] = this.entries.map((entry) => {
      const beat = this.beats[entry.index];
      const result = entry.result;
      return {
        beatId: entry.beatId,
        status: entry.status,
        provider: result?.provider ?? this.client.config?.provider ?? 'none',
        characterId: result?.characterId ?? beat?.characterId ?? beat?.speakerId ?? 0,
        emotion: result?.emotion ?? beat?.emotion ?? '',
        caption: result?.caption ?? beat?.caption ?? '',
        refWav: result?.refWav ?? beat?.voice?.refWav ?? '',
        unit: result?.unit ?? '',
        pack: result?.pack ?? '',
        silent: result?.silent ?? false,
        cached: result?.cached ?? false,
        durationSec: result?.durationSec ?? 0,
        chars: entry.chars,
        waitedMs:
          entry.startedAtMs !== null && entry.finishedAtMs !== null
            ? Math.max(0, entry.finishedAtMs - entry.startedAtMs)
            : 0,
        skipReason: entry.skipReason,
      };
    });

    return {
      total: lines.length,
      ready: lines.filter((line) => line.status === 'ready').length,
      skipped: lines.filter((line) => line.status === 'skipped').length,
      cancelled: lines.filter((line) => line.status === 'cancelled').length,
      silentFallbacks: lines.filter((line) => line.silent).length,
      cacheHits: lines.filter((line) => line.cached).length,
      lines,
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private pump(): void {
    if (this.cancelled) return;
    const windowEnd = Math.min(this.beats.length, this.playbackIndex + this.lookaheadLines);

    while (this.running < this.maxConcurrency && this.nextStartIndex < windowEnd) {
      const index = this.nextStartIndex;
      this.nextStartIndex += 1;

      const beat = this.beats[index];
      const entry = this.entries[index];
      if (beat === undefined || entry === undefined) break;
      if (entry.status !== 'pending') continue;

      const skipReason = ttsSkipReason(beat);
      if (skipReason !== null) {
        entry.status = 'skipped';
        entry.skipped = true;
        entry.skipReason = skipReason;
        entry.finishedAtMs = this.now();
        this.notify(entry);
        continue;
      }

      this.launch(entry, beat);
    }
  }

  private launch(entry: MutableEntry, beat: TtsPipelineBeat): void {
    this.running += 1;
    entry.status = 'synthesizing';
    entry.startedAtMs = this.now();

    const characterId = beat.characterId ?? beat.speakerId;
    const request: TtsSynthesisRequest = {
      text: beat.text,
      lineId: beat.id,
      characterId,
      voice: this.client.voiceFor(characterId, beat.voice),
      emotion: beat.emotion,
      caption: beat.caption,
      speed: beat.speed,
      specialScene: beat.specialScene,
      lipSyncMode: entry.lipSyncMode,
      signal: anySignal([beat.signal, this.cancelController.signal]),
    };

    void this.client.synthesize(request).then(
      (result) => {
        this.running -= 1;
        if (entry.status !== 'cancelled') {
          entry.result = result;
          entry.status = 'ready';
          entry.finishedAtMs = this.now();
          this.notify(entry);
        }
        this.pump();
      },
      (error: unknown) => {
        this.running -= 1;
        if (entry.status !== 'cancelled') {
          entry.status = 'ready';
          entry.error = error instanceof Error ? error.message : String(error);
          entry.finishedAtMs = this.now();
          this.notify(entry);
        }
        this.pump();
      },
    );
  }

  private notify(entry: MutableEntry): void {
    const list = this.waiters.get(entry.index);
    if (list === undefined) return;
    this.waiters.delete(entry.index);
    for (const resolve of list) resolve();
    this.onEntry?.({ ...entry });
  }
}

/** Convenience: run a script through a `TtsClient` with lookahead. */
export function runTtsPipeline(
  beats: readonly TtsPipelineBeat[],
  options: TtsPipelineOptions,
): Promise<TtsPipelineResult> {
  return new TtsPipeline(beats, options).runAll();
}

/** One-line wire log: `emo=`, `caption=`, `ref_wav=`, `unit=`, `pack=`. */
export function formatTtsTelemetryLine(line: TtsTelemetryLine): string {
  return [
    `tts beat=${line.beatId}`,
    `status=${line.status}`,
    `provider=${line.provider}`,
    `emo=${JSON.stringify(line.emotion)}`,
    `caption=${JSON.stringify(line.caption)}`,
    `ref_wav=${JSON.stringify(line.refWav)}`,
    `unit=${line.unit}`,
    `pack=${line.pack}`,
    `silent=${line.silent}`,
    `cached=${line.cached}`,
    `chars=${line.chars}`,
    `waitedMs=${line.waitedMs}`,
  ].join(' ');
}
