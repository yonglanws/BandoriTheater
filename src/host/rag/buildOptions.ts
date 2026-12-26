/** Strict CLI and config-aware option resolution for `scripts/assets/build-rag.mjs`. */
import path from 'node:path';
import type { BandoriConfig } from '../../common/configSchema.js';

export type BuildRagCliArgs = {
  readonly scenarioDir?: string;
  readonly personaDir?: string;
  readonly loreDirs?: readonly string[];
  readonly dialogueDirs?: readonly string[];
  readonly outPath?: string;
  readonly includePersonas?: boolean;
  readonly includeDirecting?: boolean;
  readonly embed?: boolean;
  readonly dialogueStride?: number;
  readonly maxDialogueChunksPerChar?: number;
};

export interface ResolvedBuildRagOptions {
  readonly scenarioDir: string;
  readonly personaDir: string;
  readonly loreDirs: readonly string[];
  readonly dialogueDirs: readonly string[];
  readonly outPath: string;
  readonly includePersonas: boolean;
  readonly includeDirecting: boolean;
  readonly embed: boolean;
  readonly embedBase: string;
  readonly embedApiKey: string;
  readonly embedModel: string;
  readonly embedDimensions: number;
  readonly embedQueryInstruct: string;
  readonly dialogueStride: number;
  readonly maxDialogueChunksPerChar: number;
}

const STRING_VALUE_FLAGS = new Map<string, keyof BuildRagCliArgs>([
  ['--scenario-dir', 'scenarioDir'],
  ['--persona-dir', 'personaDir'],
  ['--lore-dir', 'loreDirs'],
  ['--dialogue-dir', 'dialogueDirs'],
  ['--out', 'outPath'],
]);

const INT_VALUE_FLAGS = new Map<string, { key: keyof BuildRagCliArgs; min: number }>([
  ['--dialogue-stride', { key: 'dialogueStride', min: 1 }],
  ['--max-dialogue-chunks-per-char', { key: 'maxDialogueChunksPerChar', min: 10 }],
]);

function parsePositiveInt(raw: string, flag: string, min: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${flag} requires a base-10 integer >= ${min}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} requires a positive integer >= ${min}`);
  }
  return value;
}

export function parseBuildRagArgs(argv: readonly string[]): BuildRagCliArgs {
  const out: {
    scenarioDir?: string;
    personaDir?: string;
    loreDirs: string[];
    dialogueDirs: string[];
    outPath?: string;
    includePersonas?: boolean;
    includeDirecting?: boolean;
    embed?: boolean;
    dialogueStride?: number;
    maxDialogueChunksPerChar?: number;
  } = { loreDirs: [], dialogueDirs: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--embed') {
      out.embed = true;
      continue;
    }
    if (arg === '--no-personas') {
      out.includePersonas = false;
      continue;
    }
    if (arg === '--no-directing') {
      out.includeDirecting = false;
      continue;
    }
    const stringKey = STRING_VALUE_FLAGS.get(arg);
    if (stringKey !== undefined) {
      const value = argv[i + 1];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      if (stringKey === 'loreDirs') out.loreDirs.push(value);
      else if (stringKey === 'dialogueDirs') out.dialogueDirs.push(value);
      else if (stringKey === 'scenarioDir') out.scenarioDir = value;
      else if (stringKey === 'personaDir') out.personaDir = value;
      else if (stringKey === 'outPath') out.outPath = value;
      continue;
    }
    const intSpec = INT_VALUE_FLAGS.get(arg);
    if (intSpec !== undefined) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      const parsed = parsePositiveInt(value, arg, intSpec.min);
      if (intSpec.key === 'dialogueStride') out.dialogueStride = parsed;
      else out.maxDialogueChunksPerChar = parsed;
      continue;
    }
    throw new Error(`Unknown build-rag argument: ${arg}`);
  }
  return out;
}

export function resolveBuildRagOptions(input: {
  readonly cli?: BuildRagCliArgs;
  readonly config: BandoriConfig;
  readonly cwd: string;
}): ResolvedBuildRagOptions {
  const { config, cwd } = input;
  const cli = input.cli ?? {};
  const cacheRoot = path.resolve(cwd, config.assets.cacheDir || 'cache');
  const scenarioDir =
    cli.scenarioDir !== undefined
      ? path.resolve(cwd, cli.scenarioDir)
      : path.join(cacheRoot, 'assets', 'scenario');
  const personaDir =
    cli.personaDir !== undefined
      ? path.resolve(cwd, cli.personaDir)
      : path.resolve(cwd, config.ai.personaDir.trim() || 'personas/bandori');
  const loreDirs = [...(config.rag.loreDirs ?? []), ...(cli.loreDirs ?? [])].map((dir) =>
    path.resolve(cwd, dir),
  );
  const dialogueDirs = [...(config.rag.dialogueDirs ?? []), ...(cli.dialogueDirs ?? [])].map(
    (dir) => path.resolve(cwd, dir),
  );
  const outPath =
    cli.outPath !== undefined
      ? path.resolve(cwd, cli.outPath)
      : config.rag.cachePath.trim() !== ''
        ? path.resolve(cwd, config.rag.cachePath.trim())
        : path.join(cacheRoot, 'rag', 'corpus.sq8.bin');

  const embed = cli.embed ?? false;
  const embedBase = config.rag.embeddingBaseUrl.trim() || config.ai.baseUrl.trim();
  if (embed && embedBase === '') {
    throw new Error(
      '--embed requires an embedding endpoint (set rag.embeddingBaseUrl / BANDORI_EMBEDDING_BASE_URL or ai.baseUrl in config.yaml or .env)',
    );
  }

  return {
    scenarioDir,
    personaDir,
    loreDirs,
    dialogueDirs,
    outPath,
    includePersonas: cli.includePersonas ?? config.rag.includePersonas,
    includeDirecting: cli.includeDirecting ?? true,
    embed,
    embedBase,
    embedApiKey: config.rag.embeddingApiKey.trim() || config.ai.apiKey.trim(),
    embedModel: config.rag.embeddingModel.trim() || 'qwen3-embedding-8b',
    embedDimensions: config.rag.embeddingDimensions,
    embedQueryInstruct: config.rag.embeddingQueryInstruct,
    dialogueStride: cli.dialogueStride ?? 14,
    maxDialogueChunksPerChar: cli.maxDialogueChunksPerChar ?? 180,
  };
}
