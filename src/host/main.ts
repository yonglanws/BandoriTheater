/**
 * BandoriTheater host entrypoint.
 *
 * Wires every host subsystem together and hands the resulting services to the
 * Express API:
 *
 *   config (`loadBandoriConfig`) → assets (`createAssetCache`) → catalog
 *   (`createCatalogService` over `cache/catalog`) → RAG (`Sq8VectorIndex`)
 *   → AI (`createLlmClient` + staged harness / linter) → TTS (`TtsClient`)
 *   → `RenderPool` → `createHostApiServer`.
 *
 * The native export / Rust-bridge module (`src/host/export/*`) is built by a
 * sibling worker. `main.ts` only depends on the structural
 * {@link ExportBridgeAdapter} contract and loads it dynamically, so this file
 * compiles and boots (catalog + story + TTS + HTTP) before that module lands
 * and picks it up automatically once it does.
 *
 * Graceful shutdown: `SIGINT` / `SIGTERM` → `beginDrain()` (`503 draining` on
 * new exports) → abort in-flight LLM calls (15 s budget) → wait for active
 * exports (120 s budget) → stop the pool, close the HTTP server, dispose the
 * adapter.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CATALOG_FILES,
  ModelManifestEntrySchema,
  type ModelManifestEntry,
} from '../common/assetSchema.js';
import type { Diagnostic, HealthResponse } from '../common/apiSchema.js';
import type { BandoriConfig } from '../common/configSchema.js';
import { exportGbpScenario, importGbpScenario } from '../common/bandori/gbpImporter.js';
import { DEFAULT_MAX_ON_STAGE } from '../common/bandori/lintLimits.js';
import { isSafeId, toPosixPath } from '../common/pathUtils.js';
import { StoryScriptSchema, type StoryScript } from '../common/storySchema.js';

import {
  ApiHttpError,
  HOST_API_VERSION,
  createCatalogService,
  createExportJobService,
  createHostApiServer,
  createSseHub,
  generateBridgeToken,
  validateStoryWithZod,
  type ApiLogger,
  type CatalogService,
  type ExportExecutor,
  type HealthProvider,
  type HostApiServer,
  type HostApiServices,
  type StoryService,
} from './api/index.js';
import {
  buildCatalog,
  createAssetCache,
  loadCatalog,
  loadDefaultCatalogSemantics,
  readJsonFile,
  type AssetCache,
} from './assets/index.js';
import {
  isInsecureWildcardBind,
  loadBandoriConfig,
  safeConfigSummary,
  type EnvRecord,
} from './config/index.js';
import { RenderPool, type RenderWorkerFactory } from './pool/index.js';
import { startStaleTempSweeper } from './api/tempSweep.js';
import {
  BandoriRagRetriever,
  chunkPersonaMarkdown,
  EmbeddingClient,
  RerankClient,
  Sq8VectorIndex,
} from './rag/index.js';
import {
  TtsClient,
  loadBangOneshotRegistry,
  type OneshotBangRegistry,
  type TtsVoiceProfile,
} from './tts/index.js';
import {
  createLlmClient,
  generateAgentBandoriStory,
  generateLongBandoriStory,
  generateSingleBandoriStory,
  generateStagedStory,
  lintStoryScript,
  loadDefaultPersonas,
  loadPersonaDir,
  repairStoryScriptDeterministically,
  reviseBandoriStory,
  type BandoriLinterOptions,
  type LlmClient,
  type LintReport,
  type PersonaEntry,
  type StagedAssetCatalog,
} from './ai/index.js';

// ---------------------------------------------------------------------------
// Export / Rust-bridge adapter (optional, loaded dynamically)
// ---------------------------------------------------------------------------

export type ExportBridgeMode = HealthResponse['rustExporter']['mode'];

/** Everything an export-bridge adapter needs to boot. */
export interface ExportAdapterContext {
  readonly config: BandoriConfig;
  /** Absolute asset cache root (`<cwd>/<assets.cacheDir>`). */
  readonly cacheRoot: string;
  /** Absolute export output directory (`<cwd>/<export.outputDir>`). */
  readonly outputDir: string;
  /** Absolute renderer build directory (`<cwd>/dist/renderer`). */
  readonly rendererDir: string;
  /** Per-boot bridge token guarding `/bridge/ws` and `/bridge/rs-stream`. */
  readonly bridgeToken: string;
  readonly logger: ApiLogger;
  readonly assetCache?: AssetCache;
  readonly tts?: TtsClient;
  readonly oneshotRegistry?: OneshotBangRegistry | null;
}

/**
 * Structural contract between the host and the native export / Rust bridge.
 *
 * `createWorker` is optional (the pool falls back to its inert default worker);
 * `execute` drives `POST /api/v1/export` jobs.
 */
/**
 * Singleton-browser adapters (`hasWorkerFactory === false`) recycle the real
 * browser inside the adapter itself, so RenderPool's fake per-worker recycle is
 * disabled (`workerRecycleExports: 0`). Never mutates `render`.
 */
export function resolvePoolRenderConfig(
  render: BandoriConfig['render'],
  hasWorkerFactory: boolean,
): BandoriConfig['render'] {
  if (hasWorkerFactory) return render;
  return { ...render, workerRecycleExports: 0 };
}

export interface ExportBridgeAdapter {
  readonly mode: ExportBridgeMode;
  readonly available: boolean;
  readonly version?: string;
  readonly createWorker?: RenderWorkerFactory;
  readonly execute: ExportExecutor;
  getRenderStats?(): {
    activeTasks: number;
    completedSinceBrowserRestart: number;
    browserAlive: boolean;
    browserPid?: number;
  };
  dispose?(): Promise<void> | void;
}

export type ExportAdapterFactory = (
  context: ExportAdapterContext,
) => ExportBridgeAdapter | null | Promise<ExportBridgeAdapter | null>;

/**
 * Dynamic import specifier for the sibling-worker module. Typed as `string`
 * (not a literal) so TypeScript never tries to resolve a module that may not
 * exist yet.
 */
const EXPORT_ADAPTER_MODULE: string = './export/adapter.js';
const EXPORT_ADAPTER_FACTORY = 'createExportBridgeAdapter';

/**
 * Try to load the export-bridge adapter. Returns `null` when the module is not
 * present yet or does not export the factory — the host still boots and the
 * export routes answer `503 missing_sdk`.
 */
export async function loadExportAdapter(
  context: ExportAdapterContext,
): Promise<ExportBridgeAdapter | null> {
  let module: Record<string, unknown>;
  try {
    module = (await import(EXPORT_ADAPTER_MODULE)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const factory = module[EXPORT_ADAPTER_FACTORY];
  if (typeof factory !== 'function') return null;
  try {
    return (await (factory as ExportAdapterFactory)(context)) ?? null;
  } catch (error) {
    context.logger.warn(`[host] export adapter failed to initialise: ${describeError(error)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Runtime wiring
// ---------------------------------------------------------------------------

export interface HostRuntimeOptions {
  /** Pre-parsed config (skips `loadBandoriConfig`). */
  readonly config?: BandoriConfig;
  readonly env?: EnvRecord;
  readonly cwd?: string;
  /** Explicit adapter; `undefined` = try to load, `null` = disable export. */
  readonly adapter?: ExportBridgeAdapter | null;
  readonly logger?: ApiLogger;
}

export interface HostRuntime {
  readonly config: BandoriConfig;
  readonly logger: ApiLogger;
  readonly server: HostApiServer;
  readonly pool: RenderPool;
  readonly tts: TtsClient;
  readonly llm: LlmClient;
  readonly assetCache: AssetCache;
  readonly catalog: CatalogService;
  readonly ragIndex: Sq8VectorIndex | null;
  readonly ragRetriever: BandoriRagRetriever | null;
  readonly personas: readonly PersonaEntry[];
  readonly adapter: ExportBridgeAdapter | null;
  readonly bridgeToken: string;
  /** Stop the pool, close the HTTP server and dispose the adapter (idempotent). */
  close(): Promise<void>;
}

const consoleLogger: ApiLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `cache/rag/corpus.sq8.bin` — written by the corpus ingestion tool. */
export const RAG_INDEX_RELATIVE_PATH = path.posix.join('rag', 'corpus.sq8.bin');

/** Load the `'BDTH'` SQ8 index when it exists; corrupt files are logged + ignored. */
async function loadRagIndex(filePath: string, logger: ApiLogger): Promise<Sq8VectorIndex | null> {
  try {
    await fs.access(filePath);
  } catch {
    return null;
  }
  try {
    const index = await Sq8VectorIndex.load(filePath);
    logger.info(`[host] rag index loaded: ${index.size} chunk(s), ${index.dims} dims`);
    return index;
  } catch (error) {
    logger.warn(`[host] rag index ignored (${filePath}): ${describeError(error)}`);
    return null;
  }
}

/** `cache/catalog/models/{bundleKey}.json` → validated manifest, or `null`. */
export async function loadModelManifest(
  catalogDir: string,
  bundleKey: string,
): Promise<ModelManifestEntry | null> {
  if (!isSafeId(bundleKey)) return null;
  const manifestPath = path.join(catalogDir, CATALOG_FILES.modelsDir, `${bundleKey}.json`);
  const raw = await readJsonFile<unknown>(manifestPath);
  if (raw === null) return null;
  const parsed = ModelManifestEntrySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Lint diagnostics → API diagnostics (`ruleId` becomes `code`). */
function lintToDiagnostics(report: LintReport): Diagnostic[] {
  return report.diagnostics.map((diagnostic) => ({
    severity: diagnostic.severity,
    code: diagnostic.ruleId,
    message: diagnostic.message,
    ...(diagnostic.beatId === undefined ? {} : { beatId: diagnostic.beatId }),
  }));
}

function groupOutfitsByCharacter(
  outfits: readonly { readonly characterId: number; readonly bundleKey: string }[],
): Record<number, string[]> {
  const grouped: Record<number, string[]> = {};
  for (const outfit of outfits) {
    (grouped[outfit.characterId] ??= []).push(outfit.bundleKey);
  }
  return grouped;
}

/** Narrow the catalog service into the Stage 2 asset choice lists (with cached model manifests keyed by `bundleKey`). */
async function buildStagedCatalog(
  catalog: CatalogService,
  catalogDir?: string,
): Promise<StagedAssetCatalog> {
  const [backgrounds, bgm, se, outfits, characters] = await Promise.all([
    catalog.backgrounds(),
    catalog.bgm(),
    catalog.se(),
    catalog.outfits(),
    catalog.characters(),
  ]);
  const displayNames: Record<number, string> = {};
  for (const character of characters) {
    displayNames[character.id] = character.name.displayCn || character.name.jp;
  }
  const models: Record<
    string,
    { motions: string[]; expressions: string[]; idleExpressionName?: string }
  > = {};
  if (catalogDir !== undefined) {
    try {
      const entries = await fs.readdir(path.join(catalogDir, CATALOG_FILES.modelsDir));
      const bundleKeys = entries
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length));
      await Promise.all(
        bundleKeys.map(async (bundleKey) => {
          try {
            const manifest = await catalog.model(bundleKey);
            if (manifest) {
              models[bundleKey] = {
                motions: manifest.motions,
                expressions: manifest.expressions,
                idleExpressionName: manifest.idleExpressionName,
              };
            }
          } catch {
            // Skip unreadable manifest file.
          }
        }),
      );
    } catch {
      // models dir not populated yet.
    }
  }
  return {
    backgrounds: backgrounds.map((entry) => ({
      bgId: entry.bgId,
      bundleKey: entry.bundleKey,
      label: entry.labelCn,
      moodTags: entry.moodTags,
    })),
    bgm: bgm.map((entry) => ({
      id: entry.id,
      title: entry.title.cn ?? entry.title.jp,
      moodTags: entry.moodTags,
    })),
    se: se.map((entry) => entry.id),
    outfits: groupOutfitsByCharacter(outfits),
    models,
    displayNames,
  };
}

/** Asset-validity options for the linter; empty lists never constrain a story. */
export async function buildLintOptions(catalog: CatalogService): Promise<BandoriLinterOptions> {
  try {
    const [backgrounds, bgm, se, outfits] = await Promise.all([
      catalog.backgrounds(),
      catalog.bgm(),
      catalog.se(),
      catalog.outfits(),
    ]);
    const validCostumes = groupOutfitsByCharacter(outfits);
    return {
      maxOnStage: DEFAULT_MAX_ON_STAGE,
      ...(backgrounds.length > 0 ? { validBgIds: backgrounds.map((entry) => entry.bgId) } : {}),
      ...(bgm.length > 0 ? { validBgmIds: bgm.map((entry) => entry.id) } : {}),
      ...(se.length > 0
        ? { validSe: [...new Set(se.flatMap((entry) => [entry.id, entry.seName]))] }
        : {}),
      ...(Object.keys(validCostumes).length > 0 ? { validCostumes } : {}),
    };
  } catch {
    return { maxOnStage: DEFAULT_MAX_ON_STAGE };
  }
}

export function buildStoryService(
  catalog: CatalogService,
  llm: LlmClient,
  ragIndex: Sq8VectorIndex | null,
  assetCache?: AssetCache,
  catalogDir?: string,
  logger: ApiLogger = consoleLogger,
  storiesDir?: string,
  ragRetriever?: BandoriRagRetriever | null,
  personas: readonly PersonaEntry[] = [],
  aiOptions: {
    pipeline?: 'staged' | 'agent' | 'single';
    enablePolish?: boolean;
    enableVoiceDirection?: boolean;
    enableDirectorReview?: boolean;
    cacheRoot?: string;
    ttsVariant?: string;
  } = {},
): StoryService {
  const memoryStories = new Map<string, StoryScript>();
  const MAX_MEMORY_STORIES = 200;

  const rememberStory = async (story: StoryScript): Promise<void> => {
    memoryStories.delete(story.id);
    memoryStories.set(story.id, story);
    while (memoryStories.size > MAX_MEMORY_STORIES) {
      const oldestKey = memoryStories.keys().next().value;
      if (oldestKey === undefined) break;
      memoryStories.delete(oldestKey);
    }
    if (storiesDir !== undefined && isSafeId(story.id)) {
      try {
        await fs.mkdir(storiesDir, { recursive: true });
        await fs.writeFile(
          path.join(storiesDir, `${story.id}.json`),
          JSON.stringify(story, null, 2),
          'utf8',
        );
      } catch (error) {
        logger.warn(`[story] failed to persist ${story.id}: ${describeError(error)}`);
      }
    }
  };

  const throwIfRequestAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
    }
  };

  return {
    async generate(request, context) {
      const signal = context?.signal;
      if (!llm.available) {
        throw new ApiHttpError(
          503,
          'missing_sdk',
          'LLM is not configured (set BANDORI_LLM_BASE_URL and BANDORI_LLM_MODEL)',
        );
      }
      throwIfRequestAborted(signal);
      const [backgrounds, bgm, se, outfits] = await Promise.all([
        catalog.backgrounds(),
        catalog.bgm(),
        catalog.se(),
        catalog.outfits(),
      ]);
      throwIfRequestAborted(signal);
      const activePipeline = request.mode ?? aiOptions.pipeline ?? 'staged';
      // TTS `ttsVariant` scope note: `agent`, `single`, and the non-long-harness `staged`
      // branch below are script-authoring-only pipelines — they do NOT run a TTS
      // translation/direction stage (`attachJapaneseTtsDirection` / `directBandoriVoices`)
      // and leave `voice.textOverride` unset. Their LLM call schedules and tests assume
      // no extra TTS pass, so `ttsVariant` is intentionally not plumbed into them.
      // `ttsVariant` IS wired end-to-end where TTS stages exist:
      // - long-story Pass 5 (`attachJapaneseTtsDirection`) & Pass 5.2 (`directBandoriVoices`)
      //   and `revise` receive `aiOptions.ttsVariant` (= `config.tts.variant` in `startHost`);
      // - export (`adapter.ts`) and `TtsClient` apply `config.tts.variant` for voice
      //   resolution, tag/emoji sanitization, `style_caption`/`voice_caption` resolution,
      //   and step/CFG/LoRA/speaker_kv gating.
      if (activePipeline === 'agent') {
        const agentRes = await generateAgentBandoriStory({
          prompt: request.prompt,
          llm,
          catalog: { backgrounds, bgm, se, outfits },
          ...(personas.length === 0 ? {} : { personas }),
          ...(ragRetriever === null || ragRetriever === undefined ? {} : { ragRetriever }),
          ...(request.bandIds === undefined ? {} : { bandIds: request.bandIds }),
          ...(request.language === undefined ? {} : { language: request.language }),
          ...(request.targetDurationSec === undefined
            ? {}
            : { targetDurationSec: request.targetDurationSec }),
          ...(aiOptions.cacheRoot === undefined ? {} : { cacheRoot: aiOptions.cacheRoot }),
          ...(signal === undefined ? {} : { signal }),
        });
        if (agentRes.warnings.length > 0) {
          logger.warn(`[story/agent] ${agentRes.story.id}: ${agentRes.warnings.join('; ')}`);
        }
        throwIfRequestAborted(signal);
        await rememberStory(agentRes.story);
        return {
          story: agentRes.story,
          diagnostics: lintToDiagnostics(agentRes.lint),
          ragHits: [],
        };
      }
      if (activePipeline === 'single') {
        const singleRes = await generateSingleBandoriStory({
          prompt: request.prompt,
          llm,
          catalog: { backgrounds, bgm, se, outfits },
          ...(personas.length === 0 ? {} : { personas }),
          ...(ragRetriever === null || ragRetriever === undefined ? {} : { ragRetriever }),
          ...(request.bandIds === undefined ? {} : { bandIds: request.bandIds }),
          ...(request.language === undefined ? {} : { language: request.language }),
          ...(request.targetDurationSec === undefined
            ? {}
            : { targetDurationSec: request.targetDurationSec }),
          ...(signal === undefined ? {} : { signal }),
        });
        throwIfRequestAborted(signal);
        await rememberStory(singleRes.story);
        return {
          story: singleRes.story,
          diagnostics: lintToDiagnostics(singleRes.lint),
          ragHits: [],
        };
      }

      const useLongHarness = backgrounds.length > 0 && outfits.length > 0;
      if (useLongHarness) {
        const targetLines =
          request.targetDurationSec === undefined
            ? undefined
            : Math.max(6, Math.min(130, Math.round(request.targetDurationSec / 3.8)));
        const longRes = await generateLongBandoriStory({
          prompt: request.prompt,
          llm,
          catalog: { backgrounds, bgm, se, outfits },
          ...(request.bandIds === undefined ? {} : { bandIds: request.bandIds }),
          ...(request.language === undefined ? {} : { language: request.language }),
          ...(targetLines === undefined ? {} : { targetLines }),
          ...(ragIndex === null ? {} : { exemplarSource: ragIndex }),
          ...(ragRetriever === null || ragRetriever === undefined ? {} : { ragRetriever }),
          ...(personas.length === 0 ? {} : { personas }),
          enablePolish: aiOptions.enablePolish ?? false,
          enableVoiceDirection: aiOptions.enableVoiceDirection ?? false,
          enableDirectorReview: aiOptions.enableDirectorReview ?? false,
          ...(aiOptions.cacheRoot === undefined ? {} : { cacheRoot: aiOptions.cacheRoot }),
          ...(aiOptions.ttsVariant === undefined ? {} : { ttsVariant: aiOptions.ttsVariant }),
          ...(signal === undefined ? {} : { signal }),
          ...(assetCache === undefined
            ? {}
            : {
                ensureModelManifest: (bundleKey: string, signal?: AbortSignal) =>
                  assetCache.ensureModelManifest(bundleKey, signal === undefined ? {} : { signal }),
              }),
        });
        if (longRes.warnings.length > 0) {
          logger.warn(
            `[story] ${longRes.story.id} warnings (${longRes.warnings.length}): ${longRes.warnings.join('; ')}`,
          );
        }
        if (longRes.ttsReport.failedBeatIds.length > 0) {
          logger.warn(
            `[story] ${longRes.story.id} JP TTS untranslated (${longRes.ttsReport.failedBeatIds.length}): ${longRes.ttsReport.failedBeatIds.join(', ')}`,
          );
        }
        throwIfRequestAborted(signal);
        await rememberStory(longRes.story);
        return {
          story: longRes.story,
          diagnostics: lintToDiagnostics(longRes.lint),
          ragHits: longRes.exemplars.map((exemplar) => ({
            id: exemplar.id,
            score: exemplar.score,
            ...(exemplar.scenarioId === '' ? {} : { source: exemplar.scenarioId }),
            text: exemplar.text,
          })),
        };
      }
      const result = await generateStagedStory({
        prompt: request.prompt,
        llm,
        catalog: await buildStagedCatalog(catalog, catalogDir),
        ...(request.bandIds === undefined ? {} : { bandIds: request.bandIds }),
        ...(request.language === undefined ? {} : { language: request.language }),
        ...(request.targetDurationSec === undefined
          ? {}
          : { targetDurationSec: request.targetDurationSec }),
        ...(ragIndex === null ? {} : { exemplarSource: ragIndex }),
        ...(ragRetriever === null || ragRetriever === undefined ? {} : { ragRetriever }),
        ...(personas.length === 0 ? {} : { personas }),
        ...(signal === undefined ? {} : { signal }),
      });
      throwIfRequestAborted(signal);
      await rememberStory(result.story);
      return {
        story: result.story,
        diagnostics: lintToDiagnostics(result.lint),
        ragHits: result.exemplars.map((exemplar) => ({
          id: exemplar.id,
          score: exemplar.score,
          ...(exemplar.scenarioId === '' ? {} : { source: exemplar.scenarioId }),
          text: exemplar.text,
        })),
      };
    },

    async revise(request, context) {
      const signal = context?.signal;
      if (!llm.available) {
        throw new ApiHttpError(
          503,
          'missing_sdk',
          'LLM is not configured (set BANDORI_LLM_BASE_URL and BANDORI_LLM_MODEL)',
        );
      }
      throwIfRequestAborted(signal);
      const lintOptions = await buildLintOptions(catalog);
      throwIfRequestAborted(signal);
      const revised = await reviseBandoriStory({
        story: request.story,
        instruction: request.instruction,
        llm,
        ...(personas.length === 0 ? {} : { personas }),
        lintOptions,
        ...(aiOptions.ttsVariant === undefined ? {} : { ttsVariant: aiOptions.ttsVariant }),
        ...(signal === undefined ? {} : { signal }),
      });
      throwIfRequestAborted(signal);
      await rememberStory(revised.story);
      const extraDiagnostics: Diagnostic[] = [
        ...revised.warnings.map((message) => ({
          severity: 'WARN' as const,
          code: 'REVISE_WARNING',
          message,
        })),
        ...revised.ttsUntranslatedBeatIds.map((beatId) => ({
          severity: 'WARN' as const,
          code: 'TTS_UNTRANSLATED',
          message: `Revised line ${beatId} could not be translated to Japanese; left untranslated rather than reading stale text`,
          beatId,
        })),
      ];
      return {
        story: revised.story,
        diagnostics: [...lintToDiagnostics(revised.lint), ...extraDiagnostics],
      };
    },

    async validate(request) {
      const parsed = StoryScriptSchema.safeParse(request.story);
      if (!parsed.success) return validateStoryWithZod(request.story);
      const options = await buildLintOptions(catalog);
      const report = lintStoryScript(parsed.data, options);
      const originalDiagnostics = lintToDiagnostics(report);
      // Repair unconditionally so diagnostics reflect post-repair hygiene; HTTP fields
      // stay locked: `diagnostics` = original lint, `repairedStory` only when original failed.
      const repaired = repairStoryScriptDeterministically(parsed.data, options);
      const after = lintStoryScript(repaired.story, options);
      if (report.ok) return { valid: after.ok, diagnostics: originalDiagnostics };
      return {
        valid: after.ok,
        diagnostics: originalDiagnostics,
        repairedDiagnostics: lintToDiagnostics(after),
        repairedStory: repaired.story,
      };
    },

    async importGbp(request) {
      const result = importGbpScenario(request.gbpJson);
      await rememberStory(result.story);
      return { story: result.story, warnings: result.warnings };
    },

    async exportGbp(request) {
      return exportGbpScenario(request.story);
    },

    async get(id) {
      const cached = memoryStories.get(id);
      if (cached !== undefined) return cached;
      if (storiesDir === undefined || !isSafeId(id)) return null;
      const filePath = path.join(storiesDir, `${id}.json`);
      try {
        const parsed = StoryScriptSchema.safeParse(await readJsonFile<unknown>(filePath));
        if (!parsed.success) return null;
        memoryStories.set(id, parsed.data);
        return parsed.data;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Build a fully wired host runtime without binding a socket. Tests can inject
 * a config / adapter; production calls this through {@link main}.
 */
export async function createHostRuntime(options: HostRuntimeOptions = {}): Promise<HostRuntime> {
  const cwd = options.cwd ?? process.cwd();
  const logger = options.logger ?? consoleLogger;

  const loaded =
    options.config === undefined
      ? loadBandoriConfig({ cwd, ...(options.env === undefined ? {} : { env: options.env }) })
      : null;
  const config = loaded?.config ?? options.config;
  if (config === undefined) throw new Error('createHostRuntime: no configuration available');

  const safe = safeConfigSummary(config, loaded?.sources);
  logger.info(
    `[host] config: yaml=${safe.sources.configPath ?? 'none'} env=${safe.sources.envFilePath ?? 'none'} ` +
      `gpu=${safe.sources.gpuProfile ?? 'none'} memory=${safe.sources.memoryProfile ?? 'none'}`,
  );
  if (isInsecureWildcardBind(config)) {
    logger.warn(
      `[host] server.host=${config.server.host} is a wildcard bind with no apiKey — set BANDORI_API_KEY`,
    );
  }

  // ---- Assets + catalog ----------------------------------------------------
  const cacheRoot = path.resolve(cwd, config.assets.cacheDir);
  const catalogDir = path.join(cacheRoot, 'catalog');
  const assetsCacheRel = toPosixPath(path.relative(cwd, path.join(cacheRoot, 'assets')));
  const outputDir = path.resolve(cwd, config.export.outputDir);
  const rendererDir = path.resolve(cwd, 'dist', 'renderer');

  const assetCache = createAssetCache({
    cacheDir: assetsCacheRel,
    clientOptions: {
      regionFallback: config.assets.regionFallback,
      maxConcurrent: config.assets.maxConcurrent,
      minIntervalMs: config.assets.minIntervalMs,
      maxRetries: config.assets.maxRetries,
      circuitBreakerFailures: config.assets.circuitBreakerFailures,
      circuitBreakerCooldownMs: config.assets.circuitBreakerCooldownMs,
    },
  });

  const catalog = createCatalogService({
    load: () => loadCatalog(catalogDir),
    refresh: async () =>
      buildCatalog(assetCache.client, {
        catalogDir,
        regions: config.assets.regionFallback,
        semantics: await loadDefaultCatalogSemantics(),
      }),
    loadModel: (bundleKey) => loadModelManifest(catalogDir, bundleKey),
  });

  // ---- Personas & RAG retriever -------------------------------------------
  const configuredPersonaDir = config.ai.personaDir.trim();
  const resolvedPersonaDir =
    configuredPersonaDir === '' ? '' : path.resolve(cwd, configuredPersonaDir);
  const loadedFromConfigured = resolvedPersonaDir === '' ? [] : loadPersonaDir(resolvedPersonaDir);
  const personas: PersonaEntry[] =
    loadedFromConfigured.length > 0 ? loadedFromConfigured : loadDefaultPersonas(cwd);

  const ragIndexPath =
    config.rag.cachePath.trim() !== ''
      ? path.resolve(cwd, config.rag.cachePath.trim())
      : path.join(cacheRoot, RAG_INDEX_RELATIVE_PATH);
  let ragIndex = config.rag.enabled ? await loadRagIndex(ragIndexPath, logger) : null;

  // Ensure built-in persona lore is searchable even if the disk index predates persona ingestion.
  if (config.rag.enabled && config.rag.includePersonas && personas.length > 0) {
    if (ragIndex === null) {
      ragIndex = new Sq8VectorIndex(1);
    }
    const hasPersonaChunks = ragIndex.records.some((r) => r.metadata.kind === 'persona');
    if (!hasPersonaChunks) {
      for (const persona of personas) {
        const chunks = chunkPersonaMarkdown(persona.prompt, {
          sourceFile: persona.source,
          ...(persona.characterId === undefined ? {} : { characterId: persona.characterId }),
          ...(persona.bandId === undefined ? {} : { bandId: persona.bandId }),
          label: persona.name,
        });
        for (const chunk of chunks) {
          ragIndex.add(chunk, null);
        }
      }
      logger.info(`[rag] appended in-memory persona lore from ${personas.length} persona(s)`);
    }
  }

  const embedBase = config.rag.embeddingBaseUrl.trim() || config.ai.baseUrl.trim();
  const embedApiKey = config.rag.embeddingApiKey.trim() || config.ai.apiKey.trim();
  const embeddingClient =
    config.rag.enabled && embedBase !== ''
      ? new EmbeddingClient({
          enabled: config.rag.enabled,
          baseUrl: embedBase,
          apiKey: embedApiKey,
          model: config.rag.embeddingModel,
          dimensions: config.rag.embeddingDimensions,
          queryInstruct: config.rag.embeddingQueryInstruct,
          logger,
        })
      : undefined;
  const rerankBase = config.rag.rerankBaseUrl.trim() || embedBase;
  const rerankApiKey = config.rag.rerankApiKey.trim() || embedApiKey;
  const rerankClient =
    config.rag.enabled && config.rag.rerankEnabled && rerankBase !== ''
      ? new RerankClient({
          enabled: config.rag.rerankEnabled,
          baseUrl: rerankBase,
          apiKey: rerankApiKey,
          model: config.rag.rerankModel,
          endpointPath: config.rag.rerankEndpointPath,
          candidatePool: config.rag.candidatePool,
          logger,
        })
      : undefined;
  const ragRetriever =
    config.rag.enabled && ragIndex !== null
      ? new BandoriRagRetriever({
          index: ragIndex,
          ...(embeddingClient === undefined ? {} : { embeddingClient }),
          ...(rerankClient === undefined ? {} : { rerankClient }),
          candidatePool: config.rag.candidatePool,
          ...(config.rag.rerankMinScore !== undefined
            ? { rerankMinScore: config.rag.rerankMinScore }
            : {}),
          ...(config.rag.relativeDropRatio !== undefined
            ? { relativeDropRatio: config.rag.relativeDropRatio }
            : {}),
          ...(config.rag.elbowDropDelta !== undefined
            ? { elbowDropDelta: config.rag.elbowDropDelta }
            : {}),
          ...(config.rag.minPerKind !== undefined ? { minPerKind: config.rag.minPerKind } : {}),
          ...(config.rag.maxPerStory !== undefined ? { maxPerStory: config.rag.maxPerStory } : {}),
          logger,
        })
      : null;

  // ---- AI + TTS ------------------------------------------------------------
  const llm = createLlmClient(config.ai);
  let oneshotRegistry: OneshotBangRegistry | null = null;
  const voices: Record<number, TtsVoiceProfile> = {};
  const oneshotPath = config.tts.oneshotConfigPath.trim();
  if (oneshotPath !== '') {
    try {
      const resolvedOneshot = path.resolve(cwd, oneshotPath);
      oneshotRegistry = loadBangOneshotRegistry(resolvedOneshot);
      for (const characterId of oneshotRegistry.byCharacterId.keys()) {
        const profile = oneshotRegistry.resolveVoice(characterId, undefined, config.tts.variant);
        if (profile !== undefined) voices[characterId] = profile;
      }
      logger.info(
        `[tts] loaded oneshot registry (loadedCount=${oneshotRegistry.loadedCount}, recipe=${oneshotRegistry.recipe}, unmatched=${oneshotRegistry.unmatchedPersonaIds.length})`,
      );
      if (oneshotRegistry.unmatchedPersonaIds.length > 0) {
        logger.warn(
          `[tts] oneshot persona_storage unmatched persona_id(s) (${oneshotRegistry.unmatchedPersonaIds.length}): ${oneshotRegistry.unmatchedPersonaIds.slice(0, 5).join(', ')}`,
        );
      }
    } catch (error) {
      logger.warn(
        `[tts] failed to load oneshot registry "${oneshotPath}": ${describeError(error)}`,
      );
    }
  }
  const tts = new TtsClient({ config: config.tts, cacheDir: cacheRoot, voices });
  const storiesDir = path.join(cacheRoot, 'stories');
  const story = buildStoryService(
    catalog,
    llm,
    ragIndex,
    assetCache,
    catalogDir,
    logger,
    storiesDir,
    ragRetriever,
    personas,
    {
      pipeline: config.ai.pipeline,
      enablePolish: config.ai.enablePolish,
      enableVoiceDirection: config.ai.enableVoiceDirection,
      enableDirectorReview: config.ai.enableDirectorReview,
      cacheRoot,
      ttsVariant: config.tts.variant,
    },
  );

  // ---- Render pool + optional export bridge --------------------------------
  const bridgeToken = generateBridgeToken();
  const adapter =
    options.adapter === undefined
      ? await loadExportAdapter({
          config,
          cacheRoot,
          outputDir,
          rendererDir,
          bridgeToken,
          logger,
          assetCache,
          tts,
          oneshotRegistry,
        })
      : options.adapter;

  const pool = new RenderPool({
    render: resolvePoolRenderConfig(config.render, adapter?.createWorker !== undefined),
    exportJobs: config.export.exportJobs,
    ...(adapter?.createWorker === undefined ? {} : { createWorker: adapter.createWorker }),
  });
  await pool.start();

  const sse = createSseHub();
  let server: HostApiServer | null = null;
  const jobs =
    adapter === null
      ? undefined
      : createExportJobService({
          pool,
          sse,
          execute: adapter.execute,
          isDraining: () => server?.draining === true,
        });

  // ---- Health --------------------------------------------------------------
  const health: HealthProvider = async () => {
    let lastSyncedAt: string | null = null;
    let catalogReady = false;
    try {
      const summary = await catalog.summary();
      lastSyncedAt = summary.lastSyncedAt;
      catalogReady = summary.lastSyncedAt !== null;
    } catch (error) {
      logger.warn(`[host] catalog summary unavailable: ${describeError(error)}`);
    }

    const stats = pool.stats;
    const rustExporter: HealthResponse['rustExporter'] =
      adapter === null
        ? { available: false, mode: 'none' }
        : {
            available: adapter.available,
            mode: adapter.mode,
            ...(adapter.version === undefined ? {} : { version: adapter.version }),
          };

    return {
      status: catalogReady ? 'ok' : 'degraded',
      version: HOST_API_VERSION,
      draining: false,
      activeExports: stats.activeJobs,
      queuedExports: stats.queuedJobs,
      pendingExports: stats.activeJobs + stats.queuedJobs,
      renderPool: {
        browsers: stats.workerCount,
        busy: stats.activeJobs,
        concurrency: stats.concurrency,
      },
      rustExporter,
      assets: {
        catalogReady,
        cacheDir: assetsCacheRel,
        lastSyncedAt,
        cubism2SdkPresent: existsSync(path.resolve(cwd, config.render.cubism2SdkPath)),
        fontPresent: existsSync(path.resolve(cwd, config.render.fontPath)),
      },
      llm: {
        configured: llm.available,
        ...(config.ai.model.trim() === '' ? {} : { model: config.ai.model }),
      },
      tts: { provider: config.tts.provider, configured: tts.enabled },
      videoConfig: config.video,
    };
  };

  // ---- HTTP server ---------------------------------------------------------
  const services: HostApiServices = {
    health,
    catalog,
    story,
    ...(jobs === undefined ? {} : { jobs }),
  };
  server = createHostApiServer({
    config,
    services,
    sse,
    version: HOST_API_VERSION,
    rendererDir,
    cacheDir: cacheRoot,
    outputDir,
    bridgeToken,
    logger,
  });

  const httpServer = server;
  const tempSweeper = startStaleTempSweeper({
    outputDir,
    onWarn: (message) => logger.warn(message),
  });
  let closed = false;

  const runtime: HostRuntime = {
    config,
    logger,
    server: httpServer,
    pool,
    tts,
    llm,
    assetCache,
    catalog,
    ragIndex,
    ragRetriever,
    personas,
    adapter,
    bridgeToken,
    async close() {
      if (closed) return;
      closed = true;
      tempSweeper.stop();
      httpServer.beginDrain();
      llm.abortAll();
      await pool.stop();
      await httpServer.close();
      if (adapter?.dispose !== undefined) {
        try {
          await adapter.dispose();
        } catch (error) {
          logger.warn(`[host] export adapter dispose failed: ${describeError(error)}`);
        }
      }
    },
  };

  logger.info(
    `[host] runtime ready: cache=${cacheRoot} output=${outputDir} ` +
      `export=${adapter === null ? 'disabled' : adapter.mode} tts=${config.tts.provider} ` +
      `llm=${llm.available ? 'configured' : 'disabled'} ` +
      `personas=${personas.length} ` +
      `rag=${ragIndex === null ? 'off' : `${ragIndex.size}(${ragRetriever?.canDense ? 'hybrid' : 'lexical'})`}`,
  );
  return runtime;
}

// ---------------------------------------------------------------------------
// Graceful drain
// ---------------------------------------------------------------------------

export const DRAIN_DEFAULTS = {
  /** In-flight LLM calls get this long to unwind after `abortAll()`. */
  aiDrainMs: 15_000,
  /** Active export jobs get this long to finish before the pool is stopped. */
  exportDrainMs: 120_000,
  pollIntervalMs: 250,
} as const;

async function waitForIdle(
  isIdle: () => boolean,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!isIdle()) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }
  return true;
}

/**
 * Graceful shutdown: `beginDrain()` → abort LLM calls → wait up to
 * `exportDrainMs` for active exports → `close()`.
 */
export async function drainHostRuntime(
  runtime: HostRuntime,
  options: { exportDrainMs?: number; pollIntervalMs?: number } = {},
): Promise<void> {
  const exportDrainMs = options.exportDrainMs ?? DRAIN_DEFAULTS.exportDrainMs;
  const pollIntervalMs = options.pollIntervalMs ?? DRAIN_DEFAULTS.pollIntervalMs;
  runtime.server.beginDrain();
  runtime.llm.abortAll();
  const idle = await waitForIdle(
    () => runtime.pool.activeJobCount === 0 && runtime.pool.queuedJobCount === 0,
    exportDrainMs,
    pollIntervalMs,
  );
  if (!idle) {
    runtime.logger.warn(
      `[host] export drain timed out after ${exportDrainMs} ms — stopping the pool`,
    );
  }
  await runtime.close();
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/** Boot the runtime and bind the HTTP server; resolves once listening. */
export async function main(): Promise<HostRuntime> {
  const runtime = await createHostRuntime();
  const info = await runtime.server.listen();
  runtime.logger.info(
    `[host] BandoriTheater ${HOST_API_VERSION} listening on ${info.url} ` +
      `(bridge token issued: ${runtime.bridgeToken.length} hex chars)`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    runtime.logger.info(`[host] ${signal} received — draining (120 s export budget)`);
    void drainHostRuntime(runtime).then(
      () => runtime.logger.info('[host] shutdown complete'),
      (error: unknown) => {
        runtime.logger.error(`[host] shutdown failed: ${describeError(error)}`);
        process.exitCode = 1;
      },
    );
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return runtime;
}

const entryArg = process.argv[1];
if (entryArg !== undefined && pathToFileURL(path.resolve(entryArg)).href === import.meta.url) {
  void main().catch((error: unknown) => {
    console.error('[host] fatal:', error);
    process.exitCode = 1;
  });
}
