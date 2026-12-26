/**
 * BandoriTheater REST + SSE HTTP server (`/api/v1/*`).
 *
 * Default bind: `127.0.0.1:9882` (never collides with MSST / OurNotes on 9881).
 *
 * - Bearer auth (`Authorization: Bearer <key>`, SHA-256 + `timingSafeEqual`)
 *   is enforced when `server.apiKey` / `BANDORI_API_KEY` is set. `GET
 *   /api/v1/health` stays open but returns a redacted snapshot for
 *   unauthenticated callers while a key is configured.
 * - Mutating generate/export routes share a `10 req / 60 s` sliding-window
 *   rate limiter (`429 rate_limited` + `Retry-After`, distinct from `429
 *   queue_full`).
 * - Every handler is dependency-injected through `HostApiServices`, so this
 *   module has **no** import-time dependency on `src/host/{rag,ai,export}`.
 * - Static renderer files, `/cache/assets/*` and `/api/v1/download/:filename`
 *   are served through realpath-contained traversal guards.
 * - `/bridge/rs-stream` (and `/bridge/ws`) WebSocket upgrades are guarded by
 *   the per-boot bridge token (`x-bandori-bridge-token` or `?token=`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ZodError } from 'zod';

import {
  API_BASE_PATH,
  API_ERROR_CODES,
  API_ROUTES,
  CleanupRequestSchema,
  ExportRequestSchema,
  StoryExportGbpRequestSchema,
  StoryGenerateRequestSchema,
  StoryImportGbpRequestSchema,
  StoryReviseRequestSchema,
  StoryValidateRequestSchema,
  type ApiError,
  type ApiErrorCode,
  type CleanupResponse,
  type CleanupStats,
  type Diagnostic,
  type ExportAcceptedResponse,
  type ExportRequest,
  type FilesListResponse,
  type HealthResponse,
  type JobCancelResponse,
  type JobListResponse,
  type JobStatus,
  type JobStatusDto,
  type OutputFile,
  type SseEventName,
  type StoryExportGbpRequest,
  type StoryExportGbpResponse,
  type StoryGenerateRequest,
  type StoryGenerateResponse,
  type StoryImportGbpRequest,
  type StoryImportGbpResponse,
  type StoryReviseRequest,
  type StoryReviseResponse,
  type StoryValidateRequest,
  type StoryValidateResponse,
} from '../../common/apiSchema.js';
import type {
  BackgroundCatalogEntry,
  BandCatalogEntry,
  BgmCatalogEntry,
  CatalogSummary,
  CharacterCatalogEntry,
  ModelManifestEntry,
  OutfitCatalogEntry,
  SeCatalogEntry,
} from '../../common/assetSchema.js';
import {
  BRIDGE_RS_STREAM_PATH,
  BRIDGE_TOKEN_HEADER,
  BRIDGE_TOKEN_QUERY_PARAM,
  BRIDGE_WS_PATH,
} from '../../common/bridgeProtocol.js';
import { DEFAULT_CONFIG, type BandoriConfig } from '../../common/configSchema.js';
import { isPathInside, isSafeId, isSafeRelativePath, toPosixPath } from '../../common/pathUtils.js';
import { StoryScriptSchema, type StoryScript } from '../../common/storySchema.js';
import {
  applySseHeaders,
  createSseHub,
  parseLastEventId,
  type SseHub,
  type SseSink,
} from './sse.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const HOST_API_VERSION = '0.1.0';
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_DEFAULT = DEFAULT_CONFIG.server.rateLimitMax;
export const DEFAULT_BODY_LIMIT = '8mb';
export const DEFAULT_MAX_QUEUED_EXPORTS = 64;
export const DEFAULT_MAX_JOB_RECORDS = 256;
export const BRIDGE_TOKEN_HEX_LENGTH = 64;
export const BRIDGE_DEFAULT_PATHS: readonly string[] = [BRIDGE_RS_STREAM_PATH, BRIDGE_WS_PATH];

// eslint-disable-next-line no-control-regex -- reject ASCII control characters in path segments
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/;
const ACTIVE_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'preparing',
  'rendering',
  'encoding',
]);
const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'completed',
  'failed',
  'cancelled',
]);

// ---------------------------------------------------------------------------
// Errors & small helpers
// ---------------------------------------------------------------------------

/** An error that maps directly onto an `ApiError` JSON response. */
export class ApiHttpError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryAfterSec: number | undefined;
  readonly details: readonly Diagnostic[] | undefined;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    extra: { retryAfterSec?: number; details?: readonly Diagnostic[] } = {},
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = extra.retryAfterSec;
    this.details = extra.details;
  }
}

/** Raised when `POST /api/v1/catalog/refresh` races an in-flight refresh. */
export class CatalogRefreshBusyError extends Error {
  constructor(message = 'A catalog refresh is already in progress') {
    super(message);
    this.name = 'CatalogRefreshBusyError';
  }
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

export function isActiveJobStatus(status: JobStatus): boolean {
  return ACTIVE_JOB_STATUSES.has(status);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): ApiErrorCode {
  if (error instanceof ApiHttpError) return error.code;
  const raw = (error as { code?: unknown } | null)?.code;
  if (typeof raw === 'string' && (API_ERROR_CODES as readonly string[]).includes(raw)) {
    return raw as ApiErrorCode;
  }
  if (error instanceof Error && error.name === 'ExportUnavailableError') return 'missing_sdk';
  return 'internal_error';
}

function isCancellationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'RenderJobCancelledError' || error.name === 'AbortError')
  );
}

/** 32 random bytes → 64 lowercase hex characters (per-boot bridge token). */
export function generateBridgeToken(): string {
  return randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// Bearer auth (SHA-256 + timingSafeEqual)
// ---------------------------------------------------------------------------

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Constant-time comparison of two tokens (both sides hashed to 32 bytes). */
export function tokensMatch(expected: string, provided: string): boolean {
  if (expected.length === 0 || provided.length === 0) return false;
  return timingSafeEqual(hashToken(expected), hashToken(provided));
}

/** `Authorization: Bearer <token>` → token, else `null`. */
export function extractBearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  const token = match?.[1];
  return token === undefined || token === '' ? null : token;
}

// ---------------------------------------------------------------------------
// Sliding-window rate limiter
// ---------------------------------------------------------------------------

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export interface RateLimiterOptions {
  /** Max requests per window (`server.rateLimitMax`, default 10). */
  readonly max: number;
  /** Window length in ms (default 60 000). */
  readonly windowMs?: number;
  readonly now?: () => number;
}

/** Per-key sliding-window limiter (`10 req / 60 s` by default). */
export class SlidingWindowRateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(options: RateLimiterOptions) {
    this.max = Math.max(1, Math.floor(options.max));
    this.windowMs = Math.max(1, options.windowMs ?? RATE_LIMIT_WINDOW_MS);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.hits.size;
  }

  check(key: string): RateLimitResult {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);

    if (timestamps.length >= this.max) {
      this.hits.set(key, timestamps);
      const oldest = timestamps[0] ?? now;
      const retryAfterMs = Math.max(0, oldest + this.windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    timestamps.push(now);
    this.hits.set(key, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, this.max - timestamps.length),
      retryAfterSec: 0,
    };
  }

  reset(key?: string): void {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Service contracts (dependency-injected — no sibling-worker imports)
// ---------------------------------------------------------------------------

export interface CatalogQuery {
  readonly [key: string]: string | undefined;
}

/** Everything `GET /api/v1/catalog/*` needs. */
export interface CatalogService {
  summary(): Promise<CatalogSummary> | CatalogSummary;
  bands(): Promise<BandCatalogEntry[]> | BandCatalogEntry[];
  characters(query?: CatalogQuery): Promise<CharacterCatalogEntry[]> | CharacterCatalogEntry[];
  outfits(query?: CatalogQuery): Promise<OutfitCatalogEntry[]> | OutfitCatalogEntry[];
  backgrounds(query?: CatalogQuery): Promise<BackgroundCatalogEntry[]> | BackgroundCatalogEntry[];
  bgm(query?: CatalogQuery): Promise<BgmCatalogEntry[]> | BgmCatalogEntry[];
  se(query?: CatalogQuery): Promise<SeCatalogEntry[]> | SeCatalogEntry[];
  model(bundleKey: string): Promise<ModelManifestEntry | null> | ModelManifestEntry | null;
  refresh(): Promise<{ started: boolean; lastSyncedAt: string | null }>;
}

export interface StoryRequestContext {
  /** Aborts when the HTTP client disconnects before the response completes. */
  readonly signal?: AbortSignal;
}

/** Story endpoints (`generate` / `revise` / `validate` / `import-gbp` / `export-gbp`). */
export interface StoryService {
  generate?(
    request: StoryGenerateRequest,
    context?: StoryRequestContext,
  ): Promise<StoryGenerateResponse>;
  revise?(request: StoryReviseRequest, context?: StoryRequestContext): Promise<StoryReviseResponse>;
  validate?(request: StoryValidateRequest): Promise<StoryValidateResponse>;
  importGbp?(request: StoryImportGbpRequest): Promise<StoryImportGbpResponse>;
  exportGbp?(request: StoryExportGbpRequest): Promise<StoryExportGbpResponse>;
  get?(id: string): Promise<StoryScript | null>;
}

export interface JobSubmission {
  readonly jobId: string;
  readonly queuePosition?: number;
}

export interface JobCancelResult {
  readonly cancelled: boolean;
  readonly status: JobStatus;
}

export interface JobCounts {
  readonly activeCount: number;
  readonly queuedCount: number;
}

/** Export job lifecycle (`POST /api/v1/export` → `/api/v1/jobs/*`). */
export interface JobService {
  submit(request: ExportRequest): Promise<JobSubmission>;
  list(): Promise<JobStatusDto[]> | JobStatusDto[];
  get(jobId: string): Promise<JobStatusDto | null> | JobStatusDto | null;
  /** `null` when the job id is unknown. */
  cancel(jobId: string, reason?: string): Promise<JobCancelResult | null> | JobCancelResult | null;
  counts?(): Promise<JobCounts> | JobCounts;
}

export type HealthProvider = () => Promise<HealthResponse> | HealthResponse;

export interface HostApiServices {
  readonly health: HealthProvider;
  readonly catalog: CatalogService;
  readonly story?: StoryService;
  readonly jobs?: JobService;
}

export interface ApiLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

// ---------------------------------------------------------------------------
// In-memory catalog service
// ---------------------------------------------------------------------------

export interface CatalogData {
  readonly bands: readonly BandCatalogEntry[];
  readonly characters: readonly CharacterCatalogEntry[];
  readonly outfits: readonly OutfitCatalogEntry[];
  readonly backgrounds: readonly BackgroundCatalogEntry[];
  readonly bgm: readonly BgmCatalogEntry[];
  readonly se: readonly SeCatalogEntry[];
  readonly summary: CatalogSummary;
}

export interface CatalogServiceOptions {
  readonly load: () => Promise<CatalogData>;
  /** Rebuild hook for `POST /api/v1/catalog/refresh` (defaults to `load`). */
  readonly refresh?: () => Promise<CatalogData>;
  readonly loadModel?: (bundleKey: string) => Promise<ModelManifestEntry | null>;
}

function queryText(query: CatalogQuery | undefined, key: string): string | null {
  const raw = query?.[key]?.trim();
  return raw === undefined || raw === '' ? null : raw;
}

function queryNumber(query: CatalogQuery | undefined, key: string): number | null {
  const raw = queryText(query, key);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function includesText(value: string | undefined, needle: string): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(needle.toLowerCase());
}

function localizedIncludes(
  text:
    | { readonly jp?: string; readonly cn?: string; readonly tw?: string; readonly en?: string }
    | undefined,
  needle: string,
): boolean {
  if (text === undefined) return false;
  return [text.jp, text.cn, text.tw, text.en].some((part) => includesText(part, needle));
}

export function filterCharacters(
  entries: readonly CharacterCatalogEntry[],
  query: CatalogQuery = {},
): CharacterCatalogEntry[] {
  const bandId = queryNumber(query, 'bandId');
  const q = queryText(query, 'q');
  return entries.filter((entry) => {
    if (bandId !== null && entry.bandId !== bandId) return false;
    if (q !== null && !localizedIncludes(entry.name, q) && !includesText(entry.name.displayCn, q)) {
      return false;
    }
    return true;
  });
}

export function filterOutfits(
  entries: readonly OutfitCatalogEntry[],
  query: CatalogQuery = {},
): OutfitCatalogEntry[] {
  const characterId = queryNumber(query, 'characterId');
  const category = queryText(query, 'category');
  return entries.filter((entry) => {
    if (characterId !== null && entry.characterId !== characterId) return false;
    if (category !== null && entry.category !== category) return false;
    return true;
  });
}

export function filterBackgrounds(
  entries: readonly BackgroundCatalogEntry[],
  query: CatalogQuery = {},
): BackgroundCatalogEntry[] {
  const timeOfDay = queryText(query, 'timeOfDay');
  const mood = queryText(query, 'mood');
  const q = queryText(query, 'q');
  return entries.filter((entry) => {
    if (timeOfDay !== null && entry.timeOfDay !== timeOfDay) return false;
    if (mood !== null && !entry.moodTags.some((tag) => includesText(tag, mood))) return false;
    if (
      q !== null &&
      !includesText(entry.labelCn, q) &&
      !includesText(entry.bgId, q) &&
      !includesText(entry.locationGroup, q)
    ) {
      return false;
    }
    return true;
  });
}

export function filterBgm(
  entries: readonly BgmCatalogEntry[],
  query: CatalogQuery = {},
): BgmCatalogEntry[] {
  const kind = queryText(query, 'kind');
  const mood = queryText(query, 'mood');
  const bandId = queryNumber(query, 'bandId');
  return entries.filter((entry) => {
    if (kind !== null && entry.kind !== kind) return false;
    if (bandId !== null && entry.bandId !== bandId) return false;
    if (mood !== null && !entry.moodTags.some((tag) => includesText(tag, mood))) return false;
    return true;
  });
}

export function filterSe(
  entries: readonly SeCatalogEntry[],
  query: CatalogQuery = {},
): SeCatalogEntry[] {
  const category = queryText(query, 'category');
  const q = queryText(query, 'q');
  return entries.filter((entry) => {
    if (category !== null && entry.category !== category) return false;
    if (
      q !== null &&
      !includesText(entry.descriptionCn, q) &&
      !includesText(entry.id, q) &&
      !includesText(entry.seName, q)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Build a `CatalogService` over an async catalog loader (single-flight
 * refresh; a concurrent `refresh()` throws `CatalogRefreshBusyError` → 409).
 */
export function createCatalogService(options: CatalogServiceOptions): CatalogService {
  let cached: CatalogData | null = null;
  let inFlight: Promise<CatalogData> | null = null;
  let refreshInFlight: Promise<{ started: boolean; lastSyncedAt: string | null }> | null = null;

  const getCatalog = async (): Promise<CatalogData> => {
    if (cached !== null) return cached;
    if (inFlight === null) {
      inFlight = options
        .load()
        .then((data) => {
          cached = data;
          return data;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  return {
    async summary() {
      return (await getCatalog()).summary;
    },
    async bands() {
      return [...(await getCatalog()).bands];
    },
    async characters(query = {}) {
      return filterCharacters((await getCatalog()).characters, query);
    },
    async outfits(query = {}) {
      return filterOutfits((await getCatalog()).outfits, query);
    },
    async backgrounds(query = {}) {
      return filterBackgrounds((await getCatalog()).backgrounds, query);
    },
    async bgm(query = {}) {
      return filterBgm((await getCatalog()).bgm, query);
    },
    async se(query = {}) {
      return filterSe((await getCatalog()).se, query);
    },
    async model(bundleKey) {
      if (!isSafeId(bundleKey)) return null;
      if (options.loadModel === undefined) return null;
      return options.loadModel(bundleKey);
    },
    async refresh() {
      if (refreshInFlight !== null) throw new CatalogRefreshBusyError();
      const rebuild = options.refresh ?? options.load;
      refreshInFlight = (async () => {
        const data = await rebuild();
        cached = data;
        return { started: true, lastSyncedAt: data.summary.lastSyncedAt };
      })().finally(() => {
        refreshInFlight = null;
      });
      return refreshInFlight;
    },
  };
}

// ---------------------------------------------------------------------------
// Export job manager (RenderPool-backed, SSE-publishing)
// ---------------------------------------------------------------------------

export interface RenderJobContextLike {
  readonly jobId: string;
  readonly workerId: string;
  readonly signal: AbortSignal;
}

export interface RenderJobLike<T> {
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly execute: (context: RenderJobContextLike) => Promise<T>;
}

/** Structural subset of `RenderPool` the job manager needs (fakeable). */
export interface RenderPoolLike {
  submit<T>(job: RenderJobLike<T>): Promise<T>;
  cancel(jobId: string, reason?: string): boolean;
  readonly stats: {
    readonly concurrency: number;
    readonly activeJobs: number;
    readonly queuedJobs: number;
  };
}

export type ExportProgressEvent =
  | { readonly type: 'phase'; readonly phase: string; readonly message?: string }
  | {
      readonly type: 'progress';
      readonly progress?: number;
      readonly frame?: number;
      readonly totalFrames?: number;
      readonly fps?: number;
    }
  | { readonly type: 'warning'; readonly message: string; readonly code?: string };

export interface ExportExecutorContext {
  readonly jobId: string;
  readonly signal: AbortSignal;
  /** Report phase / progress / warning events; they become SSE frames. */
  readonly report: (event: ExportProgressEvent) => void;
}

export interface ExportExecutorResult {
  readonly outputFile: string;
  readonly totalFrames?: number;
  readonly diagnosticsUrl?: string;
}

export type ExportExecutor = (
  request: ExportRequest,
  context: ExportExecutorContext,
) => Promise<ExportExecutorResult>;

export interface ExportJobServiceOptions {
  readonly pool: RenderPoolLike;
  readonly sse: SseHub;
  readonly execute: ExportExecutor;
  readonly now?: () => number;
  readonly makeJobId?: () => string;
  readonly maxQueued?: number;
  readonly maxRecords?: number;
  readonly isDraining?: () => boolean;
  /** Prefix used to build `downloadUrl` (default `/api/v1/download/`). */
  readonly downloadPrefix?: string;
}

interface JobRecord {
  readonly jobId: string;
  readonly createdAtMs: number;
  readonly request: ExportRequest;
  readonly abort: AbortController;
  status: JobStatus;
  phase: string;
  progress: number;
  frame: number;
  totalFrames: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  error: string | null;
  outputFile: string | null;
  downloadUrl: string | null;
  diagnosticsUrl: string | null;
  cancelRequested: boolean;
  cancelReason: string | null;
}

/**
 * In-process export job registry: submits to a `RenderPoolLike`, maps its
 * lifecycle onto `JobStatusDto` and publishes `queued` / `phase` / `progress` /
 * `warning` / `completed` / `failed` / `cancelled` SSE events.
 */
export class ExportJobManager implements JobService {
  private readonly pool: RenderPoolLike;
  private readonly sse: SseHub;
  private readonly execute: ExportExecutor;
  private readonly now: () => number;
  private readonly makeJobId: (() => string) | undefined;
  private readonly maxQueued: number;
  private readonly maxRecords: number;
  private readonly isDraining: (() => boolean) | undefined;
  private readonly downloadPrefix: string;
  private readonly records = new Map<string, JobRecord>();
  private seq = 0;

  constructor(options: ExportJobServiceOptions) {
    this.pool = options.pool;
    this.sse = options.sse;
    this.execute = options.execute;
    this.now = options.now ?? (() => Date.now());
    this.makeJobId = options.makeJobId;
    this.maxQueued = Math.max(1, options.maxQueued ?? DEFAULT_MAX_QUEUED_EXPORTS);
    this.maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_MAX_JOB_RECORDS);
    this.isDraining = options.isDraining;
    this.downloadPrefix =
      options.downloadPrefix ?? `${API_ROUTES.download.replace(':filename', '')}`;
  }

  get jobCount(): number {
    return this.records.size;
  }

  async submit(request: ExportRequest): Promise<JobSubmission> {
    if (this.isDraining?.() === true) {
      throw new ApiHttpError(
        503,
        'draining',
        'Server is draining; retry after active exports finish',
      );
    }
    const queuedBefore = this.countQueued();
    if (queuedBefore >= this.maxQueued) {
      throw new ApiHttpError(
        429,
        'queue_full',
        `Export queue is full (${this.maxQueued} queued jobs)`,
      );
    }

    const jobId = this.nextJobId();
    const record: JobRecord = {
      jobId,
      createdAtMs: this.now(),
      request,
      abort: new AbortController(),
      status: 'queued',
      phase: 'queued',
      progress: 0,
      frame: 0,
      totalFrames: 0,
      startedAtMs: null,
      finishedAtMs: null,
      error: null,
      outputFile: null,
      downloadUrl: null,
      diagnosticsUrl: null,
      cancelRequested: false,
      cancelReason: null,
    };
    this.records.set(jobId, record);
    this.prune();

    this.sse.publish(jobId, 'queued', { jobId, queuePosition: queuedBefore, totalFrames: 0 });
    this.dispatch(record);
    return { jobId, queuePosition: queuedBefore };
  }

  list(): JobStatusDto[] {
    let queuedIndex = 0;
    const jobs: JobStatusDto[] = [];
    for (const record of this.records.values()) {
      if (record.status === 'queued') {
        jobs.push(this.toDto(record, queuedIndex));
        queuedIndex += 1;
      } else {
        jobs.push(this.toDto(record, null));
      }
    }
    return jobs;
  }

  get(jobId: string): JobStatusDto | null {
    const record = this.records.get(jobId);
    if (record === undefined) return null;
    let queuedIndex: number | null = null;
    if (record.status === 'queued') {
      queuedIndex = 0;
      for (const other of this.records.values()) {
        if (other === record) break;
        if (other.status === 'queued') queuedIndex += 1;
      }
    }
    return this.toDto(record, queuedIndex);
  }

  counts(): JobCounts {
    let activeCount = 0;
    let queuedCount = 0;
    for (const record of this.records.values()) {
      if (record.status === 'queued') queuedCount += 1;
      else if (isActiveJobStatus(record.status)) activeCount += 1;
    }
    return { activeCount, queuedCount };
  }

  async cancel(jobId: string, reason = 'cancelled'): Promise<JobCancelResult | null> {
    const record = this.records.get(jobId);
    if (record === undefined) return null;
    if (isTerminalJobStatus(record.status)) return { cancelled: false, status: record.status };

    record.cancelRequested = true;
    record.cancelReason = reason;
    this.pool.cancel(jobId, reason);
    if (!record.abort.signal.aborted) {
      record.abort.abort(new Error(`Export job ${jobId} cancelled: ${reason}`));
    }

    // A queued job never started executing: settle it synchronously so the
    // cancel response is deterministic. Active jobs settle when the executor's
    // abort rejection reaches `fail()`.
    if (record.status === 'queued') {
      this.markCancelled(record, reason);
      return { cancelled: true, status: 'cancelled' };
    }
    return { cancelled: true, status: record.status };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private dispatch(record: JobRecord): void {
    let promise: Promise<ExportExecutorResult>;
    try {
      promise = this.pool.submit<ExportExecutorResult>({
        id: record.jobId,
        signal: record.abort.signal,
        execute: async (context) => {
          this.beginExecution(record);
          return this.execute(record.request, {
            jobId: record.jobId,
            signal: context.signal,
            report: (event) => this.applyProgress(record, event),
          });
        },
      });
    } catch (error) {
      this.fail(record, error);
      return;
    }
    promise.then(
      (result) => this.complete(record, result),
      (error: unknown) => this.fail(record, error),
    );
  }

  private beginExecution(record: JobRecord): void {
    if (isTerminalJobStatus(record.status)) return;
    if (record.startedAtMs === null) record.startedAtMs = this.now();
    record.status = 'preparing';
    record.phase = 'preparing';
    this.sse.publish(record.jobId, 'phase', { jobId: record.jobId, phase: 'preparing' });
  }

  private applyProgress(record: JobRecord, event: ExportProgressEvent): void {
    if (isTerminalJobStatus(record.status)) return;
    const jobId = record.jobId;

    if (event.type === 'phase') {
      if (record.startedAtMs === null) record.startedAtMs = this.now();
      record.phase = event.phase;
      if (
        event.phase === 'preparing' ||
        event.phase === 'rendering' ||
        event.phase === 'encoding'
      ) {
        record.status = event.phase;
      }
      this.sse.publish(jobId, 'phase', {
        jobId,
        phase: event.phase,
        ...(event.message === undefined ? {} : { message: event.message }),
      });
      return;
    }

    if (event.type === 'progress') {
      if (record.startedAtMs === null) record.startedAtMs = this.now();
      if (record.status === 'queued' || record.status === 'preparing') record.status = 'rendering';
      if (event.totalFrames !== undefined && Number.isFinite(event.totalFrames)) {
        record.totalFrames = Math.max(0, Math.trunc(event.totalFrames));
      }
      if (event.frame !== undefined && Number.isFinite(event.frame)) {
        record.frame = Math.max(0, Math.trunc(event.frame));
      }
      const derived = record.totalFrames > 0 ? record.frame / record.totalFrames : record.progress;
      record.progress = Math.max(record.progress, clamp01(event.progress ?? derived));
      this.sse.publish(jobId, 'progress', {
        jobId,
        progress: record.progress,
        frame: record.frame,
        totalFrames: record.totalFrames,
        elapsedSec: this.elapsedSec(record),
        ...(event.fps === undefined ? {} : { fps: event.fps }),
      });
      return;
    }

    this.sse.publish(jobId, 'warning', {
      jobId,
      message: event.message,
      ...(event.code === undefined ? {} : { code: event.code }),
    });
  }

  private complete(record: JobRecord, result: ExportExecutorResult): void {
    if (isTerminalJobStatus(record.status)) return;
    const now = this.now();
    if (record.startedAtMs === null) record.startedAtMs = now;
    record.finishedAtMs = now;
    record.status = 'completed';
    record.phase = 'completed';
    record.progress = 1;
    if (result.totalFrames !== undefined && Number.isFinite(result.totalFrames)) {
      record.totalFrames = Math.max(0, Math.trunc(result.totalFrames));
    }
    if (record.totalFrames > 0) record.frame = record.totalFrames;
    record.outputFile = result.outputFile;
    const baseName = path.posix.basename(toPosixPath(result.outputFile));
    record.downloadUrl = `${this.downloadPrefix}${encodeURIComponent(baseName)}`;
    record.diagnosticsUrl = result.diagnosticsUrl ?? null;

    this.sse.publish(record.jobId, 'completed', {
      jobId: record.jobId,
      outputFile: record.outputFile,
      downloadUrl: record.downloadUrl,
      elapsedSec: this.elapsedSec(record),
      totalFrames: record.totalFrames,
      ...(record.diagnosticsUrl === null ? {} : { diagnosticsUrl: record.diagnosticsUrl }),
    });
  }

  private fail(record: JobRecord, error: unknown): void {
    if (isTerminalJobStatus(record.status)) return;
    const now = this.now();
    if (record.startedAtMs === null) record.startedAtMs = now;
    record.finishedAtMs = now;

    if (record.cancelRequested || isCancellationError(error)) {
      this.markCancelled(record, record.cancelReason ?? 'cancelled');
      return;
    }

    record.status = 'failed';
    record.phase = 'failed';
    record.error = describeError(error);
    this.sse.publish(record.jobId, 'failed', {
      jobId: record.jobId,
      error: record.error,
      code: errorCodeOf(error),
    });
  }

  private markCancelled(record: JobRecord, reason: string): void {
    if (isTerminalJobStatus(record.status)) return;
    const now = this.now();
    if (record.startedAtMs === null) record.startedAtMs = now;
    record.status = 'cancelled';
    record.phase = 'cancelled';
    record.finishedAtMs = now;
    this.sse.publish(record.jobId, 'cancelled', { jobId: record.jobId, reason });
  }

  private elapsedSec(record: JobRecord): number {
    const start = record.startedAtMs ?? record.createdAtMs;
    const end = record.finishedAtMs ?? this.now();
    return Math.max(0, Math.round(((end - start) / 1000) * 1000) / 1000);
  }

  private toDto(record: JobRecord, queuedIndex: number | null): JobStatusDto {
    return {
      jobId: record.jobId,
      status: record.status,
      phase: record.phase,
      progress: clamp01(record.progress),
      frame: record.frame,
      totalFrames: record.totalFrames,
      ...(record.status === 'queued' && queuedIndex !== null ? { queuePosition: queuedIndex } : {}),
      elapsedSec: this.elapsedSec(record),
      ...(record.error === null ? {} : { error: record.error }),
      ...(record.outputFile === null ? {} : { outputFile: record.outputFile }),
      ...(record.downloadUrl === null ? {} : { downloadUrl: record.downloadUrl }),
      ...(record.diagnosticsUrl === null ? {} : { diagnosticsUrl: record.diagnosticsUrl }),
    };
  }

  private countQueued(): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.status === 'queued') count += 1;
    }
    return count;
  }

  private nextJobId(): string {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      this.seq += 1;
      const candidate =
        this.makeJobId !== undefined
          ? this.makeJobId()
          : `job-${this.now().toString(36)}-${this.seq.toString(36)}`;
      if (!this.records.has(candidate)) return candidate;
    }
    return `job-${this.now().toString(36)}-${this.seq.toString(36)}`;
  }

  private prune(): void {
    if (this.records.size <= this.maxRecords) return;
    for (const [jobId, record] of [...this.records]) {
      if (this.records.size <= this.maxRecords) break;
      if (isTerminalJobStatus(record.status)) this.records.delete(jobId);
    }
  }
}

export function createExportJobService(options: ExportJobServiceOptions): ExportJobManager {
  return new ExportJobManager(options);
}

// ---------------------------------------------------------------------------
// Story validation fallback (Zod only — the host injects the linter)
// ---------------------------------------------------------------------------

function zodDiagnostics(error: ZodError): Diagnostic[] {
  return error.issues.map((issue) => ({
    severity: 'ERROR' as const,
    code: `ZOD_${String(issue.code).toUpperCase()}`,
    message: issue.message,
    ...(issue.path.length > 0 ? { field: issue.path.map((part) => String(part)).join('.') } : {}),
  }));
}

/** Validate a story with the locked `StoryScriptSchema` (no linter required). */
export function validateStoryWithZod(story: unknown): StoryValidateResponse {
  const parsed = StoryScriptSchema.safeParse(story);
  if (parsed.success) return { valid: true, diagnostics: [] };
  return { valid: false, diagnostics: zodDiagnostics(parsed.error) };
}

// ---------------------------------------------------------------------------
// Health redaction
// ---------------------------------------------------------------------------

/**
 * Health snapshot for unauthenticated callers while an API key is configured:
 * schema-valid, but no model id / version / cache paths.
 */
export function redactHealth(health: HealthResponse): HealthResponse {
  return {
    ...health,
    authenticated: false,
    rustExporter: { available: health.rustExporter.available, mode: health.rustExporter.mode },
    assets: {
      catalogReady: health.assets.catalogReady,
      cacheDir: '',
      lastSyncedAt: null,
      cubism2SdkPresent: false,
      fontPresent: false,
    },
    llm: { configured: health.llm.configured },
  };
}

// ---------------------------------------------------------------------------
// Safe file serving (pathSafety traversal guards)
// ---------------------------------------------------------------------------

function isSafeSegment(segment: string): boolean {
  if (segment.length === 0 || segment === '.' || segment === '..') return false;
  if (CONTROL_CHARACTER_RE.test(segment)) return false;
  if (segment.includes(':') || segment.includes('\\')) return false;
  return true;
}

/** True when `relativePath` is a relative POSIX path whose segments are safe. */
export function isSafeRelativePosixPath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath);
  if (!isSafeRelativePath(normalized)) return false;
  return normalized.split('/').every(isSafeSegment);
}

/**
 * Resolve `relativePath` beneath `rootDir` and prove containment with
 * `realpath` on both sides (symlink escapes are rejected). Returns the
 * canonical absolute path, or `null` when the path is unsafe or missing.
 */
export async function resolveContainedFile(
  rootDir: string,
  relativePath: string,
): Promise<string | null> {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return null;
  if (!isSafeRelativePosixPath(relativePath)) return null;

  const normalized = toPosixPath(relativePath);
  const root = path.resolve(rootDir);
  const candidate = path.resolve(root, ...normalized.split('/'));
  if (!isPathInside(toPosixPath(root), toPosixPath(candidate))) return null;

  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = await fs.realpath(root);
    realCandidate = await fs.realpath(candidate);
  } catch {
    return null;
  }
  if (!isPathInside(toPosixPath(realRoot), toPosixPath(realCandidate))) return null;

  try {
    const stats = await fs.stat(realCandidate);
    if (!stats.isFile()) return null;
  } catch {
    return null;
  }
  return realCandidate;
}

// ---------------------------------------------------------------------------
// HTTP response helpers
// ---------------------------------------------------------------------------

export function sendError(
  res: Response,
  status: number,
  code: ApiErrorCode,
  error: string,
  extra: { retryAfterSec?: number; details?: readonly Diagnostic[] } = {},
): void {
  const body: ApiError = {
    error,
    code,
    ...(extra.retryAfterSec === undefined ? {} : { retryAfterSec: extra.retryAfterSec }),
    ...(extra.details === undefined ? {} : { details: [...extra.details] }),
  };
  res.status(status).json(body);
}

function sendValidationError(res: Response, error: ZodError): void {
  sendError(res, 400, 'invalid_request', 'Request validation failed', {
    details: zodDiagnostics(error),
  });
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string): void {
  const response = `HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
  try {
    socket.end(response);
  } catch {
    socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// Server options & handle
// ---------------------------------------------------------------------------

export interface HostApiServerOptions {
  readonly config: BandoriConfig;
  readonly services: HostApiServices;
  /** Shared SSE hub (the host's job manager publishes into it). */
  readonly sse?: SseHub;
  readonly version?: string;
  /** Renderer build directory (default `<cwd>/dist/renderer`); `null` disables. */
  readonly rendererDir?: string | null;
  /** Asset cache root (default `<cwd>/<assets.cacheDir>`); `/cache/assets` serves `<cacheDir>/assets`. */
  readonly cacheDir?: string | null;
  /** Output directory served by `/api/v1/download/:filename` (default `<cwd>/<export.outputDir>`). */
  readonly outputDir?: string | null;
  /** Per-boot bridge token; `null`/empty disables the WS upgrade hook. */
  readonly bridgeToken?: string | null;
  readonly bridgePaths?: readonly string[];
  readonly onBridgeConnection?: (socket: WebSocket, request: IncomingMessage) => void;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly logger?: ApiLogger;
  readonly bodyLimit?: string;
}

export interface HostApiListenInfo {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface HostApiServer {
  readonly app: Express;
  readonly sse: SseHub;
  readonly draining: boolean;
  readonly url: string | null;
  listen(port?: number, host?: string): Promise<HostApiListenInfo>;
  close(): Promise<void>;
  /** Stop accepting new exports/generations (`503 draining`). */
  beginDrain(): void;
  /** `http.Server` `upgrade` hook for `/bridge/rs-stream`. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}

function collectQuery(req: Request): CatalogQuery {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.query)) {
    if (typeof value === 'string' && value.trim() !== '') query[key] = value.trim();
    else if (Array.isArray(value)) {
      const first = value[0];
      if (typeof first === 'string' && first.trim() !== '') query[key] = first.trim();
    }
  }
  return query;
}

function paramString(req: Request, key: string): string {
  const value = req.params[key];
  return typeof value === 'string' ? value : '';
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Create the Express app + HTTP/WS lifecycle for the BandoriTheater host API.
 * Nothing is bound until `listen()` is called (tests use port `0`).
 */
export function createHostApiServer(options: HostApiServerOptions): HostApiServer {
  const { config, services } = options;
  const sse = options.sse ?? createSseHub({ heartbeatMs: options.heartbeatMs });
  const now = options.now ?? (() => Date.now());
  const version = options.version ?? HOST_API_VERSION;
  const logger = options.logger;
  const apiKey = config.server.apiKey.trim();
  const authRequired = apiKey !== '';
  const rateLimiter = new SlidingWindowRateLimiter({
    max: config.server.rateLimitMax,
    windowMs: RATE_LIMIT_WINDOW_MS,
    now,
  });

  const rendererDir =
    options.rendererDir === null
      ? null
      : (options.rendererDir ?? path.resolve(process.cwd(), 'dist', 'renderer'));
  const cacheRoot =
    options.cacheDir === null
      ? null
      : (options.cacheDir ?? path.resolve(process.cwd(), config.assets.cacheDir));
  const assetsCacheDir = cacheRoot === null ? null : path.join(cacheRoot, 'assets');
  const outputDir =
    options.outputDir === null
      ? null
      : (options.outputDir ?? path.resolve(process.cwd(), config.export.outputDir));

  const bridgeToken = (options.bridgeToken ?? '').trim();
  const bridgePaths = new Set(options.bridgePaths ?? BRIDGE_DEFAULT_PATHS);
  const wss = new WebSocketServer({ noServer: true });
  const bridgeSockets = new Set<WebSocket>();

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    bridgeSockets.add(socket);
    const drop = (): void => {
      bridgeSockets.delete(socket);
    };
    socket.on('close', drop);
    socket.on('error', drop);
    options.onBridgeConnection?.(socket, request);
  });

  let draining = false;
  let httpServer: Server | null = null;
  let currentUrl: string | null = null;

  const app = express();
  app.disable('x-powered-by');

  // ---- CORS ---------------------------------------------------------------
  const corsOrigins = config.server.corsOrigins.map((origin) => origin.trim()).filter(Boolean);
  const allowAllOrigins = corsOrigins.includes('*');
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (
      corsOrigins.length > 0 &&
      typeof origin === 'string' &&
      (allowAllOrigins || corsOrigins.includes(origin))
    ) {
      res.setHeader('Access-Control-Allow-Origin', allowAllOrigins ? '*' : origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, last-event-id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS' && corsOrigins.length > 0) {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.use(express.json({ limit: options.bodyLimit ?? DEFAULT_BODY_LIMIT }));

  // ---- Safe static serving (open on loopback; never escapes its root) -----
  const safeStatic = (prefix: string, rootDir: string | null, spaFallback: boolean): void => {
    if (rootDir === null) return;
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      const rawPath = req.path;
      if (prefix !== '/' && rawPath !== prefix && !rawPath.startsWith(`${prefix}/`)) {
        next();
        return;
      }
      let relative: string;
      try {
        relative = decodeURIComponent(rawPath.slice(prefix.length));
      } catch {
        sendError(res, 400, 'invalid_request', 'Malformed percent-encoding in path');
        return;
      }
      if (relative === '' || relative === '/') relative = 'index.html';
      relative = relative.replace(/^\/+/, '');

      void (async () => {
        if (!isSafeRelativePosixPath(relative)) {
          sendError(res, 400, 'invalid_request', 'Unsafe path');
          return;
        }
        const resolved = await resolveContainedFile(rootDir, relative);
        if (resolved !== null) {
          res.sendFile(resolved, { dotfiles: 'allow' });
          return;
        }
        if (spaFallback && path.posix.extname(relative) === '') {
          const fallback = await resolveContainedFile(rootDir, 'index.html');
          if (fallback !== null) {
            res.sendFile(fallback, { dotfiles: 'allow' });
            return;
          }
        }
        next();
      })().catch(next);
    });
  };

  safeStatic('/cache/assets', assetsCacheDir, false);

  // ---- Auth + rate limit middleware ---------------------------------------
  const optionalAuth: RequestHandler = (req, res, next) => {
    if (!authRequired) {
      res.locals['authenticated'] = true;
      next();
      return;
    }
    const provided = extractBearerToken(req.headers.authorization);
    res.locals['authenticated'] = provided !== null && tokensMatch(apiKey, provided);
    next();
  };

  const requireAuth: RequestHandler = (req, res, next) => {
    if (!authRequired) {
      next();
      return;
    }
    const provided = extractBearerToken(req.headers.authorization);
    if (provided !== null && tokensMatch(apiKey, provided)) {
      next();
      return;
    }
    res.setHeader('WWW-Authenticate', 'Bearer realm="bandori-theater"');
    sendError(res, 401, 'unauthorized', 'Missing or invalid Bearer token');
  };

  const rateLimit: RequestHandler = (req, res, next) => {
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const result = rateLimiter.check(key);
    res.setHeader('X-RateLimit-Limit', String(config.server.rateLimitMax));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      sendError(res, 429, 'rate_limited', 'Rate limit exceeded', {
        retryAfterSec: result.retryAfterSec,
      });
      return;
    }
    next();
  };

  const route = (fn: (req: Request, res: Response) => Promise<void> | void): RequestHandler => {
    return (req, res, next) => {
      Promise.resolve()
        .then(() => fn(req, res))
        .catch(next);
    };
  };

  const assertNotDraining = (): void => {
    if (draining) {
      throw new ApiHttpError(
        503,
        'draining',
        'Server is draining; retry after active exports finish',
      );
    }
  };

  // ---- Health --------------------------------------------------------------
  app.get(
    API_ROUTES.health,
    optionalAuth,
    route(async (_req, res) => {
      const snapshot = await services.health();
      const base: HealthResponse = {
        ...snapshot,
        // Server default version wins only when the health provider left it blank.
        version: options.version ?? (snapshot.version || version),
        draining,
        status: draining ? 'draining' : snapshot.status,
      };
      const authenticated = !authRequired || res.locals['authenticated'] === true;
      res.json(authenticated ? { ...base, authenticated: true } : redactHealth(base));
    }),
  );

  // ---- Catalog -------------------------------------------------------------
  const summaryHandler = route(async (_req, res) => {
    res.json(await services.catalog.summary());
  });
  app.get(API_ROUTES.catalogSummary, requireAuth, summaryHandler);
  app.get(`${API_BASE_PATH}/catalog/status`, requireAuth, summaryHandler);

  app.get(
    API_ROUTES.catalogBands,
    requireAuth,
    route(async (_req, res) => {
      res.json(await services.catalog.bands());
    }),
  );

  app.get(
    API_ROUTES.catalogCharacters,
    requireAuth,
    route(async (req, res) => {
      res.json(await services.catalog.characters(collectQuery(req)));
    }),
  );

  const outfitsHandler = route(async (req, res) => {
    res.json(await services.catalog.outfits(collectQuery(req)));
  });
  app.get(API_ROUTES.catalogOutfits, requireAuth, outfitsHandler);
  app.get(`${API_BASE_PATH}/catalog/costumes`, requireAuth, outfitsHandler);

  app.get(
    API_ROUTES.catalogBackgrounds,
    requireAuth,
    route(async (req, res) => {
      res.json(await services.catalog.backgrounds(collectQuery(req)));
    }),
  );

  const bgmHandler = route(async (req, res) => {
    res.json(await services.catalog.bgm(collectQuery(req)));
  });
  app.get(API_ROUTES.catalogBgm, requireAuth, bgmHandler);
  app.get(`${API_BASE_PATH}/catalog/bgms`, requireAuth, bgmHandler);

  const seHandler = route(async (req, res) => {
    res.json(await services.catalog.se(collectQuery(req)));
  });
  app.get(API_ROUTES.catalogSe, requireAuth, seHandler);
  app.get(`${API_BASE_PATH}/catalog/ses`, requireAuth, seHandler);

  app.get(
    API_ROUTES.catalogModel,
    requireAuth,
    route(async (req, res) => {
      const bundleKey = paramString(req, 'bundleKey');
      if (!isSafeId(bundleKey)) {
        sendError(res, 400, 'invalid_request', 'Invalid bundleKey');
        return;
      }
      const model = await services.catalog.model(bundleKey);
      if (model === null) {
        sendError(res, 404, 'not_found', `Unknown model bundle: ${bundleKey}`);
        return;
      }
      res.json(model);
    }),
  );

  app.post(
    API_ROUTES.catalogRefresh,
    requireAuth,
    route(async (_req, res) => {
      try {
        res.json(await services.catalog.refresh());
      } catch (error) {
        if (error instanceof CatalogRefreshBusyError) {
          sendError(res, 409, 'conflict', error.message);
          return;
        }
        throw error;
      }
    }),
  );

  // ---- Story ---------------------------------------------------------------
  const withDisconnectSignal = async <T>(
    res: Response,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> => {
    const controller = new AbortController();
    const onClose = (): void => {
      // `close` also fires after normal completion; only abort if response never finished.
      if (!res.writableEnded && !controller.signal.aborted) {
        controller.abort(new Error('Client disconnected'));
      }
    };
    res.on('close', onClose);
    try {
      return { ok: true, value: await run(controller.signal) };
    } finally {
      res.off('close', onClose);
    }
  };

  app.post(
    `${API_BASE_PATH}/story/generate`,
    requireAuth,
    rateLimit,
    route(async (req, res) => {
      const parsed = StoryGenerateRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      assertNotDraining();
      const handler = services.story?.generate;
      if (handler === undefined) {
        sendError(res, 503, 'missing_sdk', 'Story generation is not configured');
        return;
      }
      const result = await withDisconnectSignal(res, (signal) => handler(parsed.data, { signal }));
      if (result.ok && !res.writableEnded && !res.destroyed) {
        res.json(result.value);
      }
    }),
  );

  app.post(
    API_ROUTES.storyRevise,
    requireAuth,
    rateLimit,
    route(async (req, res) => {
      const parsed = StoryReviseRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      assertNotDraining();
      const handler = services.story?.revise;
      if (handler === undefined) {
        sendError(res, 503, 'missing_sdk', 'Story revision is not configured');
        return;
      }
      const result = await withDisconnectSignal(res, (signal) => handler(parsed.data, { signal }));
      if (result.ok && !res.writableEnded && !res.destroyed) {
        res.json(result.value);
      }
    }),
  );

  const validateHandler = route(async (req, res) => {
    const parsed = StoryValidateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const handler = services.story?.validate;
    const result =
      handler === undefined ? validateStoryWithZod(parsed.data.story) : await handler(parsed.data);
    res.json(result);
  });
  app.post(API_ROUTES.storyValidate, requireAuth, validateHandler);
  app.post(`${API_BASE_PATH}/story/lint`, requireAuth, validateHandler);

  app.post(
    API_ROUTES.storyImportGbp,
    requireAuth,
    route(async (req, res) => {
      const parsed = StoryImportGbpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      const handler = services.story?.importGbp;
      if (handler === undefined) {
        sendError(res, 503, 'missing_sdk', 'GBP import is not configured');
        return;
      }
      res.json(await handler(parsed.data));
    }),
  );

  app.post(
    API_ROUTES.storyExportGbp,
    requireAuth,
    route(async (req, res) => {
      const parsed = StoryExportGbpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      const handler = services.story?.exportGbp;
      if (handler === undefined) {
        sendError(res, 503, 'missing_sdk', 'GBP export is not configured');
        return;
      }
      res.json(await handler(parsed.data));
    }),
  );

  app.get(
    API_ROUTES.story,
    requireAuth,
    route(async (req, res) => {
      const id = paramString(req, 'id');
      if (!isSafeId(id)) {
        sendError(res, 400, 'invalid_request', 'Invalid story id');
        return;
      }
      const handler = services.story?.get;
      const story = handler === undefined ? null : await handler(id);
      if (story === null) {
        sendError(res, 404, 'not_found', `Unknown story: ${id}`);
        return;
      }
      res.json(story);
    }),
  );

  // ---- Export + jobs -------------------------------------------------------
  app.post(
    API_ROUTES.export,
    requireAuth,
    rateLimit,
    route(async (req, res) => {
      const parsed = ExportRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      const patchWidth = parsed.data.video?.width;
      if (patchWidth !== undefined && patchWidth % 4 !== 0) {
        sendError(res, 400, 'invalid_request', 'video.width must be divisible by 4');
        return;
      }
      const patchHeight = parsed.data.video?.height;
      if (patchHeight !== undefined && patchHeight % 4 !== 0) {
        sendError(res, 400, 'invalid_request', 'video.height must be divisible by 4');
        return;
      }
      assertNotDraining();
      const jobs = services.jobs;
      if (jobs === undefined) {
        sendError(res, 503, 'missing_sdk', 'Export pipeline is not configured');
        return;
      }
      const submission = await jobs.submit(parsed.data);
      const accepted: ExportAcceptedResponse = {
        jobId: submission.jobId,
        status: 'queued',
        statusUrl: `${API_BASE_PATH}/jobs/${submission.jobId}`,
        eventsUrl: `${API_BASE_PATH}/jobs/${submission.jobId}/events`,
        cancelUrl: `${API_BASE_PATH}/jobs/${submission.jobId}/cancel`,
      };
      res.status(202).json(accepted);
    }),
  );

  app.get(
    API_ROUTES.jobs,
    requireAuth,
    route(async (_req, res) => {
      const jobs = services.jobs;
      const list = jobs === undefined ? [] : await jobs.list();
      const activeCount = list.filter((job) => isActiveJobStatus(job.status)).length;
      const queuedCount = list.filter((job) => job.status === 'queued').length;
      const body: JobListResponse = { jobs: list, activeCount, queuedCount };
      res.json(body);
    }),
  );

  app.get(
    API_ROUTES.jobEvents,
    requireAuth,
    route(async (req, res) => {
      const jobId = paramString(req, 'id');
      const jobs = services.jobs;
      const job = jobs === undefined ? null : await jobs.get(jobId);
      if (job === null) {
        sendError(res, 404, 'not_found', `Unknown job: ${jobId}`);
        return;
      }

      // A job whose events were never published (e.g. host restarted) still
      // gets one synthetic terminal frame so the stream closes cleanly.
      const stream = sse.streamFor(jobId);
      if (stream.eventCount === 0 && isTerminalJobStatus(job.status)) {
        publishTerminalFromDto(sse, job);
      }

      applySseHeaders(res);
      const header = req.headers['last-event-id'];
      const queryValue = req.query['lastEventId'];
      const rawLastEventId =
        typeof header === 'string'
          ? header
          : typeof queryValue === 'string'
            ? queryValue
            : undefined;
      const lastEventId = parseLastEventId(rawLastEventId);
      sse.subscribe(jobId, res as unknown as SseSink, { lastEventId });
    }),
  );

  app.get(
    API_ROUTES.job,
    requireAuth,
    route(async (req, res) => {
      const jobId = paramString(req, 'id');
      const jobs = services.jobs;
      const job = jobs === undefined ? null : await jobs.get(jobId);
      if (job === null) {
        sendError(res, 404, 'not_found', `Unknown job: ${jobId}`);
        return;
      }
      res.json(job);
    }),
  );

  app.post(
    API_ROUTES.jobCancel,
    requireAuth,
    route(async (req, res) => {
      const jobId = paramString(req, 'id');
      const jobs = services.jobs;
      if (jobs === undefined) {
        sendError(res, 404, 'not_found', `Unknown job: ${jobId}`);
        return;
      }
      const result = await jobs.cancel(jobId, 'cancelled by API client');
      if (result === null) {
        sendError(res, 404, 'not_found', `Unknown job: ${jobId}`);
        return;
      }
      const body: JobCancelResponse = {
        jobId,
        cancelled: result.cancelled,
        status: result.status,
      };
      res.json(body);
    }),
  );

  // ---- Downloads (realpath-contained) --------------------------------------
  app.get(API_ROUTES.download, requireAuth, (req, res, next) => {
    void (async () => {
      const filename = paramString(req, 'filename');
      if (
        filename.includes('/') ||
        filename.startsWith('.') ||
        !isSafeRelativePosixPath(filename)
      ) {
        sendError(res, 400, 'invalid_request', 'Invalid filename');
        return;
      }
      if (outputDir === null) {
        sendError(res, 404, 'not_found', `Unknown output file: ${filename}`);
        return;
      }
      const resolved = await resolveContainedFile(outputDir, filename);
      if (resolved === null) {
        sendError(res, 404, 'not_found', `Unknown output file: ${filename}`);
        return;
      }
      // `outputDir` itself may live under a dot-prefixed directory (e.g. `~/.cache`, `.gemini`).
      res.sendFile(resolved, { dotfiles: 'allow' });
    })().catch(next);
  });

  // ---- Output file listing + retention cleanup -----------------------------
  const classifyOutputKind = (name: string): NonNullable<OutputFile['kind']> => {
    const ext = path.extname(name).toLowerCase();
    if (ext === '.mp4') return 'mp4';
    if (ext === '.json') return 'json';
    if (ext === '.log') return 'log';
    if (ext === '.txt') return 'txt';
    return 'other';
  };

  const scanOutputFiles = async (): Promise<
    Array<{ file: OutputFile; absPath: string; mtimeMs: number }>
  > => {
    if (outputDir === null) return [];
    let entries;
    try {
      entries = await fs.readdir(outputDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items: Array<{ file: OutputFile; absPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (entry.name.includes('/') || !isSafeRelativePosixPath(entry.name)) continue;
      const absPath = await resolveContainedFile(outputDir, entry.name);
      if (absPath === null) continue;
      const stats = await fs.stat(absPath);
      items.push({
        absPath,
        mtimeMs: stats.mtimeMs,
        file: {
          name: entry.name,
          size: stats.size,
          mtime: stats.mtime.toISOString(),
          url: `${API_ROUTES.download.replace(':filename', '')}${encodeURIComponent(entry.name)}`,
          kind: classifyOutputKind(entry.name),
        },
      });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items;
  };

  const buildCleanupStats = (
    items: ReadonlyArray<{ file: OutputFile; mtimeMs: number }>,
    retentionHours: number,
  ): CleanupStats => {
    let bytes = 0;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const item of items) {
      bytes += item.file.size;
      if (item.mtimeMs < oldestMs) oldestMs = item.mtimeMs;
    }
    return {
      files: items.length,
      bytes,
      retentionHours,
      ...(Number.isFinite(oldestMs) ? { oldestMtime: new Date(oldestMs).toISOString() } : {}),
    };
  };

  app.get(
    API_ROUTES.files,
    requireAuth,
    route(async (req, res) => {
      const items = await scanOutputFiles();
      const rawPage = req.query['page'];
      const rawPageSize = req.query['pageSize'];
      const page =
        typeof rawPage === 'string' && /^\d+$/.test(rawPage) ? Number.parseInt(rawPage, 10) : 0;
      const pageSize =
        typeof rawPageSize === 'string' && /^\d+$/.test(rawPageSize)
          ? Math.max(1, Math.min(200, Number.parseInt(rawPageSize, 10)))
          : undefined;
      const slice =
        pageSize === undefined ? items : items.slice(page * pageSize, page * pageSize + pageSize);
      const body: FilesListResponse = {
        files: slice.map((item) => item.file),
        total: items.length,
        ...(pageSize === undefined ? {} : { page, pageSize }),
      };
      res.json(body);
    }),
  );

  app.get(
    API_ROUTES.cleanupStats,
    requireAuth,
    route(async (_req, res) => {
      const items = await scanOutputFiles();
      res.json(buildCleanupStats(items, config.export.fileRetentionHours));
    }),
  );

  app.post(
    API_ROUTES.cleanup,
    requireAuth,
    route(async (req, res) => {
      const parsed = CleanupRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      const retentionHours = parsed.data.retentionHours ?? config.export.fileRetentionHours;
      const cutoffMs = Date.now() - retentionHours * 3_600_000;
      const items = await scanOutputFiles();
      let removed = 0;
      let bytesFreed = 0;
      const kept: Array<{ file: OutputFile; absPath: string; mtimeMs: number }> = [];
      for (const item of items) {
        if (item.mtimeMs <= cutoffMs) {
          try {
            await fs.unlink(item.absPath);
            removed += 1;
            bytesFreed += item.file.size;
            continue;
          } catch {
            // Keep entry in stats if unlink fails concurrently.
          }
        }
        kept.push(item);
      }
      const body: CleanupResponse = {
        removed,
        bytesFreed,
        stats: buildCleanupStats(kept, retentionHours),
      };
      res.json(body);
    }),
  );

  // ---- API 404 (must run BEFORE SPA fallback so extensionless GETs never get HTML) ---
  app.use((req, res, next) => {
    if (req.path === API_BASE_PATH || req.path.startsWith(`${API_BASE_PATH}/`)) {
      sendError(res, 404, 'not_found', `No route for ${req.method} ${req.path}`);
      return;
    }
    next();
  });

  // ---- Renderer static files + SPA fallback (non-API routes only) ----------
  safeStatic('/', rendererDir, true);

  // ---- Non-API 404 ---------------------------------------------------------
  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not found');
  });

  // ---- Error handler -------------------------------------------------------
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    // Client disconnected mid-flight: socket is gone, never write or log noisy 500s.
    if (res.writableEnded || res.destroyed) {
      return;
    }
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof ApiHttpError) {
      sendError(res, error.status, error.code, error.message, {
        ...(error.retryAfterSec === undefined ? {} : { retryAfterSec: error.retryAfterSec }),
        ...(error.details === undefined ? {} : { details: error.details }),
      });
      return;
    }
    const typed = error as { status?: number; type?: string } | null;
    if (typed?.type === 'entity.too.large' || typed?.status === 413) {
      sendError(res, 413, 'invalid_request', 'Request body is too large');
      return;
    }
    if (error instanceof SyntaxError || typed?.type === 'entity.parse.failed') {
      sendError(res, 400, 'invalid_request', 'Malformed JSON request body');
      return;
    }
    logger?.error(`[api] unhandled error: ${describeError(error)}`);
    sendError(res, 500, 'internal_error', 'Internal server error');
  });

  // ---- WebSocket upgrade hook ---------------------------------------------
  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let pathname = '';
    let queryToken = '';
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      pathname = url.pathname;
      queryToken = url.searchParams.get(BRIDGE_TOKEN_QUERY_PARAM) ?? '';
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (!bridgePaths.has(pathname)) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (bridgeToken === '') {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const headerToken = request.headers[BRIDGE_TOKEN_HEADER];
    const provided =
      (typeof headerToken === 'string' ? headerToken.trim() : '') || queryToken.trim();
    if (provided === '' || !tokensMatch(bridgeToken, provided)) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  };

  // ---- Lifecycle -----------------------------------------------------------
  const listen = (port?: number, host?: string): Promise<HostApiListenInfo> => {
    if (httpServer !== null) {
      return Promise.reject(new Error('Host API server is already listening'));
    }
    const listenPort = port ?? config.server.port;
    const listenHost = host ?? config.server.host;
    return new Promise<HostApiListenInfo>((resolve, reject) => {
      const server = createServer(app);
      server.on('upgrade', (request, socket, head) => {
        handleUpgrade(request, socket, head);
      });
      server.once('error', reject);
      server.listen(listenPort, listenHost, () => {
        server.off('error', reject);
        httpServer = server;
        const address = server.address();
        const actualPort =
          typeof address === 'object' && address !== null ? address.port : listenPort;
        currentUrl = `http://${listenHost}:${actualPort}`;
        resolve({ host: listenHost, port: actualPort, url: currentUrl });
      });
    });
  };

  const close = async (): Promise<void> => {
    sse.dispose();
    for (const socket of bridgeSockets) {
      try {
        socket.terminate();
      } catch {
        // already closed
      }
    }
    bridgeSockets.clear();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    const server = httpServer;
    httpServer = null;
    currentUrl = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  const beginDrain = (): void => {
    draining = true;
  };

  return {
    app,
    sse,
    get draining() {
      return draining;
    },
    get url() {
      return currentUrl;
    },
    listen,
    close,
    beginDrain,
    handleUpgrade,
  };
}

function publishTerminalFromDto(sse: SseHub, job: JobStatusDto): void {
  if (job.status === 'completed') {
    sse.publish(job.jobId, 'completed', {
      jobId: job.jobId,
      outputFile: job.outputFile ?? `${job.jobId}.mp4`,
      downloadUrl:
        job.downloadUrl ?? `${API_ROUTES.download.replace(':filename', '')}${job.jobId}.mp4`,
      elapsedSec: job.elapsedSec,
      totalFrames: job.totalFrames,
      ...(job.diagnosticsUrl === undefined ? {} : { diagnosticsUrl: job.diagnosticsUrl }),
    });
    return;
  }
  if (job.status === 'failed') {
    sse.publish(job.jobId, 'failed', {
      jobId: job.jobId,
      error: job.error ?? 'Export failed',
    });
    return;
  }
  sse.publish(job.jobId, 'cancelled', { jobId: job.jobId });
}

/** Convenience re-export: an event name literal usable in tests. */
export type HostApiSseEventName = SseEventName;
