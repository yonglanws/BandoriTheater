/**
 * `src/host/export/rustExporter.ts` — wrapper around the native exporter.
 *
 * Fallback chain: NAPI addon (`bandori-export-napi.node`, optional) -> CLI
 * (`bandori-export-rs`, 1-line JSON stdout) -> `none` (callers fall back to the
 * JS FFmpeg path in `ffmpeg.ts`).
 *
 * Every CLI invocation spawns with an argument array (no shell) and
 * `windowsHide: true`; the CLI always answers with exactly one JSON line:
 *
 * ```json
 * {"ok":true,"result":{…}}
 * {"ok":false,"error":"…","code":"invalid-argument"}
 * ```
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type {
  BandoriNativeAddon,
  LipSyncEnvelope,
  LipSyncTrackData,
  MixAudioPlanRequest,
  MixWavReport,
  SegmentPlan,
  SegmentRange,
  VideoCodec,
} from '../../common/rustTypes.js';
import { decodeWavToMonoSamples } from '../../common/wavDecode.js';
import { buildLipSyncTrackFromMono } from '../../renderer/live2d/lipSyncEnvelope.js';

// ---------------------------------------------------------------------------
// Constants / result shapes
// ---------------------------------------------------------------------------

/** CLI binary name (`cargo build --release --bin bandori-export-rs`). */
export const RUST_CLI_BINARY = 'bandori-export-rs';

/** NAPI addon file name (`bandori-export-napi.node`). */
export const RUST_NAPI_BINARY = 'bandori-export-napi.node';

/** Protocol version reported by `bandori-export-rs version`. */
export const RUST_EXPORTER_PROTOCOL = 1;

/** Default per-invocation CLI timeout. */
export const DEFAULT_CLI_TIMEOUT_MS = 120_000;

export type RustExporterMode = 'napi' | 'cli' | 'none';

export interface RustVersionInfo {
  name: string;
  version: string;
  protocol: number;
  crates: Record<string, string>;
}

export type RustMixReport = MixWavReport;

/** Native pipe-session NAPI subset used by the host bridge pipeline (`P1-19`). */
export type NativePipeApi = Pick<
  BandoriNativeAddon,
  | 'openPipeSession'
  | 'writePipeFrameAsync'
  | 'repeatPipeFrameAsync'
  | 'finishPipeSessionAsync'
  | 'abortPipeSession'
>;

/** Minimal typed view of `bandori-pipe::PipeReport` JSON returned by finishPipeSessionAsync. */
export interface NativePipeReport {
  outPath: string;
  width: number;
  height: number;
  fps: number;
  format: string;
  codec: string;
  encoder: string;
  crf: number;
  dedup: boolean;
  frames: number;
  bytes: number;
  durationSec: number;
  aborted: boolean;
}

export interface ConcatSegmentEntry {
  path: string;
  frames: number;
}

/** `concat-mix` request (`ConcatMixSpec` in `bandori-media`). */
export interface ConcatMixSpec {
  outPath: string;
  fps: number;
  segments: ConcatSegmentEntry[];
  audioPath?: string;
  codec?: VideoCodec;
  maxOutputMbps?: number;
  audioBitrate?: string;
  listPath?: string;
  totalFrames?: number;
}

export interface RustConcatMixReport {
  outPath: string;
  listPath: string;
  segments: number;
  frames: number;
  durationSec: number;
  codec: VideoCodec;
  bsfUsed: boolean;
  bytes: number;
}

export interface RustExporterInfo {
  available: boolean;
  mode: RustExporterMode;
  version?: string;
  cliPath?: string;
  napiPath?: string;
}

// ---------------------------------------------------------------------------
// CLI envelope + errors
// ---------------------------------------------------------------------------

export interface RustCliEnvelope<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
  code?: string;
}

export interface RustCliErrorOptions {
  code?: string;
  exitCode?: number | null;
  stderr?: string;
}

/** Error raised for a failed CLI spawn, timeout, abort or `ok: false` envelope. */
export class RustCliError extends Error {
  readonly code: string | undefined;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(message: string, options: RustCliErrorOptions = {}) {
    super(message);
    this.name = 'RustCliError';
    this.code = options.code;
    this.exitCode = options.exitCode ?? null;
    this.stderr = options.stderr ?? '';
  }
}

/** Parse the single-line JSON envelope written to stdout by the CLI. */
export function parseRustCliEnvelope<T = unknown>(stdout: string): RustCliEnvelope<T> {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) {
    throw new RustCliError('bandori-export-rs produced no output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch (error) {
    throw new RustCliError(
      `invalid JSON from bandori-export-rs: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new RustCliError('bandori-export-rs returned a non-object JSON envelope');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.ok !== 'boolean') {
    throw new RustCliError('bandori-export-rs envelope is missing the boolean `ok` field');
  }
  return parsed as RustCliEnvelope<T>;
}

// ---------------------------------------------------------------------------
// Binary / addon path resolution
// ---------------------------------------------------------------------------

export interface RustPathOptions {
  /** Explicit path (highest precedence). */
  explicitPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  /** Injected existence check (tests); defaults to `existsSync`. */
  exists?: (candidate: string) => boolean;
}

function nativeTargetDir(cwd: string): string {
  return path.resolve(cwd, 'native', 'bandori-export-rs', 'target');
}

/** Resolve the `bandori-export-rs` CLI binary, or `null` when it is not built. */
export function resolveRustCliPath(options: RustPathOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const name = platform === 'win32' ? `${RUST_CLI_BINARY}.exe` : RUST_CLI_BINARY;

  const candidates: string[] = [];
  if (options.explicitPath !== undefined && options.explicitPath.length > 0) {
    candidates.push(options.explicitPath);
  }
  const fromEnv = (env.BANDORI_RUST_CLI_PATH ?? '').trim();
  if (fromEnv.length > 0) candidates.push(fromEnv);
  const target = nativeTargetDir(options.cwd ?? process.cwd());
  candidates.push(path.join(target, 'release', name), path.join(target, 'debug', name));

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Resolve the optional `bandori-export-napi.node` addon, or `null`. */
export function resolveRustNapiPath(options: RustPathOptions = {}): string | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  const candidates: string[] = [];
  if (options.explicitPath !== undefined && options.explicitPath.length > 0) {
    candidates.push(options.explicitPath);
  }
  const fromEnv = (env.BANDORI_RUST_NAPI_PATH ?? '').trim();
  if (fromEnv.length > 0) candidates.push(fromEnv);
  const target = nativeTargetDir(options.cwd ?? process.cwd());
  candidates.push(
    path.join(target, 'release', RUST_NAPI_BINARY),
    path.join(target, 'debug', RUST_NAPI_BINARY),
  );

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface LoadNativeAddonOptions {
  path?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  exists?: (candidate: string) => boolean;
  /** Injected module loader (tests); returns the module exports for a `.node` path. */
  load?: (addonPath: string) => unknown;
}

function defaultAddonLoader(addonPath: string): unknown {
  const require = createRequire(import.meta.url);
  return require(addonPath) as unknown;
}

function isNativeAddon(value: unknown): value is BandoriNativeAddon {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.version === 'function' &&
    typeof record.planSegments === 'function' &&
    typeof record.concatSegmentsAsync === 'function'
  );
}

/**
 * Load the NAPI addon when present. Any ABI / load failure returns `null` so
 * callers gracefully fall back to the CLI.
 */
export function loadNativeAddon(options: LoadNativeAddonOptions = {}): BandoriNativeAddon | null {
  const resolved = resolveRustNapiPath({
    explicitPath: options.path,
    env: options.env,
    cwd: options.cwd,
    exists: options.exists,
  });
  if (resolved === null) return null;
  try {
    const loader = options.load ?? defaultAddonLoader;
    const loaded = loader(resolved);
    return isNativeAddon(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CLI runner
// ---------------------------------------------------------------------------

export interface RustCliOptions {
  /** CLI binary path; defaults to {@link resolveRustCliPath}. */
  binaryPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Per-invocation timeout in ms (`0` disables the timer). */
  timeoutMs?: number;
  /** Bytes written to the child's stdin (e.g. `pipe-encode` frames). */
  input?: string | Uint8Array;
  signal?: AbortSignal;
}

/**
 * Run `bandori-export-rs <args>` and resolve with the `result` of its JSON
 * envelope. Rejects with {@link RustCliError} on spawn failure, timeout, abort,
 * non-zero exit or an `ok: false` envelope.
 */
export async function runRustCli<T = unknown>(
  args: readonly string[],
  options: RustCliOptions = {},
): Promise<T> {
  const binaryPath =
    options.binaryPath ?? resolveRustCliPath({ cwd: options.cwd, env: options.env });
  if (binaryPath === null) {
    throw new RustCliError(
      'bandori-export-rs CLI binary not found: set BANDORI_RUST_CLI_PATH or build native/bandori-export-rs',
      { code: 'spawn' },
    );
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const signal = options.signal;
  if (signal?.aborted === true) {
    throw new RustCliError('bandori-export-rs aborted', { code: 'aborted' });
  }

  return await new Promise<T>((resolve, reject) => {
    const child = spawn(binaryPath, [...args], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;

    const kill = (): void => {
      if (!child.killed) child.kill('SIGKILL');
    };
    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      action();
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error: Error) => {
      finish(() =>
        reject(
          new RustCliError(`failed to spawn ${binaryPath}: ${error.message}`, { code: 'spawn' }),
        ),
      );
    });
    child.on('close', (code) => {
      finish(() => {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        if (aborted) {
          reject(
            new RustCliError('bandori-export-rs aborted', {
              code: 'aborted',
              exitCode: code,
              stderr,
            }),
          );
          return;
        }
        if (timedOut) {
          reject(
            new RustCliError(`bandori-export-rs timed out after ${timeoutMs} ms`, {
              code: 'timeout',
              exitCode: code,
              stderr,
            }),
          );
          return;
        }
        let envelope: RustCliEnvelope<T>;
        try {
          envelope = parseRustCliEnvelope<T>(Buffer.concat(stdoutChunks).toString('utf8'));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          reject(new RustCliError(message, { exitCode: code, stderr }));
          return;
        }
        if (!envelope.ok) {
          reject(
            new RustCliError(envelope.error ?? 'bandori-export-rs failed', {
              code: envelope.code,
              exitCode: code,
              stderr,
            }),
          );
          return;
        }
        if (code !== 0 && code !== null) {
          reject(
            new RustCliError(`bandori-export-rs exited with code ${code}`, {
              exitCode: code,
              stderr,
            }),
          );
          return;
        }
        resolve(envelope.result as T);
      });
    });

    // Always close stdin so the CLI never blocks waiting for frames.
    child.stdin.on('error', () => {
      // EPIPE when the child exits before reading stdin.
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// RustExporter (NAPI -> CLI -> none)
// ---------------------------------------------------------------------------

export interface RustExporterOptions {
  /** `export.useRustExporter` (default `true`). */
  useRustExporter?: boolean;
  /** `export.useRustNapi` (default `true`). */
  useRustNapi?: boolean;
  /** Explicit CLI binary (`export.rustCliPath`). */
  cliPath?: string;
  /** Explicit NAPI addon (`export.rustNapiPath`). */
  napiPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Injected existence check (tests). */
  exists?: (candidate: string) => boolean;
  /** Injected NAPI loader (tests). */
  loadAddon?: (addonPath: string) => unknown;
  /** Injected CLI runner (tests). */
  runCli?: <T>(args: readonly string[], options: RustCliOptions) => Promise<T>;
}

function parseJsonResult<T>(json: string, what: string): T {
  try {
    return JSON.parse(json) as T;
  } catch (error) {
    throw new Error(
      `bandori-export-rs returned invalid JSON for ${what}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Throw `signal.reason` (when aborted) before or after native work so cancel never reports success. */
export function throwIfSignalAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Export cancelled');
  }
}

export class RustExporter {
  readonly mode: RustExporterMode;
  readonly cliPath: string | null;
  readonly napiPath: string | null;

  private readonly addon: BandoriNativeAddon | null;
  private readonly options: RustExporterOptions;
  private versionInfoPromise: Promise<RustVersionInfo> | null = null;

  constructor(options: RustExporterOptions = {}) {
    this.options = options;
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const platform = options.platform ?? process.platform;
    const exists = options.exists ?? existsSync;

    if (options.useRustExporter === false) {
      this.mode = 'none';
      this.cliPath = null;
      this.napiPath = null;
      this.addon = null;
      return;
    }

    let addon: BandoriNativeAddon | null = null;
    let napiPath: string | null = null;
    if (options.useRustNapi !== false) {
      napiPath = resolveRustNapiPath({
        explicitPath: options.napiPath,
        env,
        cwd,
        exists,
      });
      if (napiPath !== null) {
        addon = loadNativeAddon({
          path: napiPath,
          env,
          cwd,
          exists,
          load: options.loadAddon,
        });
      }
    }

    const cliPath = resolveRustCliPath({
      explicitPath: options.cliPath,
      env,
      cwd,
      platform,
      exists,
    });

    this.addon = addon;
    this.napiPath = napiPath;
    this.cliPath = cliPath;
    this.mode = addon !== null ? 'napi' : cliPath !== null ? 'cli' : 'none';
  }

  get available(): boolean {
    return this.mode !== 'none';
  }

  private async cli<T>(args: readonly string[], signal?: AbortSignal): Promise<T> {
    if (this.cliPath === null) {
      throw new RustCliError('bandori-export-rs CLI is not available');
    }
    throwIfSignalAborted(signal);
    const runner = this.options.runCli ?? runRustCli;
    return await runner<T>(args, {
      binaryPath: this.cliPath,
      cwd: this.options.cwd,
      env: this.options.env,
      timeoutMs: this.options.timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  private async loadVersionInfo(): Promise<RustVersionInfo> {
    if (this.addon !== null) {
      return {
        name: RUST_CLI_BINARY,
        version: this.addon.version(),
        protocol: RUST_EXPORTER_PROTOCOL,
        crates: {},
      };
    }
    return await this.cli<RustVersionInfo>(['version']);
  }

  /** Version / protocol / crate versions reported by the native exporter. */
  versionInfo(): Promise<RustVersionInfo> {
    if (this.versionInfoPromise === null) {
      this.versionInfoPromise = this.loadVersionInfo().catch((error: unknown) => {
        this.versionInfoPromise = null;
        throw error;
      });
    }
    return this.versionInfoPromise;
  }

  /** Version string, or `null` when the exporter is unavailable or fails. */
  async version(): Promise<string | null> {
    if (this.mode === 'none') return null;
    try {
      return (await this.versionInfo()).version;
    } catch {
      return null;
    }
  }

  /** Health-snapshot summary (`rustExporter` in `GET /api/v1/health`). */
  async describe(): Promise<RustExporterInfo> {
    const version = await this.version();
    const info: RustExporterInfo = { available: this.available, mode: this.mode };
    if (version !== null) info.version = version;
    if (this.cliPath !== null) info.cliPath = this.cliPath;
    if (this.napiPath !== null) info.napiPath = this.napiPath;
    return info;
  }

  /**
   * Direct NAPI pipe-session methods (`openPipeSession` / async write / finish /
   * abort) when the `.node` addon is loaded, else `null`. Always use
   * `writePipeFrameAsync` (never sync blocking writes on the main thread).
   */
  pipeApi(): NativePipeApi | null {
    const addon = this.addon;
    if (addon === null) return null;
    return {
      openPipeSession: (optsJson: string): number => addon.openPipeSession(optsJson),
      writePipeFrameAsync: (
        handle: number,
        frame: Uint8Array,
        repeatCount?: number,
      ): Promise<number> => addon.writePipeFrameAsync(handle, frame, repeatCount),
      repeatPipeFrameAsync: (handle: number, count: number): Promise<number> =>
        addon.repeatPipeFrameAsync(handle, count),
      finishPipeSessionAsync: (handle: number): Promise<string> =>
        addon.finishPipeSessionAsync(handle),
      abortPipeSession: (handle: number): boolean => addon.abortPipeSession(handle),
    };
  }

  /** `plan-segments` — GOP-aligned split of `[startFrame, endFrame)` into `jobs` slices. */
  async planSegments(
    range: SegmentRange,
    jobs: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<SegmentPlan> {
    throwIfSignalAborted(options.signal);
    if (this.addon !== null) {
      const result = parseJsonResult<SegmentPlan>(
        this.addon.planSegments(JSON.stringify(range), jobs),
        'planSegments',
      );
      throwIfSignalAborted(options.signal);
      return result;
    }
    return await this.cli<SegmentPlan>(
      ['plan-segments', '--range', JSON.stringify(range), '--jobs', String(jobs)],
      options.signal,
    );
  }

  /** `mix-wav` — mix BGM / SE / voice cues into a 48 kHz stereo WAV. */
  async mixWav(
    spec: MixAudioPlanRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<RustMixReport> {
    throwIfSignalAborted(options.signal);
    if (this.addon !== null) {
      const result = parseJsonResult<RustMixReport>(
        await this.addon.mixWavAsync(JSON.stringify(spec), spec.outPath),
        'mixWav',
      );
      // NAPI AsyncTask cannot be aborted natively; never report success for an aborted job.
      throwIfSignalAborted(options.signal);
      return result;
    }
    return await this.cli<RustMixReport>(
      ['mix-wav', '--spec', JSON.stringify(spec)],
      options.signal,
    );
  }

  /** `lipsync` — 60 Hz RMS envelope resampled to `fps` values. */
  async lipSyncFromWav(
    wavPath: string,
    fps: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<LipSyncEnvelope> {
    throwIfSignalAborted(options.signal);
    if (this.addon !== null) {
      const values = this.addon.computeLipSyncFromFile(wavPath, fps);
      throwIfSignalAborted(options.signal);
      return { fps, values };
    }
    return await this.cli<LipSyncEnvelope>(
      ['lipsync', '--wav', wavPath, '--fps', String(fps)],
      options.signal,
    );
  }

  /** Precomputed drift-free 60 Hz lip-sync track (`NAPI` -> pure JS equivalent). */
  async lipSyncTrackFromWav(
    wavPath: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<LipSyncTrackData> {
    throwIfSignalAborted(options.signal);
    if (this.addon !== null) {
      const json = this.addon.computeLipSyncTrackFromFile(wavPath);
      throwIfSignalAborted(options.signal);
      const parsed = parseJsonResult<{
        values?: unknown;
        frameMs?: unknown;
        releaseStep?: unknown;
      }>(json, 'lipSyncTrackFromWav');
      if (Array.isArray(parsed.values)) {
        const values = parsed.values.filter(
          (v): v is number => typeof v === 'number' && Number.isFinite(v),
        );
        const frameMs =
          typeof parsed.frameMs === 'number' && parsed.frameMs > 0 ? parsed.frameMs : 1000 / 60;
        const releaseStep =
          typeof parsed.releaseStep === 'number' &&
          Number.isFinite(parsed.releaseStep) &&
          parsed.releaseStep >= 0
            ? Math.min(Math.floor(parsed.releaseStep), values.length)
            : values.length;
        return { values, frameMs, releaseStep };
      }
      throw new Error('bandori-export-rs returned invalid lip-sync track JSON');
    }
    const bytes = await fs.readFile(wavPath);
    throwIfSignalAborted(options.signal);
    const decoded = decodeWavToMonoSamples(bytes);
    if (decoded === null) {
      throw new Error(`Cannot decode WAV for lip-sync track: ${wavPath}`);
    }
    return buildLipSyncTrackFromMono(decoded.samples, decoded.sampleRate, 1);
  }

  /** `concat-mix` — lossless `-c:v copy` join + BT.709 VUI BSF + AAC mux. */
  async concatMix(
    spec: ConcatMixSpec,
    options: { ffmpegPath?: string; signal?: AbortSignal } = {},
  ): Promise<RustConcatMixReport> {
    throwIfSignalAborted(options.signal);
    if (this.addon !== null) {
      const result = parseJsonResult<RustConcatMixReport>(
        await this.addon.concatSegmentsAsync(
          JSON.stringify(spec),
          options.ffmpegPath !== undefined && options.ffmpegPath.length > 0
            ? options.ffmpegPath
            : null,
        ),
        'concatMix',
      );
      throwIfSignalAborted(options.signal);
      return result;
    }
    const args = ['concat-mix', '--spec', JSON.stringify(spec)];
    if (options.ffmpegPath !== undefined && options.ffmpegPath.length > 0) {
      args.push('--ffmpeg', options.ffmpegPath);
    }
    return await this.cli<RustConcatMixReport>(args, options.signal);
  }
}

/** Create the NAPI -> CLI -> `none` exporter wrapper. */
export function createRustExporter(options: RustExporterOptions = {}): RustExporter {
  return new RustExporter(options);
}
