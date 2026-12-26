/**
 * RenderPool — worker pool, memory/cgroup guardrails, graceful WS reconnect
 * window, job cancellation and the parallel-segment gate.
 *
 * The pool owns `render.concurrency` worker slots (default **1**). Each slot is
 * backed by a `RenderWorkerHandle` created by the host (direct Chromium +
 * `/bridge/ws`), and every job executes with an `AbortSignal` so cancellation
 * is cooperative and immediate.
 *
 * Guardrails:
 *   - `render.minFreeMemoryMb` (default `0` = off) gates dispatch and
 *     `canUseParallelSegments()` using the minimum of `/proc/meminfo`
 *     `MemAvailable`, cgroup v2 `memory.max − (current − inactive_file)`,
 *     cgroup v1 `limit − (usage − total_inactive_file)` and `os.freemem()`.
 *   - A dropped worker WebSocket gets a graceful `45 s` reconnect window
 *     before the worker is recycled and its active job fails.
 *   - Workers are recycled after `render.workerRecycleExports` (default 5)
 *     exports; the whole browser is recycled after `browserRecycleExports`
 *     (default 30) once every worker is idle and the queue is empty.
 */
import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';

import { DEFAULT_CONFIG, type RenderConfig } from '../../common/configSchema.js';
import { RUST_EXPORT_DEFAULTS } from '../../common/rustTypes.js';
import { MIB } from './chromiumLauncher.js';

/** `RUST_EXPORT_DEFAULTS.minParallelSegmentFrames` — parallel segments need ≥ 1800 frames. */
export const PARALLEL_SEGMENT_MIN_FRAMES = RUST_EXPORT_DEFAULTS.minParallelSegmentFrames;

export const RENDER_POOL_DEFAULTS = {
  workerReadyTimeoutMs: 60_000,
  relaunchDelayMs: 30_000,
  browserCloseTimeoutMs: 5_000,
  /** Graceful WS reconnect window for a dropped worker bridge. */
  wsReconnectGraceMs: 45_000,
  watchdogIntervalMs: 15_000,
  watchdogGraceMs: 60_000,
  guardrailRetryMs: 1_000,
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A job was cancelled (queued, active, or via an external `AbortSignal`). */
export class RenderJobCancelledError extends Error {
  readonly jobId: string;
  readonly reason: string;

  constructor(jobId: string, reason = 'cancelled') {
    super(`Render job ${jobId} was cancelled: ${reason}`);
    this.name = 'RenderJobCancelledError';
    this.jobId = jobId;
    this.reason = reason;
  }
}

/** The pool was stopped while the job was queued or active. */
export class RenderPoolStoppedError extends Error {
  constructor(message = 'Render pool is stopped') {
    super(message);
    this.name = 'RenderPoolStoppedError';
  }
}

/** A worker bridge did not reconnect within the grace window. */
export class RenderWorkerLostError extends Error {
  readonly workerId: string;

  constructor(workerId: string) {
    super(`Render worker ${workerId} was lost (WS reconnect grace window expired)`);
    this.name = 'RenderWorkerLostError';
    this.workerId = workerId;
  }
}

// ---------------------------------------------------------------------------
// Memory / cgroup guardrail
// ---------------------------------------------------------------------------

export interface MemoryGuardrailSnapshot {
  /** Effective available MiB — the minimum of every source that could be read. */
  readonly availableMb: number;
  readonly meminfoAvailableMb: number | null;
  readonly cgroupAvailableMb: number | null;
  readonly osFreeMb: number;
  readonly source: 'meminfo+cgroup' | 'meminfo' | 'cgroup' | 'os';
}

export interface MemoryGuardrailOptions {
  platform?: NodeJS.Platform;
  /** Injectable text reader; `null` = file missing/unreadable. */
  readText?: (filePath: string) => string | null;
  /** Injectable `os.freemem()` in MiB. */
  freememMb?: number;
  meminfoPath?: string;
  cgroupV2Root?: string;
  cgroupV1Root?: string;
}

function defaultReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** `/proc/meminfo` → `MemAvailable` in MiB. */
export function parseProcMeminfoAvailableMb(text: string): number | null {
  const match = /^MemAvailable:\s*(\d+)\s*kB/m.exec(text);
  const raw = match?.[1];
  if (raw === undefined) return null;
  const kb = Number.parseInt(raw, 10);
  return Number.isFinite(kb) ? kb / 1024 : null;
}

/** cgroup `memory.max` / `memory.limit_in_bytes` → MiB (`null` = unlimited). */
export function parseCgroupLimitMb(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === 'max') return null;
  const bytes = Number(trimmed);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  // cgroup v1 reports a page-aligned ~2^63 sentinel for "unlimited".
  if (bytes >= 2 ** 60) return null;
  return bytes / MIB;
}

/** cgroup `memory.current` / `memory.usage_in_bytes` → MiB. */
export function parseCgroupUsageMb(text: string): number | null {
  const bytes = Number(text.trim());
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return bytes / MIB;
}

/** `memory.stat` key (bytes) → MiB. */
export function parseMemoryStatMb(text: string, key: string): number | null {
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const name = parts[0];
    const raw = parts[1];
    if (name === key && raw !== undefined) {
      const bytes = Number(raw);
      return Number.isFinite(bytes) ? bytes / MIB : null;
    }
  }
  return null;
}

/** `limit − (usage − inactiveFile)`, clamped to `[0, limit]`. */
export function computeCgroupAvailableMb(init: {
  limitMb: number;
  usageMb: number;
  inactiveFileMb: number | null;
}): number {
  const inactive = init.inactiveFileMb ?? 0;
  const used = Math.max(0, init.usageMb - inactive);
  return Math.max(0, init.limitMb - used);
}

/**
 * Read every available memory source and return the most conservative
 * estimate. Non-Linux platforms fall back to `os.freemem()`.
 */
export function evaluateMemoryGuardrail(
  options: MemoryGuardrailOptions = {},
): MemoryGuardrailSnapshot {
  const platform = options.platform ?? process.platform;
  const osFreeMb = options.freememMb ?? freemem() / MIB;

  if (platform !== 'linux') {
    return {
      availableMb: osFreeMb,
      meminfoAvailableMb: null,
      cgroupAvailableMb: null,
      osFreeMb,
      source: 'os',
    };
  }

  const readText = options.readText ?? defaultReadText;
  const meminfoText = readText(options.meminfoPath ?? '/proc/meminfo');
  const meminfoAvailableMb = meminfoText !== null ? parseProcMeminfoAvailableMb(meminfoText) : null;

  let cgroupAvailableMb: number | null = null;

  // cgroup v2
  const v2Root = options.cgroupV2Root ?? '/sys/fs/cgroup';
  const v2MaxText = readText(`${v2Root}/memory.max`);
  if (v2MaxText !== null) {
    const limitMb = parseCgroupLimitMb(v2MaxText);
    const currentText = readText(`${v2Root}/memory.current`);
    const currentMb = currentText !== null ? parseCgroupUsageMb(currentText) : null;
    if (limitMb !== null && currentMb !== null) {
      const statText = readText(`${v2Root}/memory.stat`);
      const inactiveFileMb =
        statText !== null ? parseMemoryStatMb(statText, 'inactive_file') : null;
      cgroupAvailableMb = computeCgroupAvailableMb({
        limitMb,
        usageMb: currentMb,
        inactiveFileMb,
      });
    }
  }

  // cgroup v1 fallback
  if (cgroupAvailableMb === null) {
    const v1Root = options.cgroupV1Root ?? '/sys/fs/cgroup/memory';
    const limitText = readText(`${v1Root}/memory.limit_in_bytes`);
    const usageText = readText(`${v1Root}/memory.usage_in_bytes`);
    const limitMb = limitText !== null ? parseCgroupLimitMb(limitText) : null;
    const usageMb = usageText !== null ? parseCgroupUsageMb(usageText) : null;
    if (limitMb !== null && usageMb !== null) {
      const statText = readText(`${v1Root}/memory.stat`);
      const inactiveFileMb =
        statText !== null ? parseMemoryStatMb(statText, 'total_inactive_file') : null;
      cgroupAvailableMb = computeCgroupAvailableMb({
        limitMb,
        usageMb,
        inactiveFileMb,
      });
    }
  }

  const candidates = [meminfoAvailableMb, cgroupAvailableMb].filter(
    (value): value is number => value !== null,
  );
  const availableMb = candidates.length > 0 ? Math.min(...candidates) : osFreeMb;
  const source: MemoryGuardrailSnapshot['source'] =
    meminfoAvailableMb !== null && cgroupAvailableMb !== null
      ? 'meminfo+cgroup'
      : meminfoAvailableMb !== null
        ? 'meminfo'
        : cgroupAvailableMb !== null
          ? 'cgroup'
          : 'os';

  return { availableMb, meminfoAvailableMb, cgroupAvailableMb, osFreeMb, source };
}

/** `minFreeMemoryMb <= 0` disables the guardrail; otherwise require `>=`. */
export function isMemoryGuardrailSatisfied(
  snapshot: MemoryGuardrailSnapshot,
  minFreeMemoryMb: number,
): boolean {
  if (!Number.isFinite(minFreeMemoryMb) || minFreeMemoryMb <= 0) return true;
  return snapshot.availableMb >= minFreeMemoryMb;
}

// ---------------------------------------------------------------------------
// Worker / job contracts
// ---------------------------------------------------------------------------

export type WorkerState = 'starting' | 'idle' | 'busy' | 'reconnecting' | 'stopped';

export interface RenderWorkerHandle {
  /** Release the worker's browser context / WS bridge. */
  dispose(): Promise<void> | void;
}

export interface RenderWorkerFactoryInit {
  readonly workerId: string;
}

export type RenderWorkerFactory = (
  init: RenderWorkerFactoryInit,
) => Promise<RenderWorkerHandle> | RenderWorkerHandle;

export interface RenderJobContext {
  readonly jobId: string;
  readonly workerId: string;
  /** Aborted on `cancel()`, on worker loss and on pool shutdown. */
  readonly signal: AbortSignal;
}

export interface RenderJob<T = unknown> {
  readonly id: string;
  /** Optional external abort signal (aborts the job when fired). */
  readonly signal?: AbortSignal;
  readonly execute: (context: RenderJobContext) => Promise<T>;
}

export interface RenderPoolStats {
  readonly concurrency: number;
  readonly workerCount: number;
  readonly idleWorkerCount: number;
  readonly queuedJobs: number;
  readonly activeJobs: number;
  readonly reconnectingWorkers: number;
  readonly exportsCompleted: number;
}

export interface RenderPoolOptions {
  /** `render` config section (defaults to `DEFAULT_CONFIG.render`). */
  readonly render?: RenderConfig;
  /** `export.exportJobs` — `> 1` allows parallel segments (default 1). */
  readonly exportJobs?: number;
  /** Worker runtime factory (host wires direct Chromium + `/bridge/ws`). */
  readonly createWorker?: RenderWorkerFactory;
  /** Injectable clock in ms. */
  readonly now?: () => number;
  /** Injectable memory probe (defaults to `evaluateMemoryGuardrail()`). */
  readonly memoryProbe?: () => MemoryGuardrailSnapshot;
  readonly wsReconnectGraceMs?: number;
  readonly workerReadyTimeoutMs?: number;
  /** Busy job timeout scanned by `sweep` (default 30 min; `<= 0` disables). */
  readonly jobTimeoutMs?: number;
}

interface WorkerSlot {
  readonly id: string;
  state: WorkerState;
  handle: RenderWorkerHandle | null;
  exportsCompleted: number;
  currentJobId: string | null;
  currentAbort: AbortController | null;
  reconnectDeadlineAt: number | null;
  stateBeforeDisconnect: WorkerState | null;
  startingSinceMs: number | null;
}

interface QueuedJob {
  readonly job: RenderJob<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  cancelled: boolean;
  cancelReason: string | null;
}

interface ActiveJob {
  readonly slot: WorkerSlot;
  readonly queued: QueuedJob;
  readonly abort: AbortController;
  readonly startedAtMs: number;
  readonly timeoutMs: number;
}

/** Default busy-job timeout (30 minutes). */
export const DEFAULT_RENDER_JOB_TIMEOUT_MS = 30 * 60 * 1_000;

const defaultWorkerFactory: RenderWorkerFactory = () => ({
  dispose: () => undefined,
});

function safeDispose(handle: RenderWorkerHandle | null): void {
  if (handle === null) return;
  try {
    const result = handle.dispose();
    if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Disposal is best-effort — the worker is being recycled anyway.
  }
}

// ---------------------------------------------------------------------------
// RenderPool
// ---------------------------------------------------------------------------

export class RenderPool {
  private readonly render: RenderConfig;
  private readonly exportJobs: number;
  private readonly createWorker: RenderWorkerFactory;
  private readonly now: () => number;
  private readonly memoryProbe: () => MemoryGuardrailSnapshot;
  private readonly wsReconnectGraceMs: number;
  private readonly workerReadyTimeoutMs: number;
  private readonly jobTimeoutMs: number;

  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedJob[] = [];
  private readonly active = new Map<string, ActiveJob>();
  private readonly cancelledJobs = new Set<string>();

  private nextWorkerSeq = 0;
  private spawning = 0;
  private stopped = false;
  private exportsCompleted = 0;
  private browserExportsCompleted = 0;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private guardrailRetryTimer: NodeJS.Timeout | null = null;

  constructor(options: RenderPoolOptions = {}) {
    this.render = options.render ?? DEFAULT_CONFIG.render;
    this.exportJobs = Math.max(1, options.exportJobs ?? DEFAULT_CONFIG.export.exportJobs);
    this.createWorker = options.createWorker ?? defaultWorkerFactory;
    this.now = options.now ?? (() => Date.now());
    this.memoryProbe = options.memoryProbe ?? (() => evaluateMemoryGuardrail());
    this.wsReconnectGraceMs = options.wsReconnectGraceMs ?? RENDER_POOL_DEFAULTS.wsReconnectGraceMs;
    this.workerReadyTimeoutMs =
      options.workerReadyTimeoutMs ?? RENDER_POOL_DEFAULTS.workerReadyTimeoutMs;
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_RENDER_JOB_TIMEOUT_MS;
  }

  get concurrency(): number {
    return Math.max(1, this.render.concurrency);
  }

  /** Idle, ready workers that can accept a job immediately. */
  get idleWorkerCount(): number {
    return this.slots.filter((slot) => slot.state === 'idle' && slot.handle !== null).length;
  }

  get workerCount(): number {
    return this.slots.length;
  }

  get queuedJobCount(): number {
    return this.queue.length;
  }

  get activeJobCount(): number {
    return this.active.size;
  }

  get stats(): RenderPoolStats {
    return {
      concurrency: this.concurrency,
      workerCount: this.slots.length,
      idleWorkerCount: this.idleWorkerCount,
      queuedJobs: this.queue.length,
      activeJobs: this.active.size,
      reconnectingWorkers: this.slots.filter((slot) => slot.state === 'reconnecting').length,
      exportsCompleted: this.exportsCompleted,
    };
  }

  /** True when the memory guardrail allows dispatching new work. */
  isMemoryGuardrailSatisfied(): boolean {
    return isMemoryGuardrailSatisfied(this.memoryProbe(), this.render.minFreeMemoryMb);
  }

  memorySnapshot(): MemoryGuardrailSnapshot {
    return this.memoryProbe();
  }

  /**
   * Parallel segments need: `exportJobs > 1`, at least 1800 frames, a satisfied
   * memory guardrail, and `idle / (1 + queuedPeers) >= 2`.
   */
  canUseParallelSegments(totalFrames: number, options: { exportJobs?: number } = {}): boolean {
    const exportJobs = options.exportJobs ?? this.exportJobs;
    if (!Number.isFinite(exportJobs) || exportJobs <= 1) return false;
    if (!Number.isFinite(totalFrames) || totalFrames < PARALLEL_SEGMENT_MIN_FRAMES) return false;
    if (!this.isMemoryGuardrailSatisfied()) return false;
    return this.idleWorkerCount / (1 + this.queue.length) >= 2;
  }

  /** Eagerly spawn up to `render.concurrency` workers and start the watchdog. */
  async start(): Promise<void> {
    this.stopped = false;
    const needed = Math.max(0, this.concurrency - this.slots.length - this.spawning);
    const spawns: Array<Promise<void>> = [];
    for (let index = 0; index < needed; index += 1) spawns.push(this.spawnWorker());
    await Promise.all(spawns);
    this.startWatchdog();
  }

  /** Submit a job; resolves with the job's value or rejects on failure/cancel. */
  submit<T>(job: RenderJob<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new RenderPoolStoppedError());
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        job: job as RenderJob<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        cancelled: false,
        cancelReason: null,
      });
      this.pump();
    });
  }

  /** Cancel a queued or active job. Returns `false` for unknown job ids. */
  cancel(jobId: string, reason = 'cancelled'): boolean {
    const active = this.active.get(jobId);
    if (active !== undefined) {
      if (active.queued.cancelled) return true;
      active.queued.cancelled = true;
      active.queued.cancelReason = reason;
      this.cancelledJobs.add(jobId);
      if (!active.abort.signal.aborted) {
        active.abort.abort(new RenderJobCancelledError(jobId, reason));
      }
      return true;
    }

    const index = this.queue.findIndex((queued) => queued.job.id === jobId);
    if (index >= 0) {
      const [queued] = this.queue.splice(index, 1);
      if (queued !== undefined) {
        queued.cancelled = true;
        queued.cancelReason = reason;
        this.cancelledJobs.add(jobId);
        queued.reject(new RenderJobCancelledError(jobId, reason));
      }
      return true;
    }

    return false;
  }

  /** True when `jobId` was cancelled (tombstone kept for late abort checks). */
  wasCancelled(jobId: string): boolean {
    return this.cancelledJobs.has(jobId);
  }

  /**
   * Re-evaluate guardrails and dispatch queued jobs. Safe to call after the
   * memory probe result changes (the guardrail retry timer also calls this).
   */
  pump(): void {
    if (this.stopped) return;

    while (this.queue.length > 0) {
      const next = this.queue[0];
      if (next === undefined) break;
      if (next.cancelled) {
        this.queue.shift();
        continue;
      }
      if (!this.isMemoryGuardrailSatisfied()) {
        this.scheduleGuardrailRetry();
        return;
      }

      const slot = this.pickIdleWorker();
      if (slot === null) {
        if (this.slots.length + this.spawning < this.concurrency) void this.spawnWorker();
        return;
      }

      this.queue.shift();
      this.dispatch(slot, next);
    }
  }

  /** A worker's `/bridge/ws` connection dropped — open the reconnect window. */
  notifyWorkerDisconnected(workerId: string, nowMs: number = this.now()): void {
    const slot = this.slots.find((candidate) => candidate.id === workerId);
    if (slot === undefined || slot.state === 'stopped' || slot.state === 'reconnecting') return;
    slot.stateBeforeDisconnect = slot.state === 'starting' ? 'idle' : slot.state;
    slot.state = 'reconnecting';
    slot.reconnectDeadlineAt = nowMs + this.wsReconnectGraceMs;
  }

  /** The worker reconnected within the grace window — resume its work. */
  notifyWorkerReconnected(workerId: string, nowMs: number = this.now()): boolean {
    const slot = this.slots.find((candidate) => candidate.id === workerId);
    if (slot === undefined || slot.state !== 'reconnecting') return false;
    if (slot.reconnectDeadlineAt !== null && nowMs > slot.reconnectDeadlineAt) return false;
    slot.state = slot.stateBeforeDisconnect ?? 'idle';
    slot.stateBeforeDisconnect = null;
    slot.reconnectDeadlineAt = null;
    return true;
  }

  /**
   * Watchdog sweep: expire reconnect windows (fail the active job + recycle the
   * worker), time out workers stuck in `starting`, and cancel busy jobs that
   * exceeded `jobTimeoutMs` (through the normal `cancel`/abort path).
   */
  sweep(nowMs: number = this.now()): void {
    if (this.stopped) return;
    let changed = false;

    for (const slot of [...this.slots]) {
      if (
        slot.state === 'reconnecting' &&
        slot.reconnectDeadlineAt !== null &&
        nowMs >= slot.reconnectDeadlineAt
      ) {
        const lost = new RenderWorkerLostError(slot.id);
        if (slot.currentAbort !== null && !slot.currentAbort.signal.aborted) {
          slot.currentAbort.abort(lost);
        }
        this.recycleSlot(slot);
        changed = true;
      } else if (
        slot.state === 'starting' &&
        slot.startingSinceMs !== null &&
        nowMs - slot.startingSinceMs >= this.workerReadyTimeoutMs
      ) {
        this.recycleSlot(slot);
        changed = true;
      }
    }

    for (const active of [...this.active.values()]) {
      if (
        active.timeoutMs > 0 &&
        nowMs - active.startedAtMs >= active.timeoutMs &&
        !active.queued.cancelled
      ) {
        this.cancel(active.queued.job.id, `job timed out after ${Math.round(active.timeoutMs)} ms`);
      }
    }

    if (changed) this.pump();
  }

  /** Stop the pool: cancel active jobs, reject the queue, dispose every worker. */
  async stop(reason = 'render pool stopped'): Promise<void> {
    this.stopped = true;
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.guardrailRetryTimer !== null) {
      clearTimeout(this.guardrailRetryTimer);
      this.guardrailRetryTimer = null;
    }

    for (const queued of this.queue.splice(0)) {
      queued.reject(new RenderPoolStoppedError(reason));
    }
    for (const active of [...this.active.values()]) {
      active.queued.cancelled = true;
      active.queued.cancelReason = reason;
      if (!active.abort.signal.aborted) {
        active.abort.abort(new RenderPoolStoppedError(reason));
      }
    }

    const disposals: Array<Promise<void>> = [];
    for (const slot of [...this.slots]) {
      const handle = slot.handle;
      slot.handle = null;
      slot.state = 'stopped';
      if (handle !== null) {
        try {
          const result = handle.dispose();
          if (result !== undefined) disposals.push(Promise.resolve(result).catch(() => undefined));
        } catch {
          // best effort
        }
      }
    }
    this.slots.length = 0;
    await Promise.all(disposals);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private pickIdleWorker(): WorkerSlot | null {
    let best: WorkerSlot | null = null;
    for (const slot of this.slots) {
      if (slot.state !== 'idle' || slot.handle === null) continue;
      if (best === null || slot.exportsCompleted < best.exportsCompleted) best = slot;
    }
    return best;
  }

  private async spawnWorker(): Promise<void> {
    if (this.stopped) return;
    this.spawning += 1;
    this.nextWorkerSeq += 1;
    const slot: WorkerSlot = {
      id: `worker-${this.nextWorkerSeq}`,
      state: 'starting',
      handle: null,
      exportsCompleted: 0,
      currentJobId: null,
      currentAbort: null,
      reconnectDeadlineAt: null,
      stateBeforeDisconnect: null,
      startingSinceMs: this.now(),
    };
    this.slots.push(slot);

    try {
      const handle = await this.createWorker({ workerId: slot.id });
      this.spawning -= 1;
      if (this.stopped || !this.slots.includes(slot)) {
        safeDispose(handle);
        return;
      }
      slot.handle = handle;
      slot.state = 'idle';
      slot.startingSinceMs = null;
    } catch (error) {
      this.spawning -= 1;
      this.removeSlot(slot);
      if (this.slots.length === 0) {
        const message = error instanceof Error ? error.message : String(error);
        for (const queued of this.queue.splice(0)) {
          queued.reject(new Error(`Failed to start render worker: ${message}`));
        }
        return;
      }
    }

    this.pump();
  }

  private dispatch(slot: WorkerSlot, queued: QueuedJob): void {
    const abort = new AbortController();
    slot.state = 'busy';
    slot.currentJobId = queued.job.id;
    slot.currentAbort = abort;
    this.active.set(queued.job.id, {
      slot,
      queued,
      abort,
      startedAtMs: this.now(),
      timeoutMs: this.jobTimeoutMs,
    });

    const externalSignal = queued.job.signal;
    const onExternalAbort = (): void => {
      this.cancel(queued.job.id, 'aborted by caller');
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    void (async () => {
      try {
        if (externalSignal?.aborted === true) {
          queued.cancelled = true;
          queued.cancelReason = 'aborted before start';
        }
        if (queued.cancelled) {
          queued.reject(
            new RenderJobCancelledError(queued.job.id, queued.cancelReason ?? 'cancelled'),
          );
          return;
        }

        const value = await queued.job.execute({
          jobId: queued.job.id,
          workerId: slot.id,
          signal: abort.signal,
        });

        if (queued.cancelled) {
          queued.reject(
            new RenderJobCancelledError(queued.job.id, queued.cancelReason ?? 'cancelled'),
          );
        } else {
          queued.resolve(value);
        }
      } catch (error) {
        if (queued.cancelled) {
          queued.reject(
            new RenderJobCancelledError(queued.job.id, queued.cancelReason ?? 'cancelled'),
          );
        } else if (abort.signal.aborted && abort.signal.reason instanceof Error) {
          queued.reject(abort.signal.reason);
        } else {
          queued.reject(error);
        }
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        this.active.delete(queued.job.id);
        slot.currentJobId = null;
        slot.currentAbort = null;
        if (this.slots.includes(slot) && (slot.state === 'busy' || slot.state === 'reconnecting')) {
          slot.state = 'idle';
          slot.reconnectDeadlineAt = null;
          slot.stateBeforeDisconnect = null;
        }
        slot.exportsCompleted += 1;
        this.exportsCompleted += 1;
        this.browserExportsCompleted += 1;
        this.afterJobCompleted(slot);
        this.pump();
      }
    })();
  }

  private afterJobCompleted(slot: WorkerSlot): void {
    if (this.stopped) return;

    if (
      this.render.workerRecycleExports > 0 &&
      slot.exportsCompleted >= this.render.workerRecycleExports
    ) {
      this.recycleSlot(slot);
      return;
    }

    if (
      this.render.browserRecycleExports > 0 &&
      this.browserExportsCompleted >= this.render.browserRecycleExports &&
      this.queue.length === 0 &&
      this.active.size === 0
    ) {
      this.browserExportsCompleted = 0;
      for (const other of [...this.slots]) this.recycleSlot(other);
    }
  }

  private recycleSlot(slot: WorkerSlot): void {
    const handle = slot.handle;
    this.removeSlot(slot);
    safeDispose(handle);
  }

  private removeSlot(slot: WorkerSlot): void {
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
    slot.state = 'stopped';
    slot.handle = null;
    slot.reconnectDeadlineAt = null;
    slot.stateBeforeDisconnect = null;
  }

  private startWatchdog(): void {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = setInterval(() => {
      this.sweep();
    }, RENDER_POOL_DEFAULTS.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  private scheduleGuardrailRetry(): void {
    if (this.guardrailRetryTimer !== null) return;
    this.guardrailRetryTimer = setTimeout(() => {
      this.guardrailRetryTimer = null;
      this.pump();
    }, RENDER_POOL_DEFAULTS.guardrailRetryMs);
    this.guardrailRetryTimer.unref?.();
  }
}
