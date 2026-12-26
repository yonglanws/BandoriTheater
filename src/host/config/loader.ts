/**
 * BandoriTheater configuration loader — YAML + `.env` + `BANDORI_*` env.
 *
 * Precedence (highest first), matching `src/common/configSchema.ts`:
 *
 *   1. fine-grained `BANDORI_*` environment variables
 *   2. presets (`BANDORI_GPU_PROFILE`, `BANDORI_MEMORY_PROFILE`)
 *   3. `config.yaml` (`BANDORI_CONFIG_PATH`, default `./config.yaml`)
 *   4. `.env` (`BANDORI_ENV_FILE`, default `./.env`)
 *   5. Zod defaults (`DEFAULT_CONFIG`: 1920×1080, crf 30, concurrency 1, …)
 *
 * A `.env` file **never** overrides a value that already exists in the real
 * process environment. Relative `config.yaml` paths that only come from `.env`
 * are resolved against the directory holding that `.env` file.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

import {
  applyBandoriEnvironment,
  BANDORI_ENV_SPECS,
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  PRESET_ENV_VARS,
  type BandoriConfig,
  type BandoriConfigInput,
} from '../../common/configSchema.js';

export type EnvRecord = Record<string, string | undefined>;

export interface ConfigSources {
  /** Path of the `config.yaml` that was loaded (absolute), or `null`. */
  readonly configPath: string | null;
  /** Path of the `.env` that was loaded (absolute), or `null`. */
  readonly envFilePath: string | null;
  /** Count of `BANDORI_*` keys contributed by `.env` (process env excluded). */
  readonly dotenvKeyCount: number;
  /** Count of `BANDORI_*` fine-grained overrides coming from the process env. */
  readonly processEnvOverrideCount: number;
  /** `BANDORI_GPU_PROFILE` value when it is a known profile. */
  readonly gpuProfile: string | null;
  /** `BANDORI_MEMORY_PROFILE` value when it is a known profile. */
  readonly memoryProfile: string | null;
}

export interface LoadedBandoriConfig {
  readonly config: BandoriConfig;
  readonly sources: ConfigSources;
}

export interface LoadConfigOptions {
  /** Process environment. Defaults to `process.env`. */
  readonly env?: EnvRecord;
  /** Directory relative paths are resolved against. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Explicit `.env` path (overrides `BANDORI_ENV_FILE`). `null` disables `.env`. */
  readonly envFilePath?: string | null;
  /** Explicit `config.yaml` path (overrides `BANDORI_CONFIG_PATH`). `null` disables YAML. */
  readonly configPath?: string | null;
  /** Throw when a file is missing instead of silently falling back to defaults. */
  readonly strictFiles?: boolean;
}

export const DEFAULT_ENV_FILE = '.env';
export const DEFAULT_CONFIG_FILE = 'config.yaml';
export const CONFIG_ENV_VARS = {
  configPath: PRESET_ENV_VARS.configPath,
  envFile: 'BANDORI_ENV_FILE',
} as const;

// ---------------------------------------------------------------------------
// `.env` parsing
// ---------------------------------------------------------------------------

export interface ParsedDotenvEntry {
  readonly key: string;
  readonly value: string;
}

const DOTENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse a `.env` document into ordered `key → value` entries.
 *
 * Supports `export ` prefixes, `#` comments, single/double quoted values with
 * escape sequences, and `\` line continuations. Invalid lines are skipped.
 */
export function parseDotenv(text: string): ParsedDotenvEntry[] {
  const entries: ParsedDotenvEntry[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index] ?? '';
    // Join backslash-continued lines.
    while (line.endsWith('\\') && index + 1 < lines.length) {
      index += 1;
      line = `${line.slice(0, -1)}${lines[index] ?? ''}`;
    }

    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

    const body = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const separator = body.indexOf('=');
    if (separator <= 0) continue;

    const key = body.slice(0, separator).trim();
    if (!DOTENV_KEY_PATTERN.test(key)) continue;

    const rawValue = body.slice(separator + 1).trim();
    entries.push({ key, value: parseDotenvValue(rawValue) });
  }

  return entries;
}

function parseDotenvValue(rawValue: string): string {
  if (rawValue.length === 0) return '';

  const quote = rawValue[0];
  if (quote === '"' || quote === "'") {
    const closing = rawValue.lastIndexOf(quote);
    if (closing > 0) {
      const inner = rawValue.slice(1, closing);
      if (quote === "'") return inner;
      return inner
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
  }

  // Unquoted value: strip an inline ` # comment` (a `#` preceded by whitespace).
  const commentIndex = rawValue.search(/\s+#/);
  const value = commentIndex === -1 ? rawValue : rawValue.slice(0, commentIndex);
  return value.trim();
}

/**
 * Merge `.env` entries under the real process environment. A key already set
 * in `env` always wins, so `.env` can never override an exported variable.
 */
export function mergeDotenv(
  env: EnvRecord,
  dotenvEntries: readonly ParsedDotenvEntry[],
): EnvRecord {
  const merged: EnvRecord = { ...env };
  for (const entry of dotenvEntries) {
    if (merged[entry.key] === undefined) merged[entry.key] = entry.value;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// File loading
// ---------------------------------------------------------------------------

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as NodeJS.ErrnoException).code === 'string' &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function readTextFile(filePath: string, strict: boolean): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error) && !strict) return null;
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a `config.yaml` document into a plain nested object. */
export function parseConfigYaml(
  text: string,
  sourceLabel = DEFAULT_CONFIG_FILE,
): BandoriConfigInput {
  const parsed: unknown = yaml.load(text);
  if (parsed === undefined || parsed === null) return {};
  if (!isPlainObject(parsed)) {
    throw new Error(`${sourceLabel}: expected a YAML mapping at the document root`);
  }
  return parsed as BandoriConfigInput;
}

function resolveConfigPath(
  processEnv: EnvRecord,
  dotenvEntries: readonly ParsedDotenvEntry[],
  cwd: string,
  explicit: string | null | undefined,
  envFileDir: string | null,
): string | null {
  if (explicit === null) return null;
  if (explicit !== undefined && explicit.trim() !== '') {
    return path.resolve(cwd, explicit.trim());
  }

  const fromProcessEnv = processEnv[CONFIG_ENV_VARS.configPath]?.trim();
  if (fromProcessEnv !== undefined && fromProcessEnv !== '') {
    return path.resolve(cwd, fromProcessEnv);
  }

  // A `BANDORI_CONFIG_PATH` that came from `.env` is relative to that file.
  const fromDotenv = dotenvEntries.find((entry) => entry.key === CONFIG_ENV_VARS.configPath);
  const dotenvValue = fromDotenv?.value.trim();
  if (dotenvValue !== undefined && dotenvValue !== '' && envFileDir !== null) {
    return path.resolve(envFileDir, dotenvValue);
  }

  return path.resolve(cwd, DEFAULT_CONFIG_FILE);
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

/**
 * Load the full configuration with the locked precedence chain.
 *
 * ```text
 * fine-grained BANDORI_* env (process env, then .env) > GPU/memory presets > config.yaml > Zod defaults
 * ```
 */
export function loadBandoriConfig(options: LoadConfigOptions = {}): LoadedBandoriConfig {
  const cwd = options.cwd ?? process.cwd();
  const processEnv = options.env ?? (process.env as EnvRecord);

  // 1. `.env` (lowest env layer — never overrides the process environment).
  const envFileExplicit =
    options.envFilePath !== undefined ? options.envFilePath : processEnv[CONFIG_ENV_VARS.envFile];
  const envFilePath =
    envFileExplicit === null
      ? null
      : path.resolve(cwd, envFileExplicit?.trim() || DEFAULT_ENV_FILE);

  let dotenvEntries: ParsedDotenvEntry[] = [];
  let envFileDir: string | null = null;
  let envFileLoaded = false;
  if (envFilePath !== null) {
    const text = readTextFile(envFilePath, options.strictFiles === true);
    if (text !== null) {
      dotenvEntries = parseDotenv(text);
      envFileDir = path.dirname(envFilePath);
      envFileLoaded = true;
    }
  }
  const env = mergeDotenv(processEnv, dotenvEntries);

  // 2. `config.yaml`.
  const configPath = resolveConfigPath(
    processEnv,
    dotenvEntries,
    cwd,
    options.configPath,
    envFileDir,
  );
  let yamlBase: BandoriConfigInput = {};
  let configLoaded = false;
  if (configPath !== null) {
    const text = readTextFile(configPath, options.strictFiles === true);
    if (text !== null) {
      yamlBase = parseConfigYaml(text, configPath);
      configLoaded = true;
    }
  }

  // 3. Zod defaults under YAML, then presets, then fine-grained env overrides.
  const withDefaults = BandoriConfigSchema.parse(yamlBase);
  const config = applyBandoriEnvironment(withDefaults, env);

  const dotenvKeys = new Set(
    dotenvEntries.map((entry) => entry.key).filter((key) => key.startsWith('BANDORI_')),
  );
  const processEnvOverrideCount = BANDORI_ENV_SPECS.filter(
    (spec) => processEnv[spec.env] !== undefined && processEnv[spec.env]?.trim() !== '',
  ).length;

  const gpuProfile = readProfile(env[PRESET_ENV_VARS.gpuProfile]);
  const memoryProfile = readProfile(env[PRESET_ENV_VARS.memoryProfile]);

  return {
    config,
    sources: {
      configPath: configLoaded ? configPath : null,
      envFilePath: envFileLoaded ? envFilePath : null,
      dotenvKeyCount: dotenvKeys.size,
      processEnvOverrideCount,
      gpuProfile,
      memoryProfile,
    },
  };
}

function readProfile(raw: string | undefined): string | null {
  const normalized = raw?.trim().toLowerCase();
  return normalized !== undefined && normalized !== '' ? normalized : null;
}

/** Convenience wrapper returning only the parsed config. */
export function loadConfig(options: LoadConfigOptions = {}): BandoriConfig {
  return loadBandoriConfig(options).config;
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

export const REDACTED = '[redacted]';

/** Config paths whose values must never be logged or serialized. */
export const SECRET_CONFIG_PATHS: readonly (readonly [keyof BandoriConfig, string])[] = [
  ['server', 'apiKey'],
  ['ai', 'apiKey'],
  ['rag', 'embeddingApiKey'],
  ['rag', 'rerankApiKey'],
  ['tts', 'apiKey'],
];

function hasSecretValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function maskUrlCredentials(value: string): string {
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '') return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

export interface SafeConfigSummary {
  /** Fully redacted config — safe to log or return from `/api/v1/health`. */
  readonly config: BandoriConfig;
  /** `true` when a non-empty secret is configured (never the secret itself). */
  readonly secrets: Readonly<Record<string, boolean>>;
  /** Effective endpoint URLs with embedded credentials stripped. */
  readonly endpoints: {
    readonly aiBaseUrl: string;
    readonly ttsBaseUrl: string;
    readonly embeddingBaseUrl: string;
    readonly rerankBaseUrl: string;
  };
  readonly sources: ConfigSources;
}

/**
 * Build a log-safe view of a config: every `apiKey` is replaced with
 * `[redacted]` and the caller only learns *whether* a secret is configured.
 */
export function safeConfigSummary(
  config: BandoriConfig,
  sources: ConfigSources = {
    configPath: null,
    envFilePath: null,
    dotenvKeyCount: 0,
    processEnvOverrideCount: 0,
    gpuProfile: null,
    memoryProfile: null,
  },
): SafeConfigSummary {
  const clone = JSON.parse(JSON.stringify(config)) as BandoriConfig;
  const secrets: Record<string, boolean> = {};

  for (const [section, key] of SECRET_CONFIG_PATHS) {
    const target = clone[section] as unknown as Record<string, unknown>;
    const value = target[key];
    secrets[`${section}.${key}`] = hasSecretValue(value);
    if (typeof value === 'string' && value.length > 0) target[key] = REDACTED;
  }

  return {
    config: clone,
    secrets,
    endpoints: {
      aiBaseUrl: maskUrlCredentials(config.ai.baseUrl),
      ttsBaseUrl: maskUrlCredentials(config.tts.baseUrl),
      embeddingBaseUrl: maskUrlCredentials(config.rag.embeddingBaseUrl),
      rerankBaseUrl: maskUrlCredentials(config.rag.rerankBaseUrl),
    },
    sources,
  };
}

/** `true` when `server.host` binds a wildcard address without an API key. */
export function isInsecureWildcardBind(config: BandoriConfig): boolean {
  const wildcard = new Set(['0.0.0.0', '::', '::0', '*']);
  return wildcard.has(config.server.host.trim()) && config.server.apiKey.trim() === '';
}

/** Effective defaults re-exported for callers that only import the loader. */
export { DEFAULT_CONFIG };
