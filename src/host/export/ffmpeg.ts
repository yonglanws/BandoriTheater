/**
 * `src/host/export/ffmpeg.ts` — FFmpeg lookup, BT.709 colour enforcement and
 * encoder argument builders.
 *
 * Four-layer BT.709 limited-range (`tv`) enforcement:
 *   1. the WebGL shader emits BT.709 TV math (renderer);
 *   2. rawvideo pipe input args carry `-colorspace/-color_primaries/-color_trc
 *      bt709 -color_range tv` ({@link inputColorTagArgs});
 *   3. every filter chain starts with {@link BT709_SETPARAMS} BEFORE any
 *      `scale=` — the FFmpeg 7.0.2 `scale` regression guard
 *      ({@link buildVideoFilterChain});
 *   4. stream-copy remux / concat inject the `*_metadata` VUI bitstream filter
 *      ({@link vuiBsfForCodec}).
 *
 * Every spawn uses an argument array (never a shell) and `windowsHide: true`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import ffmpegStatic from 'ffmpeg-static';

import { RUST_EXPORT_DEFAULTS, type VideoCodec } from '../../common/rustTypes.js';
import { killProcessTree as killChildProcessTree, waitForChildExit } from '../pool/processTree.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default CRF / QP for every encoder backend (`RUST_EXPORT_DEFAULTS.crf`). */
export const DEFAULT_CRF = RUST_EXPORT_DEFAULTS.crf;

/** Default VAAPI render node. */
export const DEFAULT_VAAPI_DEVICE = '/dev/dri/renderD128';

/** The FFmpeg 7.0.2 `setparams` filter. MUST be emitted before any `scale=`. */
export const BT709_SETPARAMS =
  'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709';

/** Output / input stream colour tags (`-colorspace … -color_range tv`). */
export const BT709_COLOR_TAG_ARGS = [
  '-colorspace',
  'bt709',
  '-color_primaries',
  'bt709',
  '-color_trc',
  'bt709',
  '-color_range',
  'tv',
] as const;

/** `h264_metadata` VUI bitstream filter (full-range flag forced to 0). */
export const H264_VUI_BSF =
  'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0';

/** `hevc_metadata` VUI bitstream filter (full-range flag forced to 0). */
export const HEVC_VUI_BSF =
  'hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0';

// ---------------------------------------------------------------------------
// FFmpeg binary lookup: BANDORI_FFMPEG_PATH -> ffmpeg-static -> PATH
// ---------------------------------------------------------------------------

export type FfmpegSource = 'env' | 'ffmpeg-static' | 'path';

export interface FfmpegResolution {
  readonly path: string;
  readonly source: FfmpegSource;
}

export interface FfmpegLookupOptions {
  /** Environment to read (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Platform used for PATH delimiters / executable checks (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Override the `ffmpeg-static` candidate (defaults to the bundled binary). */
  readonly ffmpegStaticPath?: string | null;
  /** Override the executable check (tests). */
  readonly isExecutable?: (candidate: string, platform: NodeJS.Platform) => boolean;
}

/** `true` when `candidate` is a regular file and, on POSIX, has an exec bit. */
export function isExecutableFile(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (candidate.length === 0) return false;
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== 'win32' && (stat.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** Scan a `PATH` string for an executable `ffmpeg` (`ffmpeg.exe` on Windows). */
export function findFfmpegOnPath(
  pathEnv: string | undefined,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (candidate: string, platform: NodeJS.Platform) => boolean = isExecutableFile,
): string | null {
  if (pathEnv === undefined || pathEnv.length === 0) return null;
  const delimiter = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg.cmd', 'ffmpeg.bat'] : ['ffmpeg'];
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (dir.length === 0) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve FFmpeg with its source: `BANDORI_FFMPEG_PATH` -> `ffmpeg-static` ->
 * `PATH`. Returns `null` when no candidate is an executable file.
 */
export function resolveFfmpeg(options: FfmpegLookupOptions = {}): FfmpegResolution | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExecutable = options.isExecutable ?? isExecutableFile;

  const fromEnv = (env.BANDORI_FFMPEG_PATH ?? '').trim();
  if (fromEnv.length > 0 && isExecutable(fromEnv, platform)) {
    return { path: fromEnv, source: 'env' };
  }

  const staticPath =
    options.ffmpegStaticPath === undefined ? ffmpegStatic : options.ffmpegStaticPath;
  if (
    typeof staticPath === 'string' &&
    staticPath.length > 0 &&
    isExecutable(staticPath, platform)
  ) {
    return { path: staticPath, source: 'ffmpeg-static' };
  }

  const fromPath = findFfmpegOnPath(env.PATH ?? env.Path, platform, isExecutable);
  if (fromPath !== null) return { path: fromPath, source: 'path' };
  return null;
}

/** Resolve the FFmpeg binary path, or `null` when none is available. */
export function resolveFfmpegPath(options: FfmpegLookupOptions = {}): string | null {
  return resolveFfmpeg(options)?.path ?? null;
}

/** Resolve the FFmpeg binary path, throwing when none is available. */
export function requireFfmpegPath(options: FfmpegLookupOptions = {}): string {
  const resolved = resolveFfmpeg(options);
  if (resolved === null) {
    throw new Error('FFmpeg binary not found: set BANDORI_FFMPEG_PATH or install ffmpeg on PATH');
  }
  return resolved.path;
}

// ---------------------------------------------------------------------------
// Filter chain (FFmpeg 7.0.2-safe: setparams BEFORE scale)
// ---------------------------------------------------------------------------

export interface VideoFilterSpec {
  width: number;
  height: number;
  /** Emit `scale=W:H:…` (default `true`; `false` when the input is already sized). */
  needsScale?: boolean;
  /** Output pixel format (`yuv420p` default; `null` leaves the format alone). */
  outputFormat?: string | null;
  /** Emit the BT.709 `setparams` filter (default `true`; never disable for exports). */
  tagBt709?: boolean;
  /** Emit `setsar=1` so anamorphic sources never leak a non-square SAR (default `true`). */
  setsar?: boolean;
  /** Optional `fps=` normalisation filter (applied after `setparams`). */
  fps?: number;
  /** `scale` `flags=` value (default `bicubic`). */
  scaleFlags?: string;
}

/** Render a float without a trailing `.0` (`30.0` -> `30`, `29.97` -> `29.97`). */
export function trimFloat(value: number): string {
  return String(value);
}

/** `scale=` filter with the BT.709 limited-range output matrix. */
export function scaleFilter(width: number, height: number, flags = 'bicubic'): string {
  return `scale=${width}:${height}:flags=${flags}:out_color_matrix=bt709:out_range=tv`;
}

/**
 * Build the `-vf` chain for `spec`.
 *
 * Order is fixed: `setparams` -> `fps` -> `scale` -> `format` -> `setsar`.
 * `setparams` MUST come before any `scale=` (FFmpeg 7.0.2 regression).
 */
export function buildVideoFilterChain(spec: VideoFilterSpec): string {
  const { width, height } = spec;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('video filter dimensions must be positive integers');
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new Error(`video filter dimensions must be even (got ${width}x${height})`);
  }
  if (spec.fps !== undefined && (!Number.isFinite(spec.fps) || spec.fps <= 0)) {
    throw new Error(`invalid fps filter value: ${spec.fps}`);
  }

  const parts: string[] = [];
  if (spec.tagBt709 !== false) parts.push(BT709_SETPARAMS);
  if (spec.fps !== undefined) parts.push(`fps=${trimFloat(spec.fps)}`);
  if (spec.needsScale !== false) {
    const flags =
      spec.scaleFlags !== undefined && spec.scaleFlags.length > 0 ? spec.scaleFlags : 'bicubic';
    parts.push(scaleFilter(width, height, flags));
  }
  const outputFormat = spec.outputFormat === undefined ? 'yuv420p' : spec.outputFormat;
  if (outputFormat !== null && outputFormat.length > 0) parts.push(`format=${outputFormat}`);
  if (spec.setsar !== false) parts.push('setsar=1');
  return parts.join(',');
}

/**
 * True when `setparams=…` appears before the first `scale=` (or there is no
 * `scale=` at all). This is the FFmpeg 7.0.2 regression guard.
 */
export function setparamsPrecedesScale(chain: string): boolean {
  const tag = chain.indexOf(BT709_SETPARAMS);
  if (tag < 0) return false;
  const scale = chain.indexOf('scale=');
  if (scale < 0) return true;
  return tag < scale;
}

/** Throw when a chain would trip the FFmpeg 7.0.2 `scale` colour regression. */
export function validateFilterChain(chain: string): void {
  if (chain.includes('scale=') && !setparamsPrecedesScale(chain)) {
    throw new Error(
      `filter chain must place \`${BT709_SETPARAMS}\` before any \`scale=\` (FFmpeg 7.0.2): ${chain}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 4-layer BT.709 VUI colour tagging
// ---------------------------------------------------------------------------

/** Output stream colour tags (`-colorspace bt709 … -color_range tv`). */
export function colorTagArgs(): string[] {
  return [...BT709_COLOR_TAG_ARGS];
}

/** Input stream colour tags for raw video pipes (identical values). */
export function inputColorTagArgs(): string[] {
  return colorTagArgs();
}

/** `-bsf:v` value for a stream copy (`-c:v copy`) of `codec`. */
export function vuiBsfForCodec(codec: VideoCodec): string {
  return codec === 'hevc' ? HEVC_VUI_BSF : H264_VUI_BSF;
}

/** `['-bsf:v', value]` for a stream copy of `codec`. */
export function vuiBsfArgs(codec: VideoCodec): string[] {
  return ['-bsf:v', vuiBsfForCodec(codec)];
}

/** `-tag:v` value required so Apple players accept HEVC (`hvc1`, not `hev1`). */
export function codecTagFor(codec: VideoCodec): string | null {
  return codec === 'hevc' ? 'hvc1' : null;
}

export interface RawvideoInputOptions {
  width: number;
  height: number;
  fps: number;
  /** Input pixel format (`yuv420p` / `nv12` / …). */
  format: string;
}

/** Rawvideo pipe input args, including the layer-2 BT.709 input colour tags. */
export function buildRawvideoInputArgs(options: RawvideoInputOptions): string[] {
  return [
    '-f',
    'rawvideo',
    '-pix_fmt',
    options.format,
    '-s',
    `${options.width}x${options.height}`,
    '-r',
    trimFloat(options.fps),
    ...inputColorTagArgs(),
    '-i',
    '-',
  ];
}

// ---------------------------------------------------------------------------
// Encoder backends (CPU / QSV / VAAPI / NVENC / AMF / VideoToolbox)
// ---------------------------------------------------------------------------

export type EncoderFamily = 'nvenc' | 'qsv' | 'vaapi' | 'amf' | 'videotoolbox' | 'software';

export interface EncoderArgsOptions {
  readonly family: EncoderFamily;
  readonly codec?: VideoCodec;
  /** CRF / QP (default {@link DEFAULT_CRF} = `30`). */
  readonly crf?: number;
  /** QSV / VAAPI `-low_power 1` (default `true`; explicit `false` disables it). */
  readonly lowPower?: boolean;
  readonly vaapiDevice?: string;
}

/** FFmpeg encoder name for `family` + `codec`. */
export function encoderName(family: EncoderFamily, codec: VideoCodec = 'h264'): string {
  switch (family) {
    case 'nvenc':
      return codec === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc';
    case 'qsv':
      return codec === 'hevc' ? 'hevc_qsv' : 'h264_qsv';
    case 'vaapi':
      return codec === 'hevc' ? 'hevc_vaapi' : 'h264_vaapi';
    case 'amf':
      return codec === 'hevc' ? 'hevc_amf' : 'h264_amf';
    case 'videotoolbox':
      return codec === 'hevc' ? 'hevc_videotoolbox' : 'h264_videotoolbox';
    case 'software':
      return codec === 'hevc' ? 'libx265' : 'libx264';
  }
}

/** Target pixel format fed to the encoder family. */
export function backendPixelFormat(family: EncoderFamily): 'nv12' | 'yuv420p' {
  switch (family) {
    case 'qsv':
    case 'vaapi':
    case 'amf':
      return 'nv12';
    case 'nvenc':
    case 'videotoolbox':
    case 'software':
      return 'yuv420p';
  }
}

/**
 * FFmpeg encoder arguments (`-c:v …` and every codec-specific flag).
 *
 * - QSV: `-preset veryfast -async_depth 4 [-low_power 1] -global_quality {qp}`
 * - VAAPI: `-vaapi_device … [-low_power 1] -rc_mode CQP -qp {qp}`
 * - NVENC: `-preset p4 -rc vbr -cq {qp} -b:v 0`
 * - AMF: `-rc cqp -qp_i {qp} -qp_p {qp}`
 * - VideoToolbox: `-q:v round((51 - qp) / 0.4)`
 * - software: `libx264 veryfast …` / `libx265 medium …`
 */
export function encoderArgs(options: EncoderArgsOptions): string[] {
  const family = options.family;
  const codec: VideoCodec = options.codec ?? 'h264';
  const crf = options.crf ?? DEFAULT_CRF;
  const lowPower = options.lowPower ?? true;
  const vaapiDevice = options.vaapiDevice ?? DEFAULT_VAAPI_DEVICE;
  const args: string[] = [];

  if (family === 'vaapi') args.push('-vaapi_device', vaapiDevice);
  args.push('-c:v', encoderName(family, codec));

  switch (family) {
    case 'qsv':
      args.push('-preset', 'veryfast', '-async_depth', '4');
      if (lowPower) args.push('-low_power', '1');
      args.push('-global_quality', String(crf));
      break;
    case 'vaapi':
      if (lowPower) args.push('-low_power', '1');
      args.push('-rc_mode', 'CQP', '-qp', String(crf));
      break;
    case 'nvenc':
      args.push('-preset', 'p4', '-rc', 'vbr', '-cq', String(crf), '-b:v', '0');
      break;
    case 'amf':
      args.push('-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf));
      break;
    case 'videotoolbox': {
      // `-q:v` is 1..100 and inverted relative to CRF.
      const q = Math.min(100, Math.max(1, Math.round((51 - Math.min(51, crf)) / 0.4)));
      args.push('-q:v', String(q));
      break;
    }
    case 'software':
      if (codec === 'hevc') {
        args.push(
          '-preset',
          'medium',
          '-crf',
          String(crf),
          '-x265-params',
          'log-level=error',
          '-tag:v',
          'hvc1',
        );
      } else {
        args.push(
          '-preset',
          'veryfast',
          '-crf',
          String(crf),
          '-x264-params',
          'aq-mode=3:deblock=2,2:rc-lookahead=20',
        );
      }
      break;
  }

  // HEVC always needs the `hvc1` tag for Apple players.
  if (codec === 'hevc' && family !== 'software') args.push('-tag:v', 'hvc1');
  return args;
}

// ---------------------------------------------------------------------------
// Real 3-frame trial encode probing + low_power -> non-low_power -> CPU fallback
// ---------------------------------------------------------------------------

const PROBE_SECRET_ENV_RE =
  /(?:API_KEY|APIKEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY)/i;

function probeSubprocessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || PROBE_SECRET_ENV_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

const hwaccelsCache = new Map<string, string>();

/** List `ffmpeg -hwaccels` output (cached per binary path for process lifetime). */
export function listFfmpegHwaccels(ffmpegPath?: string | null): string {
  const bin =
    ffmpegPath !== undefined && ffmpegPath !== null && ffmpegPath !== '' ? ffmpegPath : 'ffmpeg';
  const cached = hwaccelsCache.get(bin);
  if (cached !== undefined) return cached;
  let text = '';
  try {
    const r = spawnSync(bin, ['-hide_banner', '-hwaccels'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      env: probeSubprocessEnv(),
    });
    text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  } catch {
    text = '';
  }
  hwaccelsCache.set(bin, text);
  return text;
}

/** List `/dev/dri/renderD*` nodes (empty on non-Linux or when absent). */
export function listDriRenderNodes(): string[] {
  try {
    return readdirSync('/dev/dri').filter((name) => name.startsWith('renderD'));
  } catch {
    return [];
  }
}

export interface EncoderProbeRunResult {
  readonly ok: boolean;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly reason?: string;
}

export interface EncoderProbeRunnerOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export type EncoderProbeRunner = (
  args: readonly string[],
  options: EncoderProbeRunnerOptions,
) => Promise<EncoderProbeRunResult>;

function killProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  try {
    if (process.platform === 'win32' && pid !== undefined && pid > 0) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000,
      });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    // Already exited.
  }
}

function runProbeProcess(
  ffmpegPath: string,
  args: readonly string[],
  options: EncoderProbeRunnerOptions,
): Promise<EncoderProbeRunResult> {
  return new Promise<EncoderProbeRunResult>((resolve) => {
    if (options.signal.aborted) {
      resolve({ ok: false, exitCode: null, reason: 'aborted' });
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawn(ffmpegPath, [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: options.env,
      });
    } catch (error) {
      resolve({
        ok: false,
        exitCode: null,
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let stderrTail = '';
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      proc.stderr?.removeAllListeners();
    };
    const settle = (result: EncoderProbeRunResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
      settle({ ok: false, exitCode: null, timedOut: true, reason: 'timeout' });
    }, options.timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      killProcessTree(proc);
      settle({ ok: false, exitCode: null, reason: 'aborted' });
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) {
      onAbort();
      return;
    }

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000);
    });
    proc.once('error', (err) => {
      settle({ ok: false, exitCode: null, reason: err.message });
    });
    proc.once('exit', (code) => {
      if (timedOut) {
        settle({ ok: false, exitCode: null, timedOut: true, reason: 'timeout' });
        return;
      }
      settle({
        ok: code === 0,
        exitCode: code,
        ...(code === 0 ? {} : { reason: stderrTail.trim().slice(-300) || `exit ${code}` }),
      });
    });
  });
}

const resolvedProbeCache = new Map<string, boolean>();
const inflightProbeCache = new Map<string, Promise<boolean>>();

/** Clear cached trial-encode results (used between isolated tests). */
export function clearEncoderProbeCache(): void {
  resolvedProbeCache.clear();
  inflightProbeCache.clear();
}

export interface ProbeEncoderWorksOptions {
  readonly ffmpegPath: string;
  readonly family: EncoderFamily;
  readonly codec?: VideoCodec;
  readonly crf?: number;
  readonly lowPower?: boolean;
  readonly vaapiDevice?: string;
  /** Override the full encoder argument list (defaults to `encoderArgs(...)`). */
  readonly args?: readonly string[];
  readonly globalArgs?: readonly string[];
  readonly timeoutMs?: number;
  readonly runner?: EncoderProbeRunner;
  readonly signal?: AbortSignal;
}

/**
 * Real 3-frame lavfi trial encode cached by
 * `${ffmpegPath}|${family}|${lowPower}|${device}|${argsHash}` (in-flight calls with
 * the same key also share one Promise so concurrent jobs spawn at most one probe).
 */
export function probeEncoderWorks(options: ProbeEncoderWorksOptions): Promise<boolean> {
  const family = options.family;
  const codec: VideoCodec = options.codec ?? 'h264';
  const lowPower = options.lowPower ?? true;
  const device = options.vaapiDevice ?? (family === 'vaapi' ? DEFAULT_VAAPI_DEVICE : '');
  const encArgs =
    options.args ??
    encoderArgs({
      family,
      codec,
      crf: options.crf,
      lowPower,
      vaapiDevice: options.vaapiDevice,
    });
  const argsHash = createHash('sha256').update(encArgs.join(' ')).digest('hex').slice(0, 16);
  const key = `${options.ffmpegPath}|${family}|${lowPower}|${device}|${argsHash}`;

  const cached = resolvedProbeCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const inflight = inflightProbeCache.get(key);
  if (inflight !== undefined) return inflight;

  const timeoutMs = Math.max(50, options.timeoutMs ?? 8000);
  const task = (async (): Promise<boolean> => {
    const ctrl = new AbortController();
    const onOuterAbort = (): void => ctrl.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const fullArgs = [
        ...(options.globalArgs ?? []),
        '-f',
        'lavfi',
        '-i',
        'color=black:s=256x256:r=30:d=0.2',
        ...encArgs,
        '-frames:v',
        '3',
        '-f',
        'null',
        '-',
      ];
      const run: EncoderProbeRunner =
        options.runner ?? ((args, runOpts) => runProbeProcess(options.ffmpegPath, args, runOpts));
      const r = await run(fullArgs, {
        signal: ctrl.signal,
        timeoutMs,
        env: probeSubprocessEnv(),
      });
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Export cancelled');
      }
      const ok = r.exitCode !== undefined && r.exitCode !== null ? r.exitCode === 0 : r.ok === true;
      resolvedProbeCache.set(key, ok);
      return ok;
    } finally {
      options.signal?.removeEventListener('abort', onOuterAbort);
      inflightProbeCache.delete(key);
    }
  })();

  inflightProbeCache.set(key, task);
  return task;
}

export interface WorkingEncoderSelection {
  readonly family: EncoderFamily;
  readonly lowPower: boolean;
  readonly args: string[];
  readonly label: string;
  readonly fellBack: boolean;
}

export interface SelectWorkingEncoderOptions {
  readonly ffmpegPath: string;
  readonly family: EncoderFamily;
  readonly codec?: VideoCodec;
  readonly crf?: number;
  readonly lowPower?: boolean;
  readonly vaapiDevice?: string;
  readonly timeoutMs?: number;
  readonly runner?: EncoderProbeRunner;
  readonly signal?: AbortSignal;
}

/**
 * Choose working encoder args in order `LP hardware -> non-LP hardware -> CPU libx264/libx265`
 * using cached 3-frame trial probes (for QSV/VAAPI families; other families pass through).
 */
export async function selectWorkingEncoderArgs(
  options: SelectWorkingEncoderOptions,
): Promise<WorkingEncoderSelection> {
  const { family } = options;
  const codec: VideoCodec = options.codec ?? 'h264';
  const crf = options.crf ?? DEFAULT_CRF;
  const wantLowPower = options.lowPower ?? true;
  const vaapiDevice = options.vaapiDevice;

  const probeOpts = (lp: boolean, fam: EncoderFamily): ProbeEncoderWorksOptions => ({
    ffmpegPath: options.ffmpegPath,
    family: fam,
    codec,
    crf,
    lowPower: lp,
    vaapiDevice,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
    signal: options.signal,
  });

  if (family === 'qsv' || family === 'vaapi') {
    if (wantLowPower) {
      const lpArgs = encoderArgs({ family, codec, crf, lowPower: true, vaapiDevice });
      if (await probeEncoderWorks(probeOpts(true, family))) {
        return {
          family,
          lowPower: true,
          args: lpArgs,
          label: `${encoderName(family, codec)}_lp`,
          fellBack: false,
        };
      }
    }
    const nonLpArgs = encoderArgs({ family, codec, crf, lowPower: false, vaapiDevice });
    if (await probeEncoderWorks(probeOpts(false, family))) {
      return {
        family,
        lowPower: false,
        args: nonLpArgs,
        label: encoderName(family, codec),
        fellBack: wantLowPower,
      };
    }
    const swArgs = encoderArgs({ family: 'software', codec, crf, lowPower: false });
    return {
      family: 'software',
      lowPower: false,
      args: swArgs,
      label: encoderName('software', codec),
      fellBack: true,
    };
  }

  const args = encoderArgs({ family, codec, crf, lowPower: false, vaapiDevice });
  return { family, lowPower: false, args, label: encoderName(family, codec), fellBack: false };
}

// ---------------------------------------------------------------------------
// Cancellable / timeout-bounded external media commands
// ---------------------------------------------------------------------------

const SECRET_ENV_KEY_RE =
  /(?:API_KEY|APIKEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY)/i;

/** FFmpeg only needs PATH/system libs/temp dirs, never LLM/TTS credentials. */
export function sanitizedSubprocessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || SECRET_ENV_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export interface RunFfmpegCommandOptions {
  readonly signal?: AbortSignal;
  /** Hard timeout in ms (`<= 0` or undefined = no timer). */
  readonly timeoutMs?: number;
  /** FFmpeg binary path (defaults to `resolveFfmpegPath() ?? 'ffmpeg'`). */
  readonly ffmpegPath?: string;
  /** Test hook invoked synchronously with the spawned child PID (and handle). */
  readonly onSpawn?: (pid: number | undefined, child: ChildProcess) => void;
  /** Test spawn override. */
  readonly spawnImpl?: typeof spawn;
  /** Kill-tree override for fake PID tests. */
  readonly treeKillImpl?: (child: ChildProcess) => void | Promise<void>;
  /** Bounded wait after SIGKILL/taskkill before rejecting on cancel/timeout (default 4000 ms). */
  readonly killExitWaitMs?: number;
}

function signalAbortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Export cancelled');
}

function makeTimeoutError(timeoutMs: number, stderrTail: string): Error & { code?: string } {
  const err: Error & { code?: string } = new Error(
    `ffmpeg timed out after ${Math.round(timeoutMs)} ms${stderrTail.length > 0 ? `: ${stderrTail.trim()}` : ''}`,
  );
  err.code = 'ETIMEDOUT';
  return err;
}

/**
 * Run an external media command (`spawn` argv array, sanitized env) with:
 * - pre-abort reject (never spawns),
 * - mid-run abort → process-tree kill (`SIGKILL` + Windows `taskkill /T /F`) →
 *   bounded wait for real child exit → reject with `signal.reason`,
 * - `timeoutMs` expiry → process-tree kill → bounded exit wait → reject with
 *   `ETIMEDOUT` error containing `timed out`,
 * - stderr pipe error guard, `finally`-style removal of abort listener and timer.
 *
 * Intended for host-spawned ffmpeg processes only (never interrupts an in-process
 * Rust NAPI `AsyncTask`).
 */
export function runFfmpegCommand(
  args: readonly string[],
  options: RunFfmpegCommandOptions = {},
): Promise<void> {
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(signalAbortError(signal));
  const bin = options.ffmpegPath ?? resolveFfmpegPath() ?? 'ffmpeg';
  const timeoutMs = options.timeoutMs;
  const spawnImpl = options.spawnImpl ?? spawn;

  return new Promise<void>((resolve, reject) => {
    let proc: ChildProcess;
    try {
      proc = spawnImpl(bin, [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: sanitizedSubprocessEnv(),
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let timedOut = false;
    let stderrTail = '';
    options.onSpawn?.(proc.pid, proc);

    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishRejectAfterKill = (makeError: () => Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void (async () => {
        await killChildProcessTree(proc, {
          ...(options.treeKillImpl === undefined ? {} : { treeKillImpl: options.treeKillImpl }),
        }).catch(() => undefined);
        await waitForChildExit(proc, options.killExitWaitMs ?? 4_000).catch(() => false);
        reject(makeError());
      })();
    };

    const onAbort = (): void => {
      finishRejectAfterKill(() => signalAbortError(signal));
    };

    proc.stderr?.on('error', () => undefined);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2_000);
    });
    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    proc.once('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) reject(makeTimeoutError(timeoutMs ?? 0, stderrTail));
      else if (signal?.aborted) reject(signalAbortError(signal));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${String(code)}: ${stderrTail.trim()}`));
    });

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        finishRejectAfterKill(() => makeTimeoutError(timeoutMs, stderrTail));
      }, timeoutMs);
      timer.unref?.();
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
