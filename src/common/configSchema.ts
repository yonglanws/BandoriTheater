/**
 * Config YAML + `BANDORI_*` env schema — Phase 0 locked contract (Zod v4).
 *
 * Precedence: fine-grained `BANDORI_*` env (process env, then `.env`) >
 * presets (`BANDORI_GPU_PROFILE`, `BANDORI_MEMORY_PROFILE`) >
 * `config.yaml` (`BANDORI_CONFIG_PATH`) > Zod defaults (`DEFAULT_CONFIG`).
 */
import { z } from 'zod';
import { REGION_FALLBACK_ORDER, RegionTagSchema } from './assetSchema.js';
import { ENCODER_BACKENDS, VIDEO_CODECS } from './rustTypes.js';

export const BANDORI_ENV_PREFIX = 'BANDORI_';

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export const ServerConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(9882),
  /** Empty = open on loopback; host must warn when binding `0.0.0.0` without a key. */
  apiKey: z.string().default(''),
  corsOrigins: z.array(z.string()).default([]),
  rateLimitMax: z.number().int().min(1).default(10),
});
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export const VIDEO_FPS_OPTIONS = [24, 25, 30, 60] as const;
export type VideoFps = (typeof VIDEO_FPS_OPTIONS)[number];

export const VideoConfigObjectSchema = z.object({
  width: z.number().int().min(16).max(7680).default(1920),
  height: z.number().int().min(16).max(4320).default(1080),
  /** Encode FPS; the internal VirtualClock is always 60 Hz. */
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]).default(30),
  /** Single source of truth across host / bridge / NAPI / CLI. */
  crf: z.number().int().min(0).max(51).default(30),
  codec: z.enum(VIDEO_CODECS).default('h264'),
  encoder: z.enum(ENCODER_BACKENDS).default('auto'),
  maxOutputMbps: z.number().positive().default(6.5),
  /** Empty → `ffmpeg-static` → `PATH`. */
  ffmpegPath: z.string().default(''),
  vaapiDevice: z.string().default('/dev/dri/renderD128'),
  /** QSV / VAAPI `-low_power 1` preference (default on; trial-probe falls back if unsupported). */
  lowPower: z.boolean().default(true),
  /** 16/9 default; calibrate against bg00001 / bg01000. */
  backgroundDisplayAspect: z
    .number()
    .positive()
    .default(16 / 9),
});

export const VideoConfigSchema = VideoConfigObjectSchema.refine(
  (video) => video.width % 4 === 0 && video.height % 4 === 0,
  {
    message: 'video.width and video.height must be divisible by 4',
    path: ['width'],
  },
);
export type VideoConfig = z.infer<typeof VideoConfigObjectSchema>;
/** `Partial<VideoConfig>` accepted by `POST /api/v1/export`. */
export const VideoConfigPatchSchema = VideoConfigObjectSchema.partial();

export const PBO_RING_MIN = 2;
export const PBO_RING_MAX = 4;

export function clampPboRingSize(value: number): number {
  if (!Number.isFinite(value)) return PBO_RING_MAX;
  return Math.min(PBO_RING_MAX, Math.max(PBO_RING_MIN, Math.round(value)));
}

export const RenderConfigSchema = z.object({
  concurrency: z.number().int().min(1).max(8).default(1),
  /** Clamped to `[2, 4]`. */
  pboRingSize: z.number().int().min(PBO_RING_MIN).max(PBO_RING_MAX).default(4),
  /** Single Linux `/dev/shm` threshold (MiB). */
  devShmMinMb: z.number().int().min(0).default(256),
  directChromium: z.boolean().default(true),
  workerPipe: z.boolean().default(false),
  chromePath: z.string().default(''),
  cubism2SdkPath: z.string().default('cache/sdk/live2d.min.js'),
  cubism4SdkPath: z.string().default(''),
  fontPath: z.string().default('cache/fonts/JiangChengYuanTi_500W.ttf'),
  workerRecycleExports: z.number().int().min(1).default(5),
  /** Singleton browser recycle threshold (`0` = disabled; default 30). */
  browserRecycleExports: z.number().int().min(0).default(30),
  /** `0` = disabled. */
  minFreeMemoryMb: z.number().int().min(0).default(0),
});
export type RenderConfig = z.infer<typeof RenderConfigSchema>;

export const ExportConfigSchema = z.object({
  useRustExporter: z.boolean().default(true),
  useRustNapi: z.boolean().default(true),
  rustNapiPath: z.string().default(''),
  rustCliPath: z.string().default(''),
  /** `> 1` enables parallel segments when the story is at least 1800 frames. */
  exportJobs: z.number().int().min(1).max(8).default(1),
  outputDir: z.string().default('output'),
  fileRetentionHours: z.number().int().min(1).default(24),
});
export type ExportConfig = z.infer<typeof ExportConfigSchema>;

export const AssetsConfigSchema = z.object({
  cacheDir: z.string().default('cache'),
  regionFallback: z.array(RegionTagSchema).default([...REGION_FALLBACK_ORDER]),
  maxConcurrent: z.number().int().min(1).default(3),
  minIntervalMs: z.number().int().min(0).default(200),
  maxRetries: z.number().int().min(0).default(4),
  circuitBreakerFailures: z.number().int().min(1).default(5),
  circuitBreakerCooldownMs: z.number().int().min(0).default(60_000),
  manifestTtlHours: z.number().int().min(1).default(24),
});
export type AssetsConfig = z.infer<typeof AssetsConfigSchema>;

export const AI_PIPELINES = ['staged', 'agent', 'single'] as const;
export type AiPipeline = (typeof AI_PIPELINES)[number];

/** Upper cap for `ai.maxTokens` and `completeJson` retry token growth. */
export const AI_MAX_TOKENS_MAX = 65_536;

export const StageModelOverrideSchema = z.union([
  z.string().min(1),
  z.object({
    model: z.string().min(1).optional(),
    fallbackModels: z.array(z.string().min(1)).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(128).max(AI_MAX_TOKENS_MAX).optional(),
    extraBody: z.record(z.string(), z.unknown()).optional(),
    reasoningEffort: z.string().max(32).optional(),
  }),
]);
export type StageModelOverride = z.infer<typeof StageModelOverrideSchema>;

export const AiConfigSchema = z.object({
  baseUrl: z.string().default(''),
  apiKey: z.string().default(''),
  model: z.string().default(''),
  fallbackModels: z.array(z.string()).default([]),
  pipeline: z.enum(AI_PIPELINES).default('staged'),
  personaDir: z.string().default('personas/bandori'),
  stageModels: z.record(z.string(), StageModelOverrideSchema).default({}),
  enablePolish: z.boolean().default(true),
  enableVoiceDirection: z.boolean().default(true),
  enableDirectorReview: z.boolean().default(true),
  maxTokens: z.number().int().min(512).max(AI_MAX_TOKENS_MAX).default(16_384),
  timeoutMs: z.number().int().min(5_000).max(600_000).default(180_000),
  maxRetries: z.number().int().min(0).max(6).default(2),
  /** Global extra OpenAI-compatible root fields (YAML config). */
  extraBody: z.record(z.string(), z.unknown()).optional(),
  /** Per-model extra OpenAI-compatible root fields (shallow-merged over `extraBody`). */
  modelExtraBody: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** Global reasoning effort tier (`low`/`medium`/`high`, `''` omits). */
  reasoningEffort: z.string().max(32).optional(),
});
export type AiConfig = z.infer<typeof AiConfigSchema>;

/** Fixed domain magic — never `'PJSK'` or `'ONV1'`. */
export const RAG_MAGIC = 'BDTH' as const;

export const RagConfigSchema = z.object({
  enabled: z.boolean().default(true),
  magic: z.literal(RAG_MAGIC).default(RAG_MAGIC),
  embeddingBaseUrl: z.string().default(''),
  embeddingApiKey: z.string().default(''),
  embeddingModel: z.string().default('qwen3-embedding-8b'),
  embeddingDimensions: z.number().int().min(0).max(8192).default(0),
  embeddingQueryInstruct: z.string().default(''),
  rerankEnabled: z.boolean().default(true),
  rerankBaseUrl: z.string().default(''),
  rerankApiKey: z.string().default(''),
  rerankModel: z.string().default('bge-reranker-v2-m3'),
  rerankEndpointPath: z.string().default('/rerank'),
  candidatePool: z.number().int().min(1).default(32),
  includePersonas: z.boolean().default(true),
  loreDirs: z.array(z.string()).default([]),
  dialogueDirs: z.array(z.string()).default([]),
  cachePath: z.string().default(''),
  /**
   * Optional YAML overrides for Stage-3 selection (runtime defaults in
   * `RAG_STAGE3_DEFAULTS`; kept `.optional()` so `defaults.rag` matches `config.example.yaml`).
   * `rerankMinScore` is calibrated for bge-scale probabilities (default 0.12) and applies
   * only to rerank scores, never to lexical fallback.
   */
  rerankMinScore: z.number().min(0).max(1).optional(),
  relativeDropRatio: z.number().min(0).max(1).optional(),
  elbowDropDelta: z.number().min(0).max(1).optional(),
  minPerKind: z.number().int().min(0).optional(),
  maxPerStory: z.number().int().min(1).optional(),
});
export type RagConfig = z.infer<typeof RagConfigSchema>;

export const TTS_PROVIDERS = ['none', 'gpt-sovits', 'irodori'] as const;
export type TtsProvider = (typeof TTS_PROVIDERS)[number];

export const TTS_SCHEDULE_MODES = ['linear', 'sway', 'nonuniform'] as const;

export const TtsConfigObjectSchema = z.object({
  provider: z.enum(TTS_PROVIDERS).default('none'),
  baseUrl: z.string().default(''),
  apiKey: z.string().default(''),
  /** Capped to 2 for gpt-sovits weight switches. */
  concurrency: z.number().int().min(1).max(16).default(4),
  lookahead: z.number().int().min(0).default(4),
  timbreLockMode: z.enum(['normal', 'off']).default('normal'),
  /** Optional path to operator-supplied `plugin_config_oneshot_bang.json`. */
  oneshotConfigPath: z.string().default(''),
  variant: z.enum(['v4', 'v5-mf', 'v5-rf']).default('v4'),
  durationScale: z
    .number()
    .positive()
    .optional()
    .describe(
      'v5 duration_scale (>1 slower). Server combines duration_scale and speed as duration_scale / speed, so set only one of durationScale or speed/ttsSpeed unless intentionally combining.',
    ),
  numSteps: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'v5-rf num_steps (default 40; defaults to 24 only when tScheduleMode is nonuniform). v5-mf always uses fixed 4 steps and ignores this.',
    ),
  chunkMinChars: z.number().int().positive().optional(),
  chunkingEnabled: z.boolean().optional(),
  clarityStyleEnabled: z.boolean().default(false),
  defaultStyleCaption: z.string().default(''),
  styleCaption: z
    .string()
    .optional()
    .describe(
      'Explicit English v5 style_caption default (how the line is spoken; YAML alias style_caption). v5 never falls back to Japanese v4 captions.',
    ),
  voiceCaption: z
    .string()
    .optional()
    .describe(
      'v5-rf voice_caption (who speaks: pitch, resonance, texture). Never sent for v5-mf and mutually exclusive with reference audio ref_wav/ref_wavs (YAML alias voice_caption).',
    ),
  cfgScaleText: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_text (ignored/omitted on v5-mf).'),
  cfgScaleSpeaker: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_speaker (ignored/omitted on v5-mf).'),
  cfgScaleVoice: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_voice (ignored/omitted on v5-mf).'),
  cfgScaleStyle: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_style (ignored/omitted on v5-mf).'),
  cfgScaleTag: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_tag (ignored/omitted on v5-mf).'),
  cfgScaleCaption: z
    .number()
    .min(0)
    .optional()
    .describe('v5-rf cfg_scale_caption alias (ignored/omitted on v5-mf).'),
  speakerKvScale: z
    .number()
    .positive()
    .optional()
    .describe('v5-rf speaker_kv_scale (only sent with speaker reference audio; never on v5-mf).'),
  speakerKvMinT: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('v5-rf speaker_kv_min_t in [0,1] (only with speaker reference; never on v5-mf).'),
  loraAdapter: z
    .string()
    .optional()
    .describe(
      'v5-rf lora_adapter (omitted on v5-mf). Server requires IRODORI_V5_DISABLE_LORA=0 to honor LoRA on v5.',
    ),
  continuationWav: z
    .string()
    .optional()
    .describe('Continuation reference audio; must be paired with originalText to take effect.'),
  originalText: z
    .string()
    .optional()
    .describe('Transcript of continuationWav; must be paired with continuationWav.'),
  seed: z.number().int().optional().describe('Optional Irodori seed for reproducible sampling.'),
  model: z.string().optional().describe('OpenAI speech model field (default irodori-tts).'),
  numCandidates: z
    .number()
    .int()
    .min(1)
    .max(4)
    .optional()
    .describe(
      'Candidate count setting. HTTP transport always forces num_candidates: 1 because the ylws HTTP endpoint only encodes result.audio (first candidate) and drops candidates 2..N.',
    ),
  tScheduleMode: z
    .enum(TTS_SCHEDULE_MODES)
    .optional()
    .describe(
      'v5-rf t_schedule_mode: linear | sway | nonuniform (nonuniform defaults to 24 steps when numSteps unset). Ignored by v5-mf.',
    ),
});

/**
 * Normalize snake_case YAML keys for TTS options into camelCase. When both are
 * present, the canonical camelCase key wins. Pure and idempotent.
 */
export function normalizeTtsConfigAliases(input: unknown): unknown {
  if (!isPlainRecord(input)) return input;
  const out: Record<string, unknown> = { ...input };
  for (const [snake, camel] of Object.entries(TTS_YAML_ALIASES)) {
    if (Object.prototype.hasOwnProperty.call(input, snake)) {
      if (!Object.prototype.hasOwnProperty.call(out, camel) || out[camel] === undefined) {
        out[camel] = input[snake];
      }
      delete out[snake];
    }
  }
  if (typeof out.tScheduleMode === 'string') {
    out.tScheduleMode = out.tScheduleMode.trim().toLowerCase();
  }
  return out;
}

/** snake_case YAML alias -> canonical camelCase `tts` config field. */
export const TTS_YAML_ALIASES: Readonly<Record<string, string>> = {
  t_schedule_mode: 'tScheduleMode',
  num_steps: 'numSteps',
  duration_scale: 'durationScale',
  chunk_min_chars: 'chunkMinChars',
  chunking_enabled: 'chunkingEnabled',
  clarity_style_enabled: 'clarityStyleEnabled',
  default_style_caption: 'defaultStyleCaption',
  style_caption: 'styleCaption',
  voice_caption: 'voiceCaption',
  cfg_scale_style: 'cfgScaleStyle',
  cfg_scale_tag: 'cfgScaleTag',
  cfg_scale_text: 'cfgScaleText',
  cfg_scale_speaker: 'cfgScaleSpeaker',
  cfg_scale_voice: 'cfgScaleVoice',
  cfg_scale_caption: 'cfgScaleCaption',
  speaker_kv_scale: 'speakerKvScale',
  speaker_kv_min_t: 'speakerKvMinT',
  num_candidates: 'numCandidates',
  continuation_wav: 'continuationWav',
  original_text: 'originalText',
  lora_adapter: 'loraAdapter',
  timbre_lock_mode: 'timbreLockMode',
  oneshot_config_path: 'oneshotConfigPath',
  base_url: 'baseUrl',
  api_key: 'apiKey',
};

export const TtsConfigSchema = z.preprocess(normalizeTtsConfigAliases, TtsConfigObjectSchema);
export type TtsConfig = z.infer<typeof TtsConfigSchema>;

// ---------------------------------------------------------------------------
// Root config
// ---------------------------------------------------------------------------

export const BandoriConfigSchema = z.object({
  server: ServerConfigSchema.prefault({}),
  video: VideoConfigSchema.prefault({}),
  render: RenderConfigSchema.prefault({}),
  export: ExportConfigSchema.prefault({}),
  assets: AssetsConfigSchema.prefault({}),
  ai: AiConfigSchema.prefault({}),
  rag: RagConfigSchema.prefault({}),
  tts: TtsConfigSchema.prefault({}),
});
export type BandoriConfig = z.infer<typeof BandoriConfigSchema>;
export type BandoriConfigInput = z.input<typeof BandoriConfigSchema>;

/** Parsed defaults — `1920×1080`, `crf: 30`, `concurrency: 1`, `pboRingSize: 4`, `devShmMinMb: 256`, … */
export const DEFAULT_CONFIG: BandoriConfig = BandoriConfigSchema.parse({});

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export const GPU_PROFILES = ['auto', 'nvidia', 'intel', 'amd', 'cpu'] as const;
export type GpuProfile = (typeof GPU_PROFILES)[number];

export const MEMORY_PROFILES = ['low', 'balanced', 'high'] as const;
export type MemoryProfile = (typeof MEMORY_PROFILES)[number];

export const PRESET_ENV_VARS = {
  gpuProfile: 'BANDORI_GPU_PROFILE',
  memoryProfile: 'BANDORI_MEMORY_PROFILE',
  configPath: 'BANDORI_CONFIG_PATH',
} as const;

export interface BandoriPreset {
  readonly video?: Partial<VideoConfig>;
  readonly render?: Partial<RenderConfig>;
}

export const GPU_PROFILE_PRESETS: Record<GpuProfile, BandoriPreset> = {
  auto: {},
  nvidia: { video: { encoder: 'nvidia' } },
  intel: { video: { encoder: 'intel' } },
  amd: { video: { encoder: 'amd' } },
  cpu: { video: { encoder: 'cpu' } },
};

export const MEMORY_PROFILE_PRESETS: Record<MemoryProfile, BandoriPreset> = {
  low: {
    render: { concurrency: 1, pboRingSize: 2, workerRecycleExports: 2, browserRecycleExports: 5 },
  },
  balanced: {
    render: { concurrency: 1, pboRingSize: 4, workerRecycleExports: 5, browserRecycleExports: 30 },
  },
  high: {
    render: { concurrency: 2, pboRingSize: 4, workerRecycleExports: 10, browserRecycleExports: 30 },
  },
};

// ---------------------------------------------------------------------------
// `BANDORI_*` env mapping
// ---------------------------------------------------------------------------

export type EnvValueKind = 'string' | 'int' | 'float' | 'bool' | 'csv' | 'regionCsv' | 'json';

export interface BandoriEnvSpec {
  readonly env: string;
  readonly path: readonly [keyof BandoriConfig, string];
  readonly kind: EnvValueKind;
}

const envSpec = (
  env: string,
  section: keyof BandoriConfig,
  key: string,
  kind: EnvValueKind,
): BandoriEnvSpec => ({ env, path: [section, key], kind });

export const BANDORI_ENV_SPECS: readonly BandoriEnvSpec[] = [
  // server
  envSpec('BANDORI_HOST', 'server', 'host', 'string'),
  envSpec('BANDORI_PORT', 'server', 'port', 'int'),
  envSpec('BANDORI_API_KEY', 'server', 'apiKey', 'string'),
  envSpec('BANDORI_CORS_ORIGINS', 'server', 'corsOrigins', 'csv'),
  envSpec('BANDORI_RATE_LIMIT_MAX', 'server', 'rateLimitMax', 'int'),
  // video
  envSpec('BANDORI_WIDTH', 'video', 'width', 'int'),
  envSpec('BANDORI_HEIGHT', 'video', 'height', 'int'),
  envSpec('BANDORI_FPS', 'video', 'fps', 'int'),
  envSpec('BANDORI_CRF', 'video', 'crf', 'int'),
  envSpec('BANDORI_CODEC', 'video', 'codec', 'string'),
  envSpec('BANDORI_ENCODER', 'video', 'encoder', 'string'),
  envSpec('BANDORI_MAX_OUTPUT_MBPS', 'video', 'maxOutputMbps', 'float'),
  envSpec('BANDORI_FFMPEG_PATH', 'video', 'ffmpegPath', 'string'),
  envSpec('BANDORI_VAAPI_DEVICE', 'video', 'vaapiDevice', 'string'),
  envSpec('BANDORI_BG_ASPECT', 'video', 'backgroundDisplayAspect', 'float'),
  // render
  envSpec('BANDORI_RENDER_CONCURRENCY', 'render', 'concurrency', 'int'),
  envSpec('BANDORI_PBO_RING_SIZE', 'render', 'pboRingSize', 'int'),
  envSpec('BANDORI_DEV_SHM_MIN_MB', 'render', 'devShmMinMb', 'int'),
  envSpec('BANDORI_DIRECT_CHROMIUM', 'render', 'directChromium', 'bool'),
  envSpec('BANDORI_WORKER_PIPE', 'render', 'workerPipe', 'bool'),
  envSpec('BANDORI_CHROME_PATH', 'render', 'chromePath', 'string'),
  envSpec('BANDORI_CUBISM2_SDK_PATH', 'render', 'cubism2SdkPath', 'string'),
  envSpec('BANDORI_CUBISM4_SDK_PATH', 'render', 'cubism4SdkPath', 'string'),
  envSpec('BANDORI_FONT_PATH', 'render', 'fontPath', 'string'),
  envSpec('BANDORI_WORKER_RECYCLE_EXPORTS', 'render', 'workerRecycleExports', 'int'),
  envSpec('BANDORI_BROWSER_RECYCLE_EXPORTS', 'render', 'browserRecycleExports', 'int'),
  envSpec('BANDORI_MIN_FREE_MEMORY_MB', 'render', 'minFreeMemoryMb', 'int'),
  // export
  envSpec('BANDORI_USE_RUST_EXPORTER', 'export', 'useRustExporter', 'bool'),
  envSpec('BANDORI_USE_RUST_NAPI', 'export', 'useRustNapi', 'bool'),
  envSpec('BANDORI_RUST_NAPI_PATH', 'export', 'rustNapiPath', 'string'),
  envSpec('BANDORI_RUST_CLI_PATH', 'export', 'rustCliPath', 'string'),
  envSpec('BANDORI_EXPORT_JOBS', 'export', 'exportJobs', 'int'),
  envSpec('BANDORI_OUTPUT_DIR', 'export', 'outputDir', 'string'),
  envSpec('BANDORI_FILE_RETENTION_HOURS', 'export', 'fileRetentionHours', 'int'),
  // assets
  envSpec('BANDORI_CACHE_DIR', 'assets', 'cacheDir', 'string'),
  envSpec('BANDORI_REGION_FALLBACK', 'assets', 'regionFallback', 'regionCsv'),
  envSpec('BANDORI_ASSETS_MAX_CONCURRENT', 'assets', 'maxConcurrent', 'int'),
  envSpec('BANDORI_ASSETS_MIN_INTERVAL_MS', 'assets', 'minIntervalMs', 'int'),
  envSpec('BANDORI_ASSETS_MAX_RETRIES', 'assets', 'maxRetries', 'int'),
  envSpec('BANDORI_ASSETS_CB_FAILURES', 'assets', 'circuitBreakerFailures', 'int'),
  envSpec('BANDORI_ASSETS_CB_COOLDOWN_MS', 'assets', 'circuitBreakerCooldownMs', 'int'),
  envSpec('BANDORI_ASSETS_MANIFEST_TTL_HOURS', 'assets', 'manifestTtlHours', 'int'),
  // ai
  envSpec('BANDORI_LLM_BASE_URL', 'ai', 'baseUrl', 'string'),
  envSpec('BANDORI_LLM_API_KEY', 'ai', 'apiKey', 'string'),
  envSpec('BANDORI_LLM_MODEL', 'ai', 'model', 'string'),
  envSpec('BANDORI_LLM_FALLBACK_MODELS', 'ai', 'fallbackModels', 'csv'),
  envSpec('BANDORI_AI_PIPELINE', 'ai', 'pipeline', 'string'),
  envSpec('BANDORI_PERSONA_DIR', 'ai', 'personaDir', 'string'),
  envSpec('BANDORI_LLM_STAGE_MODELS', 'ai', 'stageModels', 'json'),
  envSpec('BANDORI_AI_ENABLE_POLISH', 'ai', 'enablePolish', 'bool'),
  envSpec('BANDORI_AI_ENABLE_VOICE_DIRECTION', 'ai', 'enableVoiceDirection', 'bool'),
  envSpec('BANDORI_AI_ENABLE_DIRECTOR_REVIEW', 'ai', 'enableDirectorReview', 'bool'),
  // rag
  envSpec('BANDORI_RAG_ENABLED', 'rag', 'enabled', 'bool'),
  envSpec('BANDORI_EMBEDDING_BASE_URL', 'rag', 'embeddingBaseUrl', 'string'),
  envSpec('BANDORI_EMBEDDING_API_KEY', 'rag', 'embeddingApiKey', 'string'),
  envSpec('BANDORI_EMBEDDING_MODEL', 'rag', 'embeddingModel', 'string'),
  envSpec('BANDORI_EMBEDDING_DIMENSIONS', 'rag', 'embeddingDimensions', 'int'),
  envSpec('BANDORI_EMBEDDING_QUERY_INSTRUCT', 'rag', 'embeddingQueryInstruct', 'string'),
  envSpec('BANDORI_RAG_RERANK_ENABLED', 'rag', 'rerankEnabled', 'bool'),
  envSpec('BANDORI_RERANK_BASE_URL', 'rag', 'rerankBaseUrl', 'string'),
  envSpec('BANDORI_RERANK_API_KEY', 'rag', 'rerankApiKey', 'string'),
  envSpec('BANDORI_RERANK_MODEL', 'rag', 'rerankModel', 'string'),
  envSpec('BANDORI_RERANK_ENDPOINT_PATH', 'rag', 'rerankEndpointPath', 'string'),
  envSpec('BANDORI_RAG_CANDIDATE_POOL', 'rag', 'candidatePool', 'int'),
  envSpec('BANDORI_RAG_INCLUDE_PERSONAS', 'rag', 'includePersonas', 'bool'),
  envSpec('BANDORI_RAG_LORE_DIRS', 'rag', 'loreDirs', 'csv'),
  envSpec('BANDORI_RAG_DIALOGUE_DIRS', 'rag', 'dialogueDirs', 'csv'),
  envSpec('BANDORI_RAG_CACHE_PATH', 'rag', 'cachePath', 'string'),
  // tts
  envSpec('BANDORI_TTS_PROVIDER', 'tts', 'provider', 'string'),
  envSpec('BANDORI_TTS_BASE_URL', 'tts', 'baseUrl', 'string'),
  envSpec('BANDORI_TTS_API_KEY', 'tts', 'apiKey', 'string'),
  envSpec('BANDORI_TTS_CONCURRENCY', 'tts', 'concurrency', 'int'),
  envSpec('BANDORI_TTS_LOOKAHEAD', 'tts', 'lookahead', 'int'),
  envSpec('BANDORI_TTS_TIMBRE_LOCK', 'tts', 'timbreLockMode', 'string'),
  envSpec('BANDORI_TTS_ONESHOT_CONFIG', 'tts', 'oneshotConfigPath', 'string'),
  envSpec('BANDORI_TTS_VARIANT', 'tts', 'variant', 'string'),
  envSpec('BANDORI_TTS_DURATION_SCALE', 'tts', 'durationScale', 'float'),
  envSpec('BANDORI_TTS_CHUNK_MIN_CHARS', 'tts', 'chunkMinChars', 'int'),
  envSpec('BANDORI_TTS_CHUNKING_ENABLED', 'tts', 'chunkingEnabled', 'bool'),
  envSpec('BANDORI_TTS_CLARITY_STYLE', 'tts', 'clarityStyleEnabled', 'bool'),
  envSpec('BANDORI_TTS_DEFAULT_STYLE_CAPTION', 'tts', 'defaultStyleCaption', 'string'),
  envSpec('BANDORI_TTS_NUM_CANDIDATES', 'tts', 'numCandidates', 'int'),
  envSpec('BANDORI_TTS_T_SCHEDULE_MODE', 'tts', 'tScheduleMode', 'string'),
  envSpec('BANDORI_TTS_NUM_STEPS', 'tts', 'numSteps', 'int'),
  envSpec('BANDORI_TTS_STYLE_CAPTION', 'tts', 'styleCaption', 'string'),
  envSpec('BANDORI_TTS_VOICE_CAPTION', 'tts', 'voiceCaption', 'string'),
  envSpec('BANDORI_TTS_LORA_ADAPTER', 'tts', 'loraAdapter', 'string'),
  envSpec('BANDORI_TTS_SEED', 'tts', 'seed', 'int'),
  envSpec('BANDORI_TTS_CFG_SCALE_TEXT', 'tts', 'cfgScaleText', 'float'),
  envSpec('BANDORI_TTS_CFG_SCALE_SPEAKER', 'tts', 'cfgScaleSpeaker', 'float'),
  envSpec('BANDORI_TTS_CFG_SCALE_VOICE', 'tts', 'cfgScaleVoice', 'float'),
  envSpec('BANDORI_TTS_CFG_SCALE_STYLE', 'tts', 'cfgScaleStyle', 'float'),
  envSpec('BANDORI_TTS_CFG_SCALE_TAG', 'tts', 'cfgScaleTag', 'float'),
  envSpec('BANDORI_TTS_SPEAKER_KV_SCALE', 'tts', 'speakerKvScale', 'float'),
  envSpec('BANDORI_TTS_SPEAKER_KV_MIN_T', 'tts', 'speakerKvMinT', 'float'),
];

/** Normalize CLI/server aliases before Zod validates `tts.variant`. */
function normalizeTtsVariantEnv(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'v5_mf' || normalized === 'v5-small-mf') return 'v5-mf';
  if (normalized === 'v5' || normalized === 'v5_rf' || normalized === 'v5-small') return 'v5-rf';
  if (normalized === 'v5-mf' || normalized === 'v5-rf' || normalized === 'v4') return normalized;
  return value;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const FALSY = new Set(['0', 'false', 'no', 'off']);

export function parseEnvBoolean(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (TRUTHY.has(normalized)) return true;
  if (FALSY.has(normalized)) return false;
  throw new Error('Invalid boolean env value (expected true/false or 1/0)');
}

export function parseEnvValue(raw: string, kind: EnvValueKind): unknown {
  const trimmed = raw.trim();
  switch (kind) {
    case 'string':
      return trimmed;
    case 'int': {
      if (!/^[+-]?\d+$/.test(trimmed)) {
        throw new Error('Invalid integer env value (expected base-10 integer)');
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error('Invalid integer env value (outside safe integer range)');
      }
      return parsed;
    }
    case 'float': {
      const parsed = Number(trimmed);
      if (trimmed === '' || !Number.isFinite(parsed)) {
        throw new Error('Invalid numeric env value');
      }
      return parsed;
    }
    case 'bool':
      return parseEnvBoolean(trimmed);
    case 'csv':
      return trimmed.length === 0
        ? []
        : trimmed
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    case 'regionCsv': {
      const parts = trimmed
        .split(',')
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part.length > 0);
      for (const part of parts) {
        if (!RegionTagSchema.safeParse(part).success) {
          throw new Error('Invalid region tag in env');
        }
      }
      return parts;
    }
    case 'json': {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        // Never echo JSON.parse snippets: env values may contain credentials.
        throw new Error('Invalid JSON env value');
      }
    }
  }
}

type ConfigDraft = Record<string, Record<string, unknown>>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneDraft(config: BandoriConfig): ConfigDraft {
  return JSON.parse(JSON.stringify(config)) as ConfigDraft;
}

/** Apply `BANDORI_GPU_PROFILE` / `BANDORI_MEMORY_PROFILE` presets on top of `base`. */
export function applyBandoriPresets(
  base: BandoriConfig,
  env: Record<string, string | undefined>,
): BandoriConfig {
  const draft = cloneDraft(base);

  const gpu = env[PRESET_ENV_VARS.gpuProfile]?.trim().toLowerCase();
  if (gpu !== undefined && (GPU_PROFILES as readonly string[]).includes(gpu)) {
    Object.assign(draft.video ?? {}, GPU_PROFILE_PRESETS[gpu as GpuProfile].video ?? {});
  }

  const memory = env[PRESET_ENV_VARS.memoryProfile]?.trim().toLowerCase();
  if (memory !== undefined && (MEMORY_PROFILES as readonly string[]).includes(memory)) {
    Object.assign(draft.render ?? {}, MEMORY_PROFILE_PRESETS[memory as MemoryProfile].render ?? {});
  }

  return BandoriConfigSchema.parse(draft);
}

/**
 * Apply fine-grained `BANDORI_*` env overrides (highest precedence).
 * Empty / whitespace-only values are treated as "unset".
 */
export function applyBandoriEnv(
  base: BandoriConfig,
  env: Record<string, string | undefined>,
): BandoriConfig {
  const draft = cloneDraft(base);

  for (const spec of BANDORI_ENV_SPECS) {
    const raw = env[spec.env];
    if (raw === undefined || raw.trim() === '') continue;
    const [section, key] = spec.path;
    const target = draft[section];
    if (target === undefined) continue;
    let parsed: unknown;
    try {
      parsed = parseEnvValue(raw, spec.kind);
    } catch (error) {
      throw new Error(
        `Invalid value for ${spec.env}: ${error instanceof Error ? error.message : 'invalid env value'}`,
      );
    }
    if (section === 'ai' && key === 'stageModels' && isPlainRecord(parsed)) {
      const current = isPlainRecord(target[key]) ? target[key] : {};
      const merged: Record<string, unknown> = { ...current };
      for (const [stage, override] of Object.entries(parsed)) {
        merged[stage] =
          isPlainRecord(merged[stage]) && isPlainRecord(override)
            ? { ...merged[stage], ...override }
            : override;
      }
      target[key] = merged;
    } else if (section === 'tts' && key === 'variant') {
      target[key] = normalizeTtsVariantEnv(parsed);
    } else if (section === 'tts' && key === 'tScheduleMode' && typeof parsed === 'string') {
      target[key] = parsed.trim().toLowerCase();
    } else {
      target[key] = parsed;
    }
  }

  const render = draft.render;
  if (render !== undefined && typeof render.pboRingSize === 'number') {
    render.pboRingSize = clampPboRingSize(render.pboRingSize);
  }

  return BandoriConfigSchema.parse(draft);
}

/** Full env pass: presets first, then fine-grained `BANDORI_*` overrides. */
export function applyBandoriEnvironment(
  base: BandoriConfig,
  env: Record<string, string | undefined>,
): BandoriConfig {
  return applyBandoriEnv(applyBandoriPresets(base, env), env);
}
