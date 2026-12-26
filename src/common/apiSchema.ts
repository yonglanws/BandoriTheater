/**
 * REST + SSE HTTP API DTOs — Phase 0 locked contract (Zod v4).
 *
 * Mirrors `docs/research/00-blueprint.md` §3.5. Default bind: `127.0.0.1:9882`.
 * Bearer auth is enforced by the host when `BANDORI_API_KEY` is set; mutating
 * generate/export routes use a `10 req / 60 s` sliding window rate limiter
 * (`429 rate_limited`, distinct from `429 queue_full`).
 */
import { z } from 'zod';
import {
  BackgroundCatalogEntrySchema,
  BandCatalogEntrySchema,
  BgmCatalogEntrySchema,
  CatalogSummarySchema,
  CharacterCatalogEntrySchema,
  ModelManifestEntrySchema,
  OutfitCatalogEntrySchema,
  SeCatalogEntrySchema,
} from './assetSchema.js';
import {
  AI_PIPELINES,
  TTS_PROVIDERS,
  VideoConfigPatchSchema,
  VideoConfigSchema,
} from './configSchema.js';
import { StoryScriptSchema } from './storySchema.js';

export const API_BASE_PATH = '/api/v1' as const;

export const API_ROUTES = {
  health: '/api/v1/health',
  catalogSummary: '/api/v1/catalog/summary',
  catalogBands: '/api/v1/catalog/bands',
  catalogCharacters: '/api/v1/catalog/characters',
  catalogOutfits: '/api/v1/catalog/outfits',
  catalogBackgrounds: '/api/v1/catalog/backgrounds',
  catalogBgm: '/api/v1/catalog/bgm',
  catalogSe: '/api/v1/catalog/se',
  catalogModel: '/api/v1/catalog/models/:bundleKey',
  catalogRefresh: '/api/v1/catalog/refresh',
  storyGenerate: '/api/v1/story/generate',
  storyRevise: '/api/v1/story/revise',
  storyValidate: '/api/v1/story/validate',
  storyImportGbp: '/api/v1/story/import-gbp',
  storyExportGbp: '/api/v1/story/export-gbp',
  story: '/api/v1/story/:id',
  export: '/api/v1/export',
  jobs: '/api/v1/jobs',
  job: '/api/v1/jobs/:id',
  jobEvents: '/api/v1/jobs/:id/events',
  jobCancel: '/api/v1/jobs/:id/cancel',
  files: '/api/v1/files',
  download: '/api/v1/download/:filename',
  cleanup: '/api/v1/cleanup',
  cleanupStats: '/api/v1/cleanup/stats',
} as const;

export const API_ERROR_CODES = [
  'unauthorized',
  'rate_limited',
  'queue_full',
  'not_found',
  'draining',
  'invalid_request',
  'conflict',
  'missing_sdk',
  'internal_error',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

// ---------------------------------------------------------------------------
// Diagnostics / RAG hits
// ---------------------------------------------------------------------------

export const DIAGNOSTIC_SEVERITIES = ['ERROR', 'WARN', 'INFO'] as const;
export type DiagnosticSeverity = (typeof DIAGNOSTIC_SEVERITIES)[number];

export const DiagnosticSchema = z.object({
  severity: z.enum(DIAGNOSTIC_SEVERITIES),
  code: z.string().min(1),
  message: z.string(),
  beatId: z.string().optional(),
  field: z.string().optional(),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

export const RagHitSchema = z.object({
  id: z.string(),
  score: z.number(),
  source: z.string().optional(),
  text: z.string().optional(),
});
export type RagHit = z.infer<typeof RagHitSchema>;

// ---------------------------------------------------------------------------
// Health & catalog
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded', 'draining']),
  version: z.string(),
  /** Explicit `true` on authenticated full snapshots, `false` on redacted anonymous snapshots. */
  authenticated: z.boolean().optional(),
  draining: z.boolean(),
  activeExports: z.number().int().min(0),
  queuedExports: z.number().int().min(0),
  pendingExports: z.number().int().min(0),
  renderPool: z.object({
    browsers: z.number().int().min(0),
    busy: z.number().int().min(0),
    concurrency: z.number().int().min(1),
  }),
  rustExporter: z.object({
    available: z.boolean(),
    mode: z.enum(['napi', 'cli', 'ffmpeg-fallback', 'none']),
    version: z.string().optional(),
  }),
  assets: z.object({
    catalogReady: z.boolean(),
    cacheDir: z.string(),
    lastSyncedAt: z.string().nullable(),
    cubism2SdkPresent: z.boolean(),
    fontPresent: z.boolean(),
  }),
  llm: z.object({
    configured: z.boolean(),
    model: z.string().optional(),
  }),
  tts: z.object({
    provider: z.enum(TTS_PROVIDERS),
    configured: z.boolean(),
  }),
  videoConfig: VideoConfigSchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const CatalogSummaryResponseSchema = CatalogSummarySchema;

export const CatalogBandsResponseSchema = z.array(BandCatalogEntrySchema);
export const CatalogCharactersResponseSchema = z.array(CharacterCatalogEntrySchema);
export const CatalogOutfitsResponseSchema = z.array(OutfitCatalogEntrySchema);
export const CatalogBackgroundsResponseSchema = z.array(BackgroundCatalogEntrySchema);
export const CatalogBgmResponseSchema = z.array(BgmCatalogEntrySchema);
export const CatalogSeResponseSchema = z.array(SeCatalogEntrySchema);
export const CatalogModelResponseSchema = ModelManifestEntrySchema;

export const CatalogRefreshResponseSchema = z.object({
  started: z.boolean(),
  lastSyncedAt: z.string().nullable(),
});
export type CatalogRefreshResponse = z.infer<typeof CatalogRefreshResponseSchema>;

// ---------------------------------------------------------------------------
// Story endpoints
// ---------------------------------------------------------------------------

export const StoryGenerateRequestSchema = z.object({
  prompt: z.string().min(1),
  bandIds: z.array(z.number().int().min(1)).optional(),
  language: z.enum(['cn', 'jp', 'en']).optional(),
  targetDurationSec: z.number().positive().optional(),
  mode: z.enum(AI_PIPELINES).optional(),
});
export type StoryGenerateRequest = z.infer<typeof StoryGenerateRequestSchema>;

export const StoryGenerateResponseSchema = z.object({
  story: StoryScriptSchema,
  diagnostics: z.array(DiagnosticSchema),
  ragHits: z.array(RagHitSchema),
});
export type StoryGenerateResponse = z.infer<typeof StoryGenerateResponseSchema>;

export const StoryReviseRequestSchema = z.object({
  story: StoryScriptSchema,
  instruction: z.string().min(1),
});
export type StoryReviseRequest = z.infer<typeof StoryReviseRequestSchema>;

export const StoryReviseResponseSchema = z.object({
  story: StoryScriptSchema,
  diagnostics: z.array(DiagnosticSchema),
});
export type StoryReviseResponse = z.infer<typeof StoryReviseResponseSchema>;

export const StoryValidateRequestSchema = z.object({
  story: z.unknown(),
});
export type StoryValidateRequest = z.infer<typeof StoryValidateRequestSchema>;

export const StoryValidateResponseSchema = z.object({
  /** Whether the story passes lint after applying the optional `repairedStory`. */
  valid: z.boolean(),
  /** Diagnostics of the submitted (unmodified) story. */
  diagnostics: z.array(DiagnosticSchema),
  /** Diagnostics of `repairedStory` (present whenever repair was attempted). */
  repairedDiagnostics: z.array(DiagnosticSchema).optional(),
  repairedStory: StoryScriptSchema.optional(),
});
export type StoryValidateResponse = z.infer<typeof StoryValidateResponseSchema>;

export const StoryImportGbpRequestSchema = z.object({
  /** Raw GBP `{ Base: {...} }` document (or its JSON string). */
  gbpJson: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
});
export type StoryImportGbpRequest = z.infer<typeof StoryImportGbpRequestSchema>;

export const StoryImportGbpResponseSchema = z.object({
  story: StoryScriptSchema,
  warnings: z.array(z.string()),
});
export type StoryImportGbpResponse = z.infer<typeof StoryImportGbpResponseSchema>;

export const StoryExportGbpRequestSchema = z.object({
  story: StoryScriptSchema,
});
export type StoryExportGbpRequest = z.infer<typeof StoryExportGbpRequestSchema>;

export const StoryExportGbpResponseSchema = z.object({
  /** All 19 verified GBP `Base` keys. */
  Base: z.record(z.string(), z.unknown()),
});
export type StoryExportGbpResponse = z.infer<typeof StoryExportGbpResponseSchema>;

export const StoryRecordResponseSchema = StoryScriptSchema;

// ---------------------------------------------------------------------------
// Export jobs
// ---------------------------------------------------------------------------

export const JOB_STATUSES = [
  'queued',
  'preparing',
  'rendering',
  'encoding',
  'completed',
  'failed',
  'cancelled',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JobStatusSchema = z.object({
  jobId: z.string().min(1),
  status: z.enum(JOB_STATUSES),
  phase: z.string(),
  progress: z.number().min(0).max(1),
  frame: z.number().int().min(0),
  totalFrames: z.number().int().min(0),
  queuePosition: z.number().int().min(0).optional(),
  elapsedSec: z.number().min(0),
  error: z.string().optional(),
  outputFile: z.string().optional(),
  downloadUrl: z.string().optional(),
  diagnosticsUrl: z.string().optional(),
});
export type JobStatusDto = z.infer<typeof JobStatusSchema>;

export const ExportRequestSchema = z.object({
  story: StoryScriptSchema,
  video: VideoConfigPatchSchema.optional(),
  priority: z.number().int().optional(),
});
export type ExportRequest = z.infer<typeof ExportRequestSchema>;

export const ExportAcceptedResponseSchema = z.object({
  jobId: z.string().min(1),
  status: z.literal('queued'),
  statusUrl: z.string().min(1),
  eventsUrl: z.string().min(1),
  cancelUrl: z.string().min(1),
});
export type ExportAcceptedResponse = z.infer<typeof ExportAcceptedResponseSchema>;

export const JobListResponseSchema = z.object({
  jobs: z.array(JobStatusSchema),
  activeCount: z.number().int().min(0),
  queuedCount: z.number().int().min(0),
});
export type JobListResponse = z.infer<typeof JobListResponseSchema>;

export const JobCancelResponseSchema = z.object({
  jobId: z.string().min(1),
  cancelled: z.boolean(),
  status: z.enum(JOB_STATUSES),
});
export type JobCancelResponse = z.infer<typeof JobCancelResponseSchema>;

// ---------------------------------------------------------------------------
// SSE (`GET /api/v1/jobs/:id/events`)
// ---------------------------------------------------------------------------

export const SSE_EVENT_NAMES = [
  'queued',
  'phase',
  'progress',
  'warning',
  'completed',
  'failed',
  'cancelled',
] as const;
export type SseEventName = (typeof SSE_EVENT_NAMES)[number];

/** Ring buffer keeps the last 128 events per job for `Last-Event-ID` replay. */
export const SSE_REPLAY_BUFFER_SIZE = 128;
/** `: ping\n\n` heartbeat interval. */
export const SSE_HEARTBEAT_MS = 15_000;

const sseIdField = { id: z.number().int().min(0).optional() };

export const SseQueuedEventSchema = z.object({
  ...sseIdField,
  event: z.literal('queued'),
  data: z.object({
    jobId: z.string().min(1),
    queuePosition: z.number().int().min(0),
    totalFrames: z.number().int().min(0).optional(),
  }),
});

export const SsePhaseEventSchema = z.object({
  ...sseIdField,
  event: z.literal('phase'),
  data: z.object({
    jobId: z.string().min(1),
    phase: z.string().min(1),
    message: z.string().optional(),
  }),
});

export const SseProgressEventSchema = z.object({
  ...sseIdField,
  event: z.literal('progress'),
  data: z.object({
    jobId: z.string().min(1),
    progress: z.number().min(0).max(1),
    frame: z.number().int().min(0),
    totalFrames: z.number().int().min(0),
    elapsedSec: z.number().min(0),
    fps: z.number().min(0).optional(),
  }),
});

export const SseWarningEventSchema = z.object({
  ...sseIdField,
  event: z.literal('warning'),
  data: z.object({
    jobId: z.string().min(1),
    code: z.string().optional(),
    message: z.string(),
  }),
});

export const SseCompletedEventSchema = z.object({
  ...sseIdField,
  event: z.literal('completed'),
  data: z.object({
    jobId: z.string().min(1),
    outputFile: z.string().min(1),
    downloadUrl: z.string().min(1),
    diagnosticsUrl: z.string().optional(),
    elapsedSec: z.number().min(0),
    totalFrames: z.number().int().min(0),
  }),
});

export const SseFailedEventSchema = z.object({
  ...sseIdField,
  event: z.literal('failed'),
  data: z.object({
    jobId: z.string().min(1),
    error: z.string().min(1),
    code: z.string().optional(),
  }),
});

export const SseCancelledEventSchema = z.object({
  ...sseIdField,
  event: z.literal('cancelled'),
  data: z.object({
    jobId: z.string().min(1),
    reason: z.string().optional(),
  }),
});

export const SseEventSchema = z.discriminatedUnion('event', [
  SseQueuedEventSchema,
  SsePhaseEventSchema,
  SseProgressEventSchema,
  SseWarningEventSchema,
  SseCompletedEventSchema,
  SseFailedEventSchema,
  SseCancelledEventSchema,
]);
export type SseEvent = z.infer<typeof SseEventSchema>;

// ---------------------------------------------------------------------------
// Files, cleanup, errors
// ---------------------------------------------------------------------------

export const OutputFileKindSchema = z.enum(['mp4', 'json', 'log', 'txt', 'other']);

export const OutputFileSchema = z.object({
  name: z.string().min(1),
  size: z.number().int().min(0),
  mtime: z.string(),
  url: z.string().min(1),
  kind: OutputFileKindSchema.optional(),
});
export type OutputFile = z.infer<typeof OutputFileSchema>;

export const FilesListResponseSchema = z.object({
  files: z.array(OutputFileSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(0).optional(),
  pageSize: z.number().int().min(1).optional(),
});
export type FilesListResponse = z.infer<typeof FilesListResponseSchema>;

export const CleanupStatsSchema = z.object({
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  retentionHours: z.number().min(0),
  oldestMtime: z.string().optional(),
});
export type CleanupStats = z.infer<typeof CleanupStatsSchema>;

export const CleanupRequestSchema = z.object({
  retentionHours: z.number().min(0).optional(),
});

export const CleanupResponseSchema = z.object({
  removed: z.number().int().min(0),
  bytesFreed: z.number().int().min(0),
  stats: CleanupStatsSchema,
});
export type CleanupResponse = z.infer<typeof CleanupResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  code: z.enum(API_ERROR_CODES),
  retryAfterSec: z.number().int().min(0).optional(),
  details: z.array(DiagnosticSchema).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
