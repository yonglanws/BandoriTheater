/**
 * Server-Sent Events hub for export job progress (`GET /api/v1/jobs/:id/events`).
 *
 * - Every job owns a `JobEventStream` with monotonic event ids (`0, 1, 2, …`)
 *   and a per-job ring buffer holding the last `SSE_REPLAY_BUFFER_SIZE` (128)
 *   events, so a reconnecting client can replay from `Last-Event-ID`.
 * - Live subscribers receive `id: …\nevent: …\ndata: …\n\n` frames plus a
 *   `: ping\n\n` heartbeat every `SSE_HEARTBEAT_MS` (15 s).
 * - Terminal events (`completed` / `failed` / `cancelled`) end the response
 *   after the frame is flushed; the ring buffer stays replayable.
 */
import {
  SSE_HEARTBEAT_MS,
  SSE_REPLAY_BUFFER_SIZE,
  type SseEventName,
} from '../../common/apiSchema.js';

/** Events that close the stream (no further job state can follow). */
export const SSE_TERMINAL_EVENTS: ReadonlySet<SseEventName> = new Set<SseEventName>([
  'completed',
  'failed',
  'cancelled',
]);

export function isTerminalSseEvent(event: SseEventName): boolean {
  return SSE_TERMINAL_EVENTS.has(event);
}

export interface SseEventRecord {
  /** Monotonic per-job id (`0`-based) — also sent as the SSE `id:` field. */
  readonly id: number;
  readonly event: SseEventName;
  readonly data: Readonly<Record<string, unknown>>;
}

/**
 * Minimal writable surface a subscriber needs. `http.ServerResponse` (and the
 * Express `Response`) satisfy it structurally, so tests can pass a fake sink.
 */
export interface SseSink {
  write(chunk: string): unknown;
  end(): unknown;
  on(event: 'close', listener: () => void): unknown;
}

/** Header target used by {@link applySseHeaders}. */
export interface SseHeaderTarget {
  setHeader(name: string, value: string): unknown;
  flushHeaders?(): unknown;
}

/** Locked SSE response headers (blueprint §3.5). */
export const SSE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export function applySseHeaders(target: SseHeaderTarget): void {
  for (const [name, value] of Object.entries(SSE_RESPONSE_HEADERS)) target.setHeader(name, value);
  target.flushHeaders?.();
}

/** `id: <id>\nevent: <name>\ndata: <json>\n\n` */
export function formatSseEvent(record: SseEventRecord): string {
  const data = JSON.stringify(record.data ?? {});
  return `id: ${record.id}\nevent: ${record.event}\ndata: ${data}\n\n`;
}

/** `: ping\n\n` — comment frame, ignored by `EventSource` clients. */
export function formatSseHeartbeat(): string {
  return ': ping\n\n';
}

/** `Last-Event-ID` header / `?lastEventId=` → non-negative integer, else `null`. */
export function parseLastEventId(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number.parseInt(text, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export interface JobEventStreamOptions {
  /** Heartbeat interval in ms (default `SSE_HEARTBEAT_MS` = 15 000). */
  readonly heartbeatMs?: number;
  /** Ring-buffer capacity (default `SSE_REPLAY_BUFFER_SIZE` = 128). */
  readonly replayBufferSize?: number;
}

export interface SseSubscribeOptions {
  /** Replay events with `id > lastEventId`; `null` replays the whole buffer. */
  readonly lastEventId?: number | null;
  /** Per-subscriber heartbeat override (tests). */
  readonly heartbeatMs?: number;
}

interface Subscriber {
  readonly sink: SseSink;
  timer: NodeJS.Timeout | null;
  closed: boolean;
}

/**
 * One job's event log: append-only ids, a bounded replay ring buffer and a set
 * of live SSE subscribers.
 */
export class JobEventStream {
  readonly jobId: string;
  private readonly heartbeatMs: number;
  private readonly replayBufferSize: number;
  private readonly buffer: SseEventRecord[] = [];
  private readonly subscribers = new Set<Subscriber>();
  private nextId = 0;
  private terminal = false;
  private disposed = false;

  constructor(jobId: string, options: JobEventStreamOptions = {}) {
    this.jobId = jobId;
    this.heartbeatMs = Math.max(1, options.heartbeatMs ?? SSE_HEARTBEAT_MS);
    this.replayBufferSize = Math.max(1, options.replayBufferSize ?? SSE_REPLAY_BUFFER_SIZE);
  }

  /** Total events ever published (the next id). */
  get eventCount(): number {
    return this.nextId;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Id of the most recent event, or `null` when nothing was published yet. */
  get lastEventId(): number | null {
    return this.nextId === 0 ? null : this.nextId - 1;
  }

  get isTerminal(): boolean {
    return this.terminal;
  }

  /** Append an event, fan it out to live subscribers and keep the ring buffer. */
  publish(event: SseEventName, data: Record<string, unknown>): SseEventRecord {
    const record: SseEventRecord = { id: this.nextId, event, data };
    this.nextId += 1;

    this.buffer.push(record);
    if (this.buffer.length > this.replayBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.replayBufferSize);
    }

    const frame = formatSseEvent(record);
    for (const subscriber of [...this.subscribers]) this.write(subscriber, frame);

    if (isTerminalSseEvent(event)) {
      this.terminal = true;
      this.endSubscribers();
    }
    return record;
  }

  /**
   * Events a subscriber is missing: `id > lastEventId`, or the full retained
   * buffer when no `Last-Event-ID` was supplied.
   */
  replay(lastEventId: number | null = null): SseEventRecord[] {
    if (lastEventId === null) return [...this.buffer];
    return this.buffer.filter((record) => record.id > lastEventId);
  }

  /**
   * Attach a live subscriber: replay missed events, then stream new ones plus
   * a `: ping` heartbeat every `heartbeatMs`. Returns an unsubscribe function.
   */
  subscribe(sink: SseSink, options: SseSubscribeOptions = {}): () => void {
    const heartbeatMs = Math.max(1, options.heartbeatMs ?? this.heartbeatMs);

    for (const record of this.replay(options.lastEventId ?? null)) {
      if (!this.safeWrite(sink, formatSseEvent(record))) return () => undefined;
    }

    if (this.disposed || this.terminal) {
      this.safeEnd(sink);
      return () => undefined;
    }

    const subscriber: Subscriber = { sink, timer: null, closed: false };
    this.subscribers.add(subscriber);
    subscriber.timer = setInterval(() => {
      if (subscriber.closed) return;
      this.write(subscriber, formatSseHeartbeat());
    }, heartbeatMs);
    subscriber.timer.unref?.();
    sink.on('close', () => this.unsubscribe(subscriber));

    return () => this.unsubscribe(subscriber);
  }

  /** End every live subscriber (the ring buffer stays replayable). */
  close(): void {
    this.disposed = true;
    this.endSubscribers();
  }

  private unsubscribe(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (subscriber.timer !== null) {
      clearInterval(subscriber.timer);
      subscriber.timer = null;
    }
    this.subscribers.delete(subscriber);
  }

  private endSubscribers(): void {
    for (const subscriber of [...this.subscribers]) {
      this.unsubscribe(subscriber);
      this.safeEnd(subscriber.sink);
    }
  }

  private write(subscriber: Subscriber, frame: string): void {
    if (subscriber.closed) return;
    if (!this.safeWrite(subscriber.sink, frame)) this.unsubscribe(subscriber);
  }

  private safeWrite(sink: SseSink, frame: string): boolean {
    try {
      sink.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  private safeEnd(sink: SseSink): void {
    try {
      sink.end();
    } catch {
      // The socket is already gone — nothing to flush.
    }
  }
}

export interface SseHubOptions extends JobEventStreamOptions {
  /** Bounded number of job streams kept for replay (default 256). */
  readonly maxStreams?: number;
}

export const SSE_HUB_DEFAULT_MAX_STREAMS = 256;

/**
 * Job-id → `JobEventStream` registry. Streams are created lazily on the first
 * publish/subscribe and evicted oldest-first once `maxStreams` is exceeded.
 */
export class SseHub {
  private readonly streams = new Map<string, JobEventStream>();
  private readonly options: SseHubOptions;

  constructor(options: SseHubOptions = {}) {
    this.options = options;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  get subscriberCount(): number {
    let total = 0;
    for (const stream of this.streams.values()) total += stream.subscriberCount;
    return total;
  }

  has(jobId: string): boolean {
    return this.streams.has(jobId);
  }

  streamFor(jobId: string): JobEventStream {
    const existing = this.streams.get(jobId);
    if (existing !== undefined) return existing;
    const stream = new JobEventStream(jobId, {
      heartbeatMs: this.options.heartbeatMs,
      replayBufferSize: this.options.replayBufferSize,
    });
    this.streams.set(jobId, stream);
    this.evict();
    return stream;
  }

  publish(jobId: string, event: SseEventName, data: Record<string, unknown>): SseEventRecord {
    return this.streamFor(jobId).publish(event, data);
  }

  replay(jobId: string, lastEventId: number | null = null): SseEventRecord[] {
    return this.streams.get(jobId)?.replay(lastEventId) ?? [];
  }

  subscribe(jobId: string, sink: SseSink, options: SseSubscribeOptions = {}): () => void {
    return this.streamFor(jobId).subscribe(sink, options);
  }

  /** End live subscribers for one job without discarding its replay buffer. */
  closeJob(jobId: string): void {
    this.streams.get(jobId)?.close();
  }

  /** Close every stream and drop the registry (server shutdown). */
  dispose(): void {
    for (const stream of this.streams.values()) stream.close();
    this.streams.clear();
  }

  private evict(): void {
    const max = Math.max(1, this.options.maxStreams ?? SSE_HUB_DEFAULT_MAX_STREAMS);
    while (this.streams.size > max) {
      const oldest = this.streams.keys().next();
      if (oldest.done === true) break;
      const stream = this.streams.get(oldest.value);
      if (stream !== undefined) stream.close();
      this.streams.delete(oldest.value);
    }
  }
}

export function createSseHub(options: SseHubOptions = {}): SseHub {
  return new SseHub(options);
}
