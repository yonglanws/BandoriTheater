/**
 * Polite server-side Bestdori HTTP client.
 *
 * Bestdori has **no CORS headers** (`OPTIONS` → 405) and answers missing or
 * non-`_rip` paths with `HTTP 200 text/html` SPA shells. Every request made by
 * BandoriTheater therefore goes through this client, which:
 *
 * - sends a descriptive `User-Agent`;
 * - paces requests with a token bucket + concurrency semaphore (3 concurrent,
 *   200 ms spacing by default → ≤ 5 req/s);
 * - retries `429` / `5xx` / network failures with exponential backoff + jitter
 *   (honouring `Retry-After`), and opens a circuit breaker after repeated
 *   failures;
 * - enforces a per-request timeout and supports `AbortSignal`;
 * - rejects `text/html` bodies by **both** `Content-Type` and leading bytes
 *   (`<!doctype html` / `<html`) so the SPA fallback trap never reaches the
 *   cache;
 * - resolves assets through the configurable region fallback chain
 *   (`cn → jp → en → tw → kr` by default), pinning the first region that works.
 */
import { REGION_FALLBACK_ORDER, REGION_TAGS, type RegionTag } from '../../common/assetSchema.js';
import { toPosixPath } from '../../common/pathUtils.js';
import { assertSafePathSegment, encodePosixPath, normalizePosixPath } from './pathSafety.js';

export const BESTDORI_BASE_URL = 'https://bestdori.com';

/** Descriptive User-Agent — Bestdori is community-hosted, stay identifiable. */
export const DEFAULT_USER_AGENT =
  'BandoriTheater/0.1 (polite server-side asset resolver; https://github.com/bandori-theater)';

export const BESTDORI_CLIENT_DEFAULTS = {
  baseUrl: BESTDORI_BASE_URL,
  regionFallback: REGION_FALLBACK_ORDER,
  minIntervalMs: 200,
  maxConcurrent: 3,
  maxRetries: 4,
  retryBaseDelayMs: 500,
  retryJitterMs: 250,
  retryMaxDelayMs: 30_000,
  timeoutMs: 30_000,
  circuitBreakerFailures: 5,
  circuitBreakerCooldownMs: 60_000,
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Non-2xx HTTP status from Bestdori. */
export class BestdoriHttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    init: { status: number; url: string; retryAfterMs?: number | undefined },
  ) {
    super(message);
    this.name = 'BestdoriHttpError';
    this.status = init.status;
    this.url = init.url;
    this.retryAfterMs = init.retryAfterMs;
  }
}

/**
 * Bestdori answered `200 text/html` with its SPA shell instead of an asset.
 * This is a hard failure — never retry, never fall through to JSON parsing.
 */
export class SpaFallbackError extends Error {
  readonly url: string;
  readonly contentType: string;

  constructor(url: string, contentType: string) {
    super(
      `Bestdori returned an HTML SPA fallback page (${contentType || 'unknown content-type'}) for ${url}`,
    );
    this.name = 'SpaFallbackError';
    this.url = url;
    this.contentType = contentType;
  }
}

/** The client-side circuit breaker is open after repeated upstream failures. */
export class CircuitOpenError extends Error {
  readonly retryAtMs: number;

  constructor(retryAtMs: number) {
    super(`Bestdori circuit breaker is open until ${new Date(retryAtMs).toISOString()}`);
    this.name = 'CircuitOpenError';
    this.retryAtMs = retryAtMs;
  }
}

/** A single request exceeded its timeout. */
export class BestdoriTimeoutError extends Error {
  readonly url: string;
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs: number) {
    super(`Bestdori request timed out after ${timeoutMs} ms: ${url}`);
    this.name = 'BestdoriTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

/** A 2xx body could not be parsed as the expected JSON document. */
export class BestdoriJsonError extends Error {
  readonly url: string;

  constructor(url: string, cause: unknown) {
    super(
      `Bestdori returned invalid JSON for ${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'BestdoriJsonError';
    this.url = url;
  }
}

/** Every region in the fallback chain failed for one logical asset. */
export class RegionFallbackError extends Error {
  readonly attempts: ReadonlyArray<{ readonly region: RegionTag; readonly error: unknown }>;

  constructor(attempts: ReadonlyArray<{ region: RegionTag; error: unknown }>) {
    const detail = attempts
      .map((attempt) => `${attempt.region}: ${describeError(attempt.error)}`)
      .join('; ');
    super(
      `All regions failed (${attempts.map((attempt) => attempt.region).join(' -> ') || 'none'}): ${detail}`,
    );
    this.name = 'RegionFallbackError';
    this.attempts = attempts;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True for `AbortError`-shaped errors (caller-initiated cancellation). */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Build an `AbortError` from an aborted signal's reason. */
export function abortErrorFromSignal(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortErrorFromSignal(signal);
}

/**
 * True when an error means "this asset does not exist in this region" (404,
 * 403, 410 or the `200 text/html` SPA fallback) and region fallback should
 * continue with the next region.
 */
export function isNotFoundLikeError(error: unknown): boolean {
  if (error instanceof SpaFallbackError) return true;
  if (error instanceof BestdoriHttpError) {
    return error.status === 404 || error.status === 403 || error.status === 410;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Region + HTML detection helpers
// ---------------------------------------------------------------------------

/** Runtime guard for the five Bestdori region tags. */
export function isRegionTag(value: string): value is RegionTag {
  return (REGION_TAGS as readonly string[]).includes(value);
}

export function assertRegionTag(value: string): RegionTag {
  if (!isRegionTag(value)) {
    throw new Error(`Unknown Bestdori region tag: ${JSON.stringify(value)}`);
  }
  return value;
}

const HTML_HEAD_BYTES = 128;

/**
 * Sniff the leading bytes of a body for an HTML document.
 *
 * Catches the `200 text/html` SPA fallback even when a proxy strips or rewrites
 * the `Content-Type` header. Skips an optional UTF-8 BOM and leading ASCII
 * whitespace before looking for `<!doctype html` / `<html`.
 */
export function looksLikeHtmlDocument(bytes: Uint8Array): boolean {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (start < bytes.length) {
    const byte = bytes[start];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) start += 1;
    else break;
  }
  if (start >= bytes.length) return false;
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(start, Math.min(bytes.length, start + HTML_HEAD_BYTES)))
    .toLowerCase();
  return /^<!doctype\s+html\b/.test(head) || /^<html[\s>]/.test(head);
}

/** Throw {@link SpaFallbackError} for `text/html` content types or HTML bytes. */
export function assertNotSpaFallback(url: string, contentType: string, bytes: Uint8Array): void {
  const mime = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    throw new SpaFallbackError(url, contentType);
  }
  if (looksLikeHtmlDocument(bytes)) {
    throw new SpaFallbackError(url, contentType || 'text/html (sniffed)');
  }
}

// ---------------------------------------------------------------------------
// Polite limiter: token bucket (spacing + burst) + concurrency semaphore
// ---------------------------------------------------------------------------

class TokenBucket {
  private tokens: number;
  private lastRefillAt: number;

  constructor(
    private readonly capacity: number,
    private readonly intervalMs: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity;
    this.lastRefillAt = now();
  }

  /** Reserve one token; returns the number of milliseconds the caller must wait. */
  take(): number {
    if (this.intervalMs <= 0) return 0;
    const t = this.now();
    const elapsed = t - this.lastRefillAt;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed / this.intervalMs);
      this.lastRefillAt = t;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const waitMs = Math.max(1, Math.ceil((1 - this.tokens) * this.intervalMs));
    this.tokens = 0;
    this.lastRefillAt = t + waitMs;
    return waitMs;
  }
}

interface SemaphoreWaiter {
  grant: () => void;
}

class Semaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(private readonly max: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    if (this.active < this.max) {
      this.active += 1;
      return () => this.release();
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        grant: () => {
          cleanup();
          this.active += 1;
          resolve(() => this.release());
        },
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        cleanup();
        reject(abortErrorFromSignal(signal));
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next.grant();
  }
}

// ---------------------------------------------------------------------------
// Client options + request options
// ---------------------------------------------------------------------------

export interface BestdoriClientOptions {
  /** Defaults to `https://bestdori.com`. */
  baseUrl?: string;
  userAgent?: string;
  /** Ordered region fallback chain; defaults to `cn → jp → en → tw → kr`. */
  regionFallback?: readonly RegionTag[];
  /** Spacing between requests (token bucket interval); default 200 ms. */
  minIntervalMs?: number;
  /** Maximum in-flight requests; default 3. */
  maxConcurrent?: number;
  /** Retries after the first attempt; default 4. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryJitterMs?: number;
  retryMaxDelayMs?: number;
  timeoutMs?: number;
  circuitBreakerFailures?: number;
  circuitBreakerCooldownMs?: number;
  /** Injectable `fetch` (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable sleep used by the rate limiter and retry backoff (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable clock in epoch milliseconds (tests). */
  now?: () => number;
  /** Injectable random source in `[0, 1)` for retry jitter (tests). */
  random?: () => number;
}

export interface BestdoriRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Override the retry count for this request (0 disables retries). */
  maxRetries?: number;
}

export interface RegionFallbackResult<T> {
  readonly region: RegionTag;
  readonly value: T;
}

export interface RegionFallbackOptions {
  regions?: readonly RegionTag[];
  signal?: AbortSignal;
}

interface RawResponse {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

type AttemptOutcome =
  | { kind: 'response'; response: RawResponse }
  | { kind: 'retry'; error: Error; retryAfterMs: number | undefined; breaker: boolean }
  | { kind: 'fatal'; error: Error; breaker: boolean };

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

export function parseJsonBytes<T>(bytes: Uint8Array, url = ''): T {
  try {
    return JSON.parse(decodeUtf8(bytes)) as T;
  } catch (error) {
    throw new BestdoriJsonError(url, error);
  }
}

/**
 * Parse a `Retry-After` header (delta-seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return Math.max(0, parsed - nowMs);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFromSignal(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(abortErrorFromSignal(signal));
    };
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const list = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class BestdoriClient {
  readonly baseUrl: string;
  readonly userAgent: string;
  readonly regionFallback: readonly RegionTag[];

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryJitterMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly circuitBreakerFailures: number;
  private readonly circuitBreakerCooldownMs: number;
  private readonly semaphore: Semaphore;
  private readonly bucket: TokenBucket;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(options: BestdoriClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? BESTDORI_CLIENT_DEFAULTS.baseUrl).replace(/\/+$/, '');
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.regionFallback = options.regionFallback ?? BESTDORI_CLIENT_DEFAULTS.regionFallback;
    this.minIntervalMs = Math.max(
      0,
      options.minIntervalMs ?? BESTDORI_CLIENT_DEFAULTS.minIntervalMs,
    );
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ?? BESTDORI_CLIENT_DEFAULTS.maxConcurrent,
    );
    this.maxRetries = Math.max(0, options.maxRetries ?? BESTDORI_CLIENT_DEFAULTS.maxRetries);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? BESTDORI_CLIENT_DEFAULTS.retryBaseDelayMs;
    this.retryJitterMs = options.retryJitterMs ?? BESTDORI_CLIENT_DEFAULTS.retryJitterMs;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? BESTDORI_CLIENT_DEFAULTS.retryMaxDelayMs;
    this.timeoutMs = options.timeoutMs ?? BESTDORI_CLIENT_DEFAULTS.timeoutMs;
    this.circuitBreakerFailures =
      options.circuitBreakerFailures ?? BESTDORI_CLIENT_DEFAULTS.circuitBreakerFailures;
    this.circuitBreakerCooldownMs =
      options.circuitBreakerCooldownMs ?? BESTDORI_CLIENT_DEFAULTS.circuitBreakerCooldownMs;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;

    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new Error(
        'BestdoriClient requires a global fetch (Node.js >= 22) or options.fetchImpl',
      );
    }
    this.fetchImpl = (input, init) => fetchFn(input, init);

    const burst = Math.min(6, Math.max(1, Math.ceil(1000 / Math.max(1, this.minIntervalMs))));
    this.bucket = new TokenBucket(burst, this.minIntervalMs, this.now);
    this.semaphore = new Semaphore(this.maxConcurrent);
  }

  private readonly minIntervalMs: number;
  private readonly maxConcurrent: number;

  // -------------------------------------------------------------------------
  // URL builders (all POSIX-normalised via pathUtils/pathSafety)
  // -------------------------------------------------------------------------

  /** Resolve an absolute URL or a `/...` path against `baseUrl`. */
  resolveUrl(urlOrPath: string): string {
    if (/^https?:\/\//i.test(urlOrPath)) return urlOrPath;
    const suffix = urlOrPath.startsWith('/') ? urlOrPath : `/${urlOrPath}`;
    return `${this.baseUrl}${suffix}`;
  }

  /** `https://bestdori.com/api/{apiPath}` (e.g. `bands/all.1.json`). */
  resolveApiUrl(apiPath: string): string {
    const stripped = toPosixPath(apiPath).replace(/^\/+/, '');
    const normalized = normalizePosixPath(stripped, 'apiPath');
    return `${this.baseUrl}/api/${encodePosixPath(normalized, 'apiPath')}`;
  }

  /** `https://bestdori.com/api/explorer/{region}/assets/_info.json` */
  resolveExplorerInfoUrl(region: RegionTag): string {
    return `${this.baseUrl}/api/explorer/${assertRegionTag(region)}/assets/_info.json`;
  }

  /** `https://bestdori.com/api/explorer/{region}/assets/{bundlePath}.json` */
  resolveExplorerListUrl(region: RegionTag, bundlePath: string): string {
    const encoded = encodePosixPath(bundlePath, 'bundlePath');
    return `${this.baseUrl}/api/explorer/${assertRegionTag(region)}/assets/${encoded}.json`;
  }

  /** `https://bestdori.com/assets/{region}/{bundlePath}_rip/{fileName}` */
  resolveAssetUrl(region: RegionTag, bundlePath: string, fileName: string): string {
    const encodedBundle = encodePosixPath(bundlePath, 'bundlePath');
    const safeFileName = assertSafePathSegment(fileName, 'fileName');
    return `${this.baseUrl}/assets/${assertRegionTag(region)}/${encodedBundle}_rip/${encodeURIComponent(safeFileName)}`;
  }

  // -------------------------------------------------------------------------
  // Public fetch helpers
  // -------------------------------------------------------------------------

  /** Fetch and parse a JSON document (rejecting HTML SPA fallbacks). */
  async fetchJson<T = unknown>(
    urlOrPath: string,
    options: BestdoriRequestOptions = {},
  ): Promise<T> {
    const url = this.resolveUrl(urlOrPath);
    const response = await this.fetchRaw(url, options);
    return parseJsonBytes<T>(response.bytes, response.url);
  }

  /** Fetch raw bytes (after SPA/HTML rejection). */
  async fetchBytes(urlOrPath: string, options: BestdoriRequestOptions = {}): Promise<Uint8Array> {
    const url = this.resolveUrl(urlOrPath);
    const response = await this.fetchRaw(url, options);
    return response.bytes;
  }

  /** Fetch a UTF-8 text document (`.asset` scenario JSON, `.mtn`, …). */
  async fetchText(urlOrPath: string, options: BestdoriRequestOptions = {}): Promise<string> {
    const url = this.resolveUrl(urlOrPath);
    const response = await this.fetchRaw(url, options);
    return decodeUtf8(response.bytes);
  }

  /** Fetch a text asset from a pinned region/bundle (e.g. `buildData.asset`). */
  async fetchAssetText(
    region: RegionTag,
    bundlePath: string,
    fileName: string,
    options: BestdoriRequestOptions = {},
  ): Promise<string> {
    return this.fetchText(this.resolveAssetUrl(region, bundlePath, fileName), options);
  }

  /** Fetch `/api/explorer/{region}/assets/_info.json` (complete bundle index). */
  async fetchAssetInfo(
    region: RegionTag,
    options: BestdoriRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const url = this.resolveExplorerInfoUrl(region);
    const value = await this.fetchJson<unknown>(url, options);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new BestdoriJsonError(url, new Error('expected a JSON object from _info.json'));
    }
    return value as Record<string, unknown>;
  }

  /** Fetch a per-bundle explorer listing (`string[]` of exact file names). */
  async fetchExplorerList(
    region: RegionTag,
    bundlePath: string,
    options: BestdoriRequestOptions = {},
  ): Promise<string[]> {
    const url = this.resolveExplorerListUrl(region, bundlePath);
    const value = await this.fetchJson<unknown>(url, options);
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
      throw new BestdoriJsonError(url, new Error('expected a JSON array of file names'));
    }
    return value;
  }

  /**
   * Run `fetcher(region)` for each region in order and return the first success.
   *
   * Missing assets (404 / 403 / 410 / `200 text/html` SPA fallback) and
   * exhausted network retries move on to the next region. Caller aborts and an
   * open circuit breaker stop immediately.
   */
  async withRegionFallback<T>(
    fetcher: (region: RegionTag) => Promise<T>,
    options: RegionFallbackOptions = {},
  ): Promise<RegionFallbackResult<T>> {
    const regions = options.regions ?? this.regionFallback;
    const attempts: Array<{ region: RegionTag; error: unknown }> = [];
    for (const region of regions) {
      throwIfAborted(options.signal);
      try {
        const value = await fetcher(region);
        return { region, value };
      } catch (error) {
        if (isAbortError(error)) throw error;
        attempts.push({ region, error });
        if (error instanceof CircuitOpenError) throw error;
      }
    }
    throw new RegionFallbackError(attempts);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private throwIfCircuitOpen(): void {
    if (this.now() < this.circuitOpenUntil) {
      throw new CircuitOpenError(this.circuitOpenUntil);
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitBreakerFailures) {
      this.circuitOpenUntil = this.now() + this.circuitBreakerCooldownMs;
      this.consecutiveFailures = 0;
    }
  }

  private computeRetryDelay(attempt: number, retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
      return Math.min(this.retryMaxDelayMs, Math.max(0, Math.round(retryAfterMs)));
    }
    const exponential = this.retryBaseDelayMs * 2 ** attempt;
    const jitter = this.random() * this.retryJitterMs;
    return Math.min(this.retryMaxDelayMs, Math.round(exponential + jitter));
  }

  private async fetchRaw(url: string, options: BestdoriRequestOptions): Promise<RawResponse> {
    this.throwIfCircuitOpen();
    const maxRetries = Math.max(0, options.maxRetries ?? this.maxRetries);

    for (let attempt = 0; ; attempt += 1) {
      throwIfAborted(options.signal);
      const release = await this.semaphore.acquire(options.signal);
      const waitMs = this.bucket.take();
      let outcome: AttemptOutcome;
      try {
        if (waitMs > 0) await this.sleep(waitMs, options.signal);
        outcome = await this.performAttempt(url, options);
      } finally {
        release();
      }

      if (outcome.kind === 'response') {
        this.consecutiveFailures = 0;
        return outcome.response;
      }
      if (outcome.breaker) this.recordFailure();
      if (outcome.kind === 'fatal') throw outcome.error;
      if (attempt >= maxRetries) throw outcome.error;

      const delay = this.computeRetryDelay(attempt, outcome.retryAfterMs);
      await this.sleep(delay, options.signal);
    }
  }

  private async performAttempt(
    url: string,
    options: BestdoriRequestOptions,
  ): Promise<AttemptOutcome> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new BestdoriTimeoutError(url, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
    const signal = combineSignals([options.signal, timeoutController.signal]);

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'User-Agent': this.userAgent,
          Accept: '*/*',
          ...options.headers,
        },
        signal,
        redirect: 'follow',
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const contentType = (response.headers.get('content-type') ?? '').trim();

      if (!response.ok) {
        const retryAfterMs =
          parseRetryAfter(response.headers.get('retry-after'), this.now()) ?? undefined;
        const error = new BestdoriHttpError(
          `Bestdori HTTP ${response.status} ${response.statusText || ''} for ${url}`.trim(),
          { status: response.status, url, retryAfterMs },
        );
        if (response.status === 429 || response.status >= 500) {
          return { kind: 'retry', error, retryAfterMs, breaker: true };
        }
        return { kind: 'fatal', error, breaker: false };
      }

      assertNotSpaFallback(url, contentType, bytes);
      return {
        kind: 'response',
        response: {
          url,
          status: response.status,
          contentType,
          headers: response.headers,
          bytes,
        },
      };
    } catch (error) {
      if (error instanceof SpaFallbackError) {
        return { kind: 'fatal', error, breaker: false };
      }
      if (options.signal?.aborted) {
        throw abortErrorFromSignal(options.signal);
      }
      if (timeoutController.signal.aborted) {
        return {
          kind: 'retry',
          error: new BestdoriTimeoutError(url, timeoutMs),
          retryAfterMs: undefined,
          breaker: true,
        };
      }
      const normalized = error instanceof Error ? error : new Error(String(error));
      return { kind: 'retry', error: normalized, retryAfterMs: undefined, breaker: true };
    } finally {
      clearTimeout(timer);
    }
  }
}
