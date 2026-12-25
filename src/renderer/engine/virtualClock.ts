/**
 * Deterministic 60 Hz VirtualClock for BandoriTheater frame-stepped playback.
 *
 * Design goals (mirrors NotesTheater / SekaiTheater behaviour without copying
 * their code):
 *  - Every story frame is exactly `1 / 60 s`. `nowMs` is the rounded
 *    `storyMillis(frame)` so 30 steps are exactly `500 ms` (never `499 ms`).
 *  - Durations in seconds convert through the Unity-faithful float32
 *    accumulator (`framesForSeconds` from `src/common/timing.ts`).
 *  - Timers live in a binary min-heap keyed by `(dueFrame, seq)`. Each step
 *    only peeks the heap root; when the heap is empty or the root is not due,
 *    the whole heap scan is bypassed and the frame counter jumps directly.
 *  - A single frame fires at most `SAME_FRAME_TIMER_CAP = 1024` timers, which
 *    stops `setTimeout(0)` self-rescheduling loops from hanging a render.
 *  - `stepAsync()` yields through a `MessageChannel` macrotask (no 4 ms
 *    `setTimeout` clamp) so the compositor and PBO fences can make progress.
 */
import {
  STORY_FPS,
  framesForSeconds,
  msToFrameCount,
  storyMillis,
  storyStepsForSeconds,
} from '../../common/timing.js';

export { STORY_FPS, framesForSeconds, msToFrameCount, storyMillis, storyStepsForSeconds };

/** Maximum timers a single 60 Hz frame may fire (same-frame continuation cap). */
export const SAME_FRAME_TIMER_CAP = 1024;

/** Exact 60 Hz frame duration in milliseconds (`1000 / 60`). */
export const VIRTUAL_FRAME_MS = 1000 / STORY_FPS;

/** Yields to the macrotask queue without `setTimeout`'s ~4 ms clamp. */
export type YieldFn = () => Promise<void>;

/** Capture the real `setTimeout` at module load so fake timers cannot hijack it. */
const NATIVE_SET_TIMEOUT: typeof setTimeout | undefined =
  typeof setTimeout === 'function' ? setTimeout.bind(globalThis) : undefined;

interface MessageChannelLike {
  port1: {
    onmessage: ((event: unknown) => void) | null;
    start?: () => void;
    unref?: () => void;
  };
  port2: {
    postMessage(message: unknown): void;
    unref?: () => void;
  };
}

type MessageChannelCtor = new () => MessageChannelLike;

/**
 * Create a `MessageChannel`-backed yield function (one reused channel).
 * Falls back to `setTimeout(0)` and finally `Promise.resolve()` in bare Node
 * test environments where neither exists.
 */
export function createMessageChannelYield(): YieldFn {
  const scope = globalThis as unknown as { MessageChannel?: MessageChannelCtor };
  if (typeof scope.MessageChannel === 'function') {
    const channel = new scope.MessageChannel();
    channel.port1.unref?.();
    channel.port2.unref?.();
    const resolvers: (() => void)[] = [];
    channel.port1.onmessage = () => {
      const resolve = resolvers.shift();
      resolve?.();
    };
    channel.port1.start?.();
    return () =>
      new Promise<void>((resolve) => {
        resolvers.push(resolve);
        channel.port2.postMessage(0);
      });
  }
  if (NATIVE_SET_TIMEOUT !== undefined) {
    return () =>
      new Promise<void>((resolve) => {
        NATIVE_SET_TIMEOUT(resolve, 0);
      });
  }
  return () => Promise.resolve();
}

interface TimerEntry {
  readonly id: number;
  readonly dueFrame: number;
  readonly seq: number;
  readonly callback: (nowMs: number) => void;
  cancelled: boolean;
}

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) {
    throw new RangeError(`VirtualClock heap index ${index} out of range`);
  }
  return value;
}

/** Binary min-heap ordered by `(dueFrame, seq)` — only ever peeked, never scanned. */
class TimerHeap {
  private readonly items: TimerEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): TimerEntry | undefined {
    return this.items[0];
  }

  push(entry: TimerEntry): void {
    this.items.push(entry);
    this.siftUp(this.items.length - 1);
  }

  pop(): TimerEntry | undefined {
    const count = this.items.length;
    if (count === 0) return undefined;
    const root = at(this.items, 0);
    const last = this.items.pop() as TimerEntry;
    if (count > 1) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return root;
  }

  clear(): void {
    this.items.length = 0;
  }

  private less(a: TimerEntry, b: TimerEntry): boolean {
    if (a.dueFrame !== b.dueFrame) return a.dueFrame < b.dueFrame;
    return a.seq < b.seq;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const node = at(this.items, i);
      const parentNode = at(this.items, parent);
      if (!this.less(node, parentNode)) break;
      this.items[i] = parentNode;
      this.items[parent] = node;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const count = this.items.length;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < count && this.less(at(this.items, left), at(this.items, smallest))) {
        smallest = left;
      }
      if (right < count && this.less(at(this.items, right), at(this.items, smallest))) {
        smallest = right;
      }
      if (smallest === i) break;
      const a = at(this.items, i);
      const b = at(this.items, smallest);
      this.items[i] = b;
      this.items[smallest] = a;
      i = smallest;
    }
  }
}

export interface VirtualClockOptions {
  /** Starting 60 Hz frame index (default 0). */
  startFrame?: number;
  /** Same-frame timer cap (default `SAME_FRAME_TIMER_CAP = 1024`). */
  timerCap?: number;
  /** Custom yield function (defaults to `MessageChannel`). */
  yieldFn?: YieldFn;
}

export interface VirtualTimerHandle {
  readonly id: number;
  cancel(): void;
}

export interface VirtualClockProfile {
  steps: number;
  timerFires: number;
  sameFrameCapHits: number;
  heapScanBypasses: number;
  maxPendingTimers: number;
  lastError: string | null;
}

/**
 * Deterministic fixed-step clock. Not thread-safe; all methods are synchronous
 * except the `*Async` helpers that yield between frames.
 */
export class VirtualClock {
  private frame: number;
  private nextTimerId = 1;
  private nextSeq = 1;
  private readonly heap = new TimerHeap();
  private readonly timerCap: number;
  private readonly yieldFn: YieldFn;
  private activeTimers = 0;
  private steps = 0;
  private timerFires = 0;
  private sameFrameCapHits = 0;
  private heapScanBypasses = 0;
  private maxPendingTimers = 0;
  private lastError: string | null = null;

  constructor(options: VirtualClockOptions = {}) {
    this.frame = Math.max(0, Math.floor(options.startFrame ?? 0));
    this.timerCap = Math.max(1, Math.floor(options.timerCap ?? SAME_FRAME_TIMER_CAP));
    this.yieldFn = options.yieldFn ?? createMessageChannelYield();
  }

  /** Current 60 Hz story frame index. */
  get frameIndex(): number {
    return this.frame;
  }

  /** Current virtual time in whole milliseconds (`storyMillis(frame)`). */
  get nowMs(): number {
    return storyMillis(this.frame);
  }

  /** Current virtual time in seconds. */
  get nowSeconds(): number {
    return this.nowMs / 1000;
  }

  /** Number of timers still scheduled (excluding cancelled handles). */
  get pendingTimers(): number {
    return this.activeTimers;
  }

  /** Snapshot of deterministic counters (used by tests / diagnostics). */
  get profile(): VirtualClockProfile {
    return {
      steps: this.steps,
      timerFires: this.timerFires,
      sameFrameCapHits: this.sameFrameCapHits,
      heapScanBypasses: this.heapScanBypasses,
      maxPendingTimers: this.maxPendingTimers,
      lastError: this.lastError,
    };
  }

  /** Convert a frame index to rounded milliseconds without mutating state. */
  static millisAtFrame(frame: number): number {
    return storyMillis(Math.max(0, Math.floor(frame)));
  }

  /** Convert a duration in seconds to 60 Hz steps (Unity f32 parity). */
  static framesFor(seconds: number): number {
    return framesForSeconds(seconds);
  }

  /** Convert a duration in milliseconds to 60 Hz steps. */
  static framesForMs(ms: number): number {
    return msToFrameCount(ms);
  }

  /**
   * Schedule a callback after `delayMs` virtual milliseconds.
   * `delayMs <= 0` schedules on the current frame (same-frame continuation).
   */
  schedule(callback: (nowMs: number) => void, delayMs: number): VirtualTimerHandle {
    const steps = msToFrameCount(delayMs);
    return this.scheduleAtFrame(callback, this.frame + steps);
  }

  /** Schedule a callback after `seconds` using the Unity float32 accumulator. */
  scheduleSeconds(callback: (nowMs: number) => void, seconds: number): VirtualTimerHandle {
    return this.scheduleAtFrame(callback, this.frame + framesForSeconds(seconds));
  }

  /** Schedule a callback `frames` 60 Hz steps from now (at least 0). */
  scheduleFrames(callback: (nowMs: number) => void, frames: number): VirtualTimerHandle {
    return this.scheduleAtFrame(callback, this.frame + Math.max(0, Math.floor(frames)));
  }

  private scheduleAtFrame(callback: (nowMs: number) => void, dueFrame: number): VirtualTimerHandle {
    const id = this.nextTimerId;
    this.nextTimerId += 1;
    const entry: TimerEntry = {
      id,
      dueFrame: Math.max(this.frame, Math.floor(dueFrame)),
      seq: this.nextSeq,
      callback,
      cancelled: false,
    };
    this.nextSeq += 1;
    this.heap.push(entry);
    this.liveTimers.set(id, entry);
    this.activeTimers += 1;
    if (this.activeTimers > this.maxPendingTimers) {
      this.maxPendingTimers = this.activeTimers;
    }
    const handle: VirtualTimerHandle = {
      id,
      cancel: () => {
        this.cancel(id);
      },
    };
    return handle;
  }

  /** Cancel a timer by handle or id. Safe to call more than once. */
  cancel(handleOrId: VirtualTimerHandle | number): void {
    const id = typeof handleOrId === 'number' ? handleOrId : handleOrId.id;
    const entry = this.liveTimers.get(id);
    if (entry !== undefined && !entry.cancelled) {
      // Cancellation is lazy: flip the flag so the heap stays a valid min-heap.
      entry.cancelled = true;
      this.liveTimers.delete(id);
      this.activeTimers = Math.max(0, this.activeTimers - 1);
    }
  }

  private readonly liveTimers = new Map<number, TimerEntry>();

  /**
   * Advance exactly one 60 Hz frame and fire every timer due at or before it.
   * Returns the number of timer callbacks that actually ran.
   */
  step(): number {
    const target = this.frame + 1;
    const root = this.heap.peek();

    // Heap-scan bypass: nothing due in (frame, target] → jump straight to target.
    if (root === undefined || root.dueFrame > target) {
      this.heapScanBypasses += 1;
      this.frame = target;
      this.steps += 1;
      return 0;
    }

    let fired = 0;
    while (fired < this.timerCap) {
      const next = this.heap.peek();
      if (next === undefined || next.dueFrame > target) break;
      this.heap.pop();
      this.liveTimers.delete(next.id);
      if (next.cancelled) continue;
      this.activeTimers = Math.max(0, this.activeTimers - 1);
      this.frame = Math.max(this.frame, Math.min(next.dueFrame, target));
      this.timerFires += 1;
      fired += 1;
      try {
        next.callback(storyMillis(this.frame));
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (fired >= this.timerCap) {
      this.sameFrameCapHits += 1;
    }
    this.frame = target;
    this.steps += 1;
    return fired;
  }

  /** Advance one frame then yield to the macrotask queue. */
  async stepAsync(): Promise<number> {
    const fired = this.step();
    await this.yieldFn();
    return fired;
  }

  /** Advance `count` frames synchronously. Returns total timer callbacks fired. */
  advanceFrames(count: number): number {
    const frames = Math.max(0, Math.floor(count));
    let fired = 0;
    for (let i = 0; i < frames; i += 1) {
      fired += this.step();
    }
    return fired;
  }

  /** Advance `count` frames, yielding once per frame (browser-friendly). */
  async advanceFramesAsync(count: number): Promise<number> {
    const frames = Math.max(0, Math.floor(count));
    let fired = 0;
    for (let i = 0; i < frames; i += 1) {
      fired += await this.stepAsync();
    }
    return fired;
  }

  /** Jump to an absolute frame without firing timers (deterministic seek). */
  setFrame(frame: number): void {
    this.frame = Math.max(0, Math.floor(frame));
  }

  /** Clear all timers and reset the frame/counters. */
  reset(startFrame = 0): void {
    this.heap.clear();
    this.liveTimers.clear();
    this.activeTimers = 0;
    this.frame = Math.max(0, Math.floor(startFrame));
    this.nextTimerId = 1;
    this.nextSeq = 1;
    this.steps = 0;
    this.timerFires = 0;
    this.sameFrameCapHits = 0;
    this.heapScanBypasses = 0;
    this.maxPendingTimers = 0;
    this.lastError = null;
  }

  /** Yield once via the configured yield function (MessageChannel by default). */
  yieldNow(): Promise<void> {
    return this.yieldFn();
  }
}
