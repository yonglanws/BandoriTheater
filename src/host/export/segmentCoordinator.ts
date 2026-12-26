/**
 * `src/host/export/segmentCoordinator.ts` — 3-phase parallel segment export.
 *
 * Phase 1 (single-pass prepare): ONE worker runs TTS once, bakes the timeline
 *   and mixes the single WAV into a per-job temp dir.
 * Phase 2 (plan + render): `bandori-export-rs plan-segments` splits
 *   `[0, totalFrames)` into GOP-aligned slices; every slice is rendered in
 *   parallel through the render pool with one retry per failed segment.
 * Phase 3 (concat-mix): `bandori-export-rs concat-mix` joins the segment MP4s
 *   losslessly (`-c:v copy`), injects the BT.709 VUI BSF and muxes the WAV.
 *
 * Activation (`shouldUseParallelSegments`): `exportJobs > 1`, Rust exporter
 * enabled, memory guardrail OK, `>= 2` idle workers,
 * `floor(idle / (1 + queuedPeers)) >= 2` (prioritises whole-job parallelism
 * under multi-user load), `>= 4` snippets and `>= 1800` frames
 * (`MIN_PARALLEL_SEGMENT_FRAMES * 2`).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SegmentPlan, SegmentRange, VideoCodec } from '../../common/rustTypes.js';

import type { ConcatMixSpec, RustConcatMixReport } from './rustExporter.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Frames-per-segment floor used to derive the parallel activation threshold. */
export const MIN_PARALLEL_SEGMENT_FRAMES = 900;

/** `MIN_PARALLEL_SEGMENT_FRAMES * 2` = `1800` — parallel needs at least this many frames. */
export const PARALLEL_SEGMENT_MIN_FRAMES = MIN_PARALLEL_SEGMENT_FRAMES * 2;

/** Parallel segments need at least this many story snippets. */
export const MIN_PARALLEL_SNIPPETS = 4;

/** One retry per failed segment. */
export const MAX_SEGMENT_RETRIES = 1;

/** Prefix of the per-job temp dir (`mkdtemp(tmpdir()/bandori-segs-*)`). */
export const SEGMENT_TEMP_DIR_PREFIX = 'bandori-segs-';

// ---------------------------------------------------------------------------
// Pool / exporter structural contracts (satisfied by `RenderPool` / `RustExporter`)
// ---------------------------------------------------------------------------

export interface SegmentPoolJobContext {
  readonly jobId: string;
  readonly workerId: string;
  readonly signal: AbortSignal;
}

export interface SegmentPoolJob<T> {
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly execute: (context: SegmentPoolJobContext) => Promise<T>;
}

export interface SegmentPoolLike {
  readonly idleWorkerCount?: number;
  readonly queuedJobCount?: number;
  readonly stats?: {
    readonly idleWorkerCount: number;
    readonly queuedJobs?: number;
  };
  submit<T>(job: SegmentPoolJob<T>): Promise<T>;
}

/** Idle workers that can accept a job immediately (`RenderPool.idleWorkerCount`). */
export function readIdleWorkerCount(pool: SegmentPoolLike): number {
  const direct = pool.idleWorkerCount;
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return Math.max(0, Math.floor(direct));
  }
  const fromStats = pool.stats?.idleWorkerCount;
  if (typeof fromStats === 'number' && Number.isFinite(fromStats)) {
    return Math.max(0, Math.floor(fromStats));
  }
  return 0;
}

/** Jobs already queued ahead of this one (other users' work). */
export function readQueuedPeerCount(pool: SegmentPoolLike): number {
  const direct = pool.queuedJobCount;
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return Math.max(0, Math.floor(direct));
  }
  const fromStats = pool.stats?.queuedJobs;
  if (typeof fromStats === 'number' && Number.isFinite(fromStats)) {
    return Math.max(0, Math.floor(fromStats));
  }
  return 0;
}

export interface SegmentExporterLike {
  planSegments(
    range: SegmentRange,
    jobs: number,
    options?: { signal?: AbortSignal },
  ): Promise<SegmentPlan>;
  concatMix(
    spec: ConcatMixSpec,
    options?: { ffmpegPath?: string; signal?: AbortSignal },
  ): Promise<RustConcatMixReport>;
}

export type PlannedSegment = SegmentPlan['segments'][number];

// ---------------------------------------------------------------------------
// Activation decision
// ---------------------------------------------------------------------------

export interface ParallelSegmentDecision {
  readonly totalFrames: number;
  /** `export.exportJobs` — must be `> 1`. */
  readonly exportJobs: number;
  /** `export.useRustExporter` — `false` disables parallel segments. */
  readonly useRustExporter?: boolean;
  /** Memory guardrail satisfied (`renderPool.isMemoryGuardrailSatisfied()`). */
  readonly memoryGuardrailOk?: boolean;
  /** Idle render workers right now. */
  readonly idleWorkers: number;
  /** Jobs already queued ahead of this one. */
  readonly queuedPeers?: number;
  /** Number of story snippets (parallel needs `>= 4`). */
  readonly snippetCount?: number;
}

/**
 * Pure activation predicate. Every gate must pass:
 * `exportJobs > 1`, Rust exporter enabled, memory guardrail OK, `>= 2` idle
 * workers, `floor(idle / (1 + queuedPeers)) >= 2`, `>= 4` snippets and
 * `>= 1800` frames.
 */
export function shouldUseParallelSegments(decision: ParallelSegmentDecision): boolean {
  if (
    !Number.isFinite(decision.totalFrames) ||
    decision.totalFrames < PARALLEL_SEGMENT_MIN_FRAMES
  ) {
    return false;
  }
  if (!Number.isFinite(decision.exportJobs) || decision.exportJobs <= 1) return false;
  if (decision.useRustExporter === false) return false;
  if (decision.memoryGuardrailOk === false) return false;
  if (!Number.isFinite(decision.idleWorkers) || decision.idleWorkers < 2) return false;
  const queuedPeers = Math.max(0, Math.floor(decision.queuedPeers ?? 0));
  if (Math.floor(decision.idleWorkers / (1 + queuedPeers)) < 2) return false;
  if (decision.snippetCount !== undefined && decision.snippetCount < MIN_PARALLEL_SNIPPETS) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Coordinator request / result types
// ---------------------------------------------------------------------------

export interface SegmentRunRequest {
  readonly jobId: string;
  readonly totalFrames: number;
  readonly fps: number;
  /** Final output MP4 path. */
  readonly outPath: string;
  /** Optional segment-count override (defaults to `exportJobs`). */
  readonly jobs?: number;
  /** Number of story snippets (gates parallel activation). */
  readonly snippetCount?: number;
  readonly codec?: VideoCodec;
  /** Abort signal for the whole job. */
  readonly signal?: AbortSignal;
}

export interface SegmentPrepareRequest {
  readonly jobId: string;
  readonly totalFrames: number;
  readonly fps: number;
  readonly outPath: string;
  readonly signal: AbortSignal;
}

export interface SegmentPrepareResult {
  /** Planned total frames (defaults to the request value). */
  readonly totalFrames?: number;
  /** Planned fps (defaults to the request value). */
  readonly fps?: number;
  /** Mixed WAV path muxed by `concat-mix`. */
  readonly audioPath?: string;
}

export type SegmentPrepare = (request: SegmentPrepareRequest) => Promise<SegmentPrepareResult>;

export interface SegmentRenderRequest {
  readonly jobId: string;
  readonly index: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly totalFrames: number;
  /** Segment MP4 path to write. */
  readonly outPath: string;
  readonly audioPath?: string;
  /** `0` for the first attempt, `1` for the retry. */
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export type SegmentRenderer = (request: SegmentRenderRequest) => Promise<void>;

export interface SegmentCoordinatorLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

export interface SegmentCoordinatorOptions {
  readonly pool: SegmentPoolLike;
  readonly exporter: SegmentExporterLike;
  /** Single-pass prepare: TTS once + bake timeline + mix the WAV. */
  readonly prepare: SegmentPrepare;
  readonly renderSegment: SegmentRenderer;
  /** `export.exportJobs` (default `1`). */
  readonly exportJobs?: number;
  /** `export.useRustExporter` (default `true`). */
  readonly useRustExporter?: boolean;
  /** Memory guardrail probe (default `() => true`). */
  readonly memoryGuardrailOk?: () => boolean;
  /** Default snippet count for {@link SegmentCoordinator.shouldUseParallelSegments}. */
  readonly snippetCount?: number;
  /** FFmpeg path forwarded to `concat-mix`. */
  readonly ffmpegPath?: string;
  /** Per-job temp dir (default `mkdtemp(tmpdir()/bandori-segs-*)`). */
  readonly makeTempDir?: (jobId: string) => Promise<string>;
  readonly removeTempDir?: (dir: string) => Promise<void>;
  readonly logger?: SegmentCoordinatorLogger;
  readonly now?: () => number;
}

export interface SegmentRunResult {
  readonly outPath: string;
  readonly totalFrames: number;
  readonly fps: number;
  readonly jobs: number;
  readonly segments: number;
  readonly retries: number;
  readonly audioPath?: string;
  readonly durationMs: number;
  readonly concat: RustConcatMixReport;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(jobId: string, reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(`segment job ${jobId} aborted`);
}

function segmentFileName(index: number): string {
  return `segment-${String(index).padStart(4, '0')}.mp4`;
}

// ---------------------------------------------------------------------------
// SegmentCoordinator
// ---------------------------------------------------------------------------

export class SegmentCoordinator {
  private readonly pool: SegmentPoolLike;
  private readonly exporter: SegmentExporterLike;
  private readonly prepare: SegmentPrepare;
  private readonly renderSegment: SegmentRenderer;
  private readonly exportJobs: number;
  private readonly useRustExporter: boolean;
  private readonly memoryGuardrailOk: () => boolean;
  private readonly defaultSnippetCount: number | undefined;
  private readonly ffmpegPath: string | undefined;
  private readonly makeTempDir: (jobId: string) => Promise<string>;
  private readonly removeTempDir: (dir: string) => Promise<void>;
  private readonly logger: SegmentCoordinatorLogger | undefined;
  private readonly now: () => number;

  /** `jobId` -> in-flight / settled single-pass prepare (never runs twice). */
  private readonly prepareCache = new Map<string, Promise<SegmentPrepareResult>>();

  constructor(options: SegmentCoordinatorOptions) {
    this.pool = options.pool;
    this.exporter = options.exporter;
    this.prepare = options.prepare;
    this.renderSegment = options.renderSegment;
    this.exportJobs = Math.max(1, Math.floor(options.exportJobs ?? 1));
    this.useRustExporter = options.useRustExporter !== false;
    this.memoryGuardrailOk = options.memoryGuardrailOk ?? (() => true);
    this.defaultSnippetCount = options.snippetCount;
    this.ffmpegPath = options.ffmpegPath;
    this.makeTempDir =
      options.makeTempDir ?? (() => mkdtemp(path.join(tmpdir(), SEGMENT_TEMP_DIR_PREFIX)));
    this.removeTempDir =
      options.removeTempDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
  }

  /** Idle workers reported by the render pool. */
  idleWorkerCount(): number {
    return readIdleWorkerCount(this.pool);
  }

  /** Evaluate the parallel-segment activation gates for this job. */
  shouldUseParallelSegments(request: { totalFrames: number; snippetCount?: number }): boolean {
    return shouldUseParallelSegments({
      totalFrames: request.totalFrames,
      exportJobs: this.exportJobs,
      useRustExporter: this.useRustExporter,
      memoryGuardrailOk: this.memoryGuardrailOk(),
      idleWorkers: this.idleWorkerCount(),
      queuedPeers: readQueuedPeerCount(this.pool),
      snippetCount: request.snippetCount ?? this.defaultSnippetCount,
    });
  }

  /**
   * Run the parallel segment pipeline when eligible; returns `null` when the
   * caller should fall back to the regular single-worker export path.
   */
  async run(request: SegmentRunRequest): Promise<SegmentRunResult | null> {
    if (!this.shouldUseParallelSegments(request)) return null;
    return await this.runParallel(request);
  }

  /** Force the 3-phase parallel pipeline (no activation check). */
  async runParallel(request: SegmentRunRequest): Promise<SegmentRunResult> {
    const startedAt = this.now();
    const abort = new AbortController();
    const external = request.signal;
    const onExternalAbort = (): void => {
      abort.abort(abortError(request.jobId, external?.reason));
    };
    if (external !== undefined) {
      if (external.aborted) throw abortError(request.jobId, external.reason);
      external.addEventListener('abort', onExternalAbort, { once: true });
    }

    let tempDir: string | null = null;
    try {
      tempDir = await this.makeTempDir(request.jobId);

      // Phase 1 — single-pass prepare: TTS once, bake timeline, mix the WAV.
      const prepared = await this.prepareOnce(request, abort.signal);
      const totalFrames = prepared.totalFrames ?? request.totalFrames;
      const fps = prepared.fps ?? request.fps;
      if (!Number.isFinite(totalFrames) || totalFrames <= 0) {
        throw new Error(`segment job ${request.jobId}: invalid totalFrames ${totalFrames}`);
      }
      if (!Number.isFinite(fps) || fps <= 0) {
        throw new Error(`segment job ${request.jobId}: invalid fps ${fps}`);
      }

      // Phase 2 — plan-segments, then render every slice in parallel.
      const range = { startFrame: 0, endFrame: totalFrames, fps };
      const jobs = request.jobs ?? this.exportJobs;
      const plan =
        external !== undefined
          ? await this.exporter.planSegments(range, jobs, { signal: abort.signal })
          : await this.exporter.planSegments(range, jobs);
      if (plan.segments.length === 0) {
        throw new Error(`segment job ${request.jobId}: plan-segments returned no segments`);
      }

      let retries = 0;
      const failure: { failed: boolean; error: unknown } = { failed: false, error: undefined };
      const settled = await Promise.allSettled(
        plan.segments.map(async (segment, position) => {
          const segmentPath = path.join(tempDir as string, segmentFileName(segment.index));
          try {
            const segmentRetries = await this.renderSegmentWithRetry(
              request,
              segment,
              segmentPath,
              { totalFrames, fps, audioPath: prepared.audioPath, abort },
            );
            return { position, path: segmentPath, retries: segmentRetries };
          } catch (error) {
            if (!failure.failed) {
              failure.failed = true;
              failure.error = error;
            }
            abort.abort(error);
            throw error;
          }
        }),
      );
      if (failure.failed) throw failure.error;
      if (abort.signal.aborted) {
        throw abortError(request.jobId, external?.reason ?? abort.signal.reason);
      }
      const segmentPaths = new Array<string>(plan.segments.length);
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          retries += outcome.value.retries;
          segmentPaths[outcome.value.position] = outcome.value.path;
        }
      }

      // Phase 3 — concat-mix: lossless `-c:v copy` + BT.709 VUI BSF + AAC mux.
      const concatSpec: ConcatMixSpec = {
        outPath: request.outPath,
        fps,
        segments: plan.segments.map((segment, position) => ({
          path: segmentPaths[position] as string,
          frames: segment.frameCount,
        })),
        audioPath: prepared.audioPath,
        codec: request.codec,
        listPath: path.join(tempDir, 'concat.ffconcat'),
        totalFrames: plan.totalFrames,
      };
      const concatOptions: { ffmpegPath?: string; signal?: AbortSignal } = {
        ...(this.ffmpegPath !== undefined ? { ffmpegPath: this.ffmpegPath } : {}),
        ...(external !== undefined ? { signal: abort.signal } : {}),
      };
      const concat = await this.exporter.concatMix(
        concatSpec,
        Object.keys(concatOptions).length > 0 ? concatOptions : undefined,
      );
      if (abort.signal.aborted) {
        throw abortError(request.jobId, external?.reason ?? abort.signal.reason);
      }

      return {
        outPath: request.outPath,
        totalFrames: plan.totalFrames,
        fps,
        jobs: plan.jobs,
        segments: plan.segments.length,
        retries,
        audioPath: prepared.audioPath,
        durationMs: Math.max(0, this.now() - startedAt),
        concat,
      };
    } finally {
      this.prepareCache.delete(request.jobId);
      external?.removeEventListener('abort', onExternalAbort);
      if (tempDir !== null) {
        try {
          await this.removeTempDir(tempDir);
        } catch {
          // Best-effort cleanup — the OS temp sweeper catches stragglers.
        }
      }
    }
  }

  /** Single-pass prepare: concurrent / repeated calls for a job share one run. */
  private prepareOnce(
    request: SegmentRunRequest,
    signal: AbortSignal,
  ): Promise<SegmentPrepareResult> {
    const cached = this.prepareCache.get(request.jobId);
    if (cached !== undefined) return cached;
    const promise = this.pool
      .submit<SegmentPrepareResult>({
        id: `${request.jobId}:__prep`,
        signal,
        execute: () =>
          this.prepare({
            jobId: request.jobId,
            totalFrames: request.totalFrames,
            fps: request.fps,
            outPath: request.outPath,
            signal,
          }),
      })
      .then((prepared) => prepared ?? {})
      .catch((error: unknown) => {
        this.prepareCache.delete(request.jobId);
        throw error;
      });
    this.prepareCache.set(request.jobId, promise);
    return promise;
  }

  /** Render one segment through the pool, retrying a failed segment once. */
  private async renderSegmentWithRetry(
    request: SegmentRunRequest,
    segment: PlannedSegment,
    segmentPath: string,
    context: {
      readonly totalFrames: number;
      readonly fps: number;
      readonly audioPath?: string;
      readonly abort: AbortController;
    },
  ): Promise<number> {
    let attempt = 0;
    for (;;) {
      try {
        await this.pool.submit<void>({
          id: `${request.jobId}:seg-${segment.index}:${attempt}`,
          signal: context.abort.signal,
          execute: () =>
            this.renderSegment({
              jobId: request.jobId,
              index: segment.index,
              startFrame: segment.startFrame,
              endFrame: segment.endFrame,
              frameCount: segment.frameCount,
              fps: context.fps,
              totalFrames: context.totalFrames,
              outPath: segmentPath,
              audioPath: context.audioPath,
              attempt,
              signal: context.abort.signal,
            }),
        });
        return attempt;
      } catch (error) {
        if (attempt >= MAX_SEGMENT_RETRIES || context.abort.signal.aborted) {
          context.abort.abort(error);
          throw error;
        }
        attempt += 1;
        this.logger?.warn?.(
          `[segments] ${request.jobId}: segment ${segment.index} failed, retrying (attempt ${attempt}): ${describeError(error)}`,
        );
      }
    }
  }
}

/** Convenience factory. */
export function createSegmentCoordinator(options: SegmentCoordinatorOptions): SegmentCoordinator {
  return new SegmentCoordinator(options);
}
