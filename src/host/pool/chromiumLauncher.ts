/**
 * Direct Chromium launcher — **HTTP-only DevTools**, zero Playwright CDP.
 *
 * Playwright attaches `Network.enable` to every page and worker, which forces
 * Chromium's DevTools pipe to base64-encode binary WebSocket video frames and
 * stalls the Node main thread in `JSON.parse`. BandoriTheater therefore spawns
 * a full Chromium binary directly and talks to it exclusively over the plain
 * HTTP DevTools endpoints:
 *
 *   - create a target: `PUT /json/new?<url>`
 *   - close a target:  `GET /json/close/<id>`
 *
 * There is **no** CDP WebSocket session, no `Network.enable`, no screenshot
 * loop and no `page.evaluate()` in the production export path.
 *
 * Binary discovery order (first hit wins):
 *   `BANDORI_CHROME_PATH` → Playwright cache (`chromium-*`, **never**
 *   `chromium_headless_shell`) → system Chrome → system Edge → system Chromium.
 *
 * The single Linux `/dev/shm` threshold lives here too: append
 * `--disable-dev-shm-usage` only when the `/dev/shm` total is below
 * `render.devShmMinMb` (default **256 MiB**) or `statfs` fails.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { readdirSync, statSync, statfsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir as osHomedir, tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULT_CONFIG } from '../../common/configSchema.js';
import { killProcessTree, waitForChildExit } from './processTree.js';

export type EnvRecord = Record<string, string | undefined>;

/** Environment variable that pins an explicit Chromium binary. */
export const CHROME_BINARY_ENV = 'BANDORI_CHROME_PATH';

/** Single Linux `/dev/shm` threshold — never 512 MiB. */
export const DEFAULT_DEV_SHM_MIN_MB = DEFAULT_CONFIG.render.devShmMinMb;
export const DEV_SHM_PATH = '/dev/shm';
export const MIB = 1024 * 1024;

/** `DevTools listening on ws://127.0.0.1:<port>/devtools/browser/<id>`. */
export const DEVTOOLS_LISTENING_RE = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S*)/;

export const LAUNCH_DEFAULTS = {
  launchTimeoutMs: 30_000,
  killGraceMs: 3_000,
} as const;

// ---------------------------------------------------------------------------
// `/dev/shm` threshold (Linux only)
// ---------------------------------------------------------------------------

export interface DevShmThresholdOptions {
  platform?: NodeJS.Platform;
  /** Threshold in MiB (`render.devShmMinMb`, default 256). `0` disables. */
  minMb?: number;
  /** Pre-computed `/dev/shm` total in bytes; `null` = stat failed. */
  totalBytes?: number | null;
  /** Injectable `statfsSync` for tests. */
  statfs?: (filePath: string) => { bsize?: number | bigint; blocks?: number | bigint };
}

/** Total bytes of `/dev/shm` (Linux), or `null` when it cannot be stat'ed. */
export function probeDevShmTotalBytes(
  statfs: (filePath: string) => { bsize?: number | bigint; blocks?: number | bigint } = statfsSync,
): number | null {
  try {
    const stats = statfs(DEV_SHM_PATH);
    const total = Number(stats.blocks ?? 0) * Number(stats.bsize ?? 0);
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
}

/**
 * Decide whether Chromium needs `--disable-dev-shm-usage`.
 *
 * Linux only. `true` when the `/dev/shm` total is **below** `minMb` MiB or when
 * the stat fails. Exactly `minMb` MiB is sufficient (strict `<`).
 */
export function shouldDisableDevShmUsage(options: DevShmThresholdOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return false;

  const minMb = options.minMb ?? DEFAULT_DEV_SHM_MIN_MB;
  if (!Number.isFinite(minMb) || minMb <= 0) return false;

  const totalBytes =
    options.totalBytes !== undefined
      ? options.totalBytes
      : probeDevShmTotalBytes(options.statfs ?? statfsSync);
  if (totalBytes === null || !Number.isFinite(totalBytes)) return true;

  return totalBytes < minMb * MIB;
}

// ---------------------------------------------------------------------------
// Binary discovery
// ---------------------------------------------------------------------------

export type ChromiumSource =
  'env' | 'playwright-cache' | 'system-chrome' | 'system-edge' | 'system-chromium';

export interface ChromiumDiscoveryResult {
  readonly path: string;
  readonly source: ChromiumSource;
  /** Every candidate path that was probed, in order. */
  readonly candidates: readonly string[];
}

export interface ChromiumDiscoveryOptions {
  env?: EnvRecord;
  platform?: NodeJS.Platform;
  homedir?: string;
  /** Injectable file-existence probe. */
  exists?: (candidate: string) => boolean;
  /** Injectable directory listing (Playwright cache). */
  readdir?: (dir: string) => string[];
}

export class ChromiumNotFoundError extends Error {
  readonly candidates: readonly string[];

  constructor(candidates: readonly string[]) {
    super(
      `No Chromium/Chrome/Edge binary found. Set ${CHROME_BINARY_ENV} to an explicit path. ` +
        `Probed ${candidates.length} candidate(s): ${candidates.join(', ')}`,
    );
    this.name = 'ChromiumNotFoundError';
    this.candidates = candidates;
  }
}

function defaultExists(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function defaultReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Playwright `chromium-<rev>` directories, newest revision first. */
function playwrightRevisions(readdir: (dir: string) => string[], cacheDir: string): string[] {
  return readdir(cacheDir)
    .filter((entry) => /^chromium-\d+$/.test(entry))
    .sort((a, b) => Number(b.split('-')[1] ?? 0) - Number(a.split('-')[1] ?? 0));
}

function playwrightCacheCandidates(
  options: ChromiumDiscoveryOptions,
  platform: NodeJS.Platform,
  home: string,
  readdir: (dir: string) => string[],
): string[] {
  const env = options.env ?? {};
  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const cacheDir = path.join(localAppData, 'ms-playwright');
    for (const revision of playwrightRevisions(readdir, cacheDir)) {
      candidates.push(path.join(cacheDir, revision, 'chrome-win64', 'chrome.exe'));
      candidates.push(path.join(cacheDir, revision, 'chrome-win', 'chrome.exe'));
    }
    return candidates;
  }

  if (platform === 'darwin') {
    const cacheDir = path.join(home, 'Library', 'Caches', 'ms-playwright');
    for (const revision of playwrightRevisions(readdir, cacheDir)) {
      candidates.push(
        path.join(
          cacheDir,
          revision,
          'chrome-mac',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
      );
      candidates.push(
        path.join(
          cacheDir,
          revision,
          'chrome-mac-arm64',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
      );
    }
    return candidates;
  }

  // Linux: `PLAYWRIGHT_BROWSERS_PATH` → `/ms-playwright` (Docker image) → ~/.cache.
  const cacheDirs = [
    env.PLAYWRIGHT_BROWSERS_PATH,
    '/ms-playwright',
    path.join(home, '.cache', 'ms-playwright'),
  ].filter((dir): dir is string => dir !== undefined && dir.trim() !== '');

  for (const cacheDir of new Set(cacheDirs)) {
    for (const revision of playwrightRevisions(readdir, cacheDir)) {
      candidates.push(path.join(cacheDir, revision, 'chrome-linux64', 'chrome'));
      candidates.push(path.join(cacheDir, revision, 'chrome-linux', 'chrome'));
    }
  }
  return candidates;
}

function systemCandidates(
  env: EnvRecord,
  platform: NodeJS.Platform,
  home: string,
): { chrome: string[]; edge: string[]; chromium: string[] } {
  if (platform === 'win32') {
    const programFiles = env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return {
      chrome: [
        path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
      edge: [
        path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ],
      chromium: [path.join(programFiles, 'Chromium', 'Application', 'chrome.exe')],
    };
  }

  if (platform === 'darwin') {
    return {
      chrome: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      ],
      edge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      chromium: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
    };
  }

  return {
    chrome: [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
    ],
    edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
    chromium: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
  };
}

/**
 * Locate a full Chromium binary. Never selects `chromium_headless_shell`
 * (headless shell cannot run the WebGL2 renderer).
 */
export function discoverChromium(options: ChromiumDiscoveryOptions = {}): ChromiumDiscoveryResult {
  const env = options.env ?? (process.env as EnvRecord);
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? osHomedir();
  const exists = options.exists ?? defaultExists;
  const readdir = options.readdir ?? defaultReaddir;

  const candidates: string[] = [];

  const explicit = env[CHROME_BINARY_ENV]?.trim();
  if (explicit !== undefined && explicit !== '') {
    candidates.push(explicit);
    if (exists(explicit)) return { path: explicit, source: 'env', candidates };
  }

  const playwright = playwrightCacheCandidates(options, platform, home, readdir);
  candidates.push(...playwright);
  for (const candidate of playwright) {
    if (exists(candidate)) return { path: candidate, source: 'playwright-cache', candidates };
  }

  const system = systemCandidates(env, platform, home);
  const groups: Array<[ChromiumSource, string[]]> = [
    ['system-chrome', system.chrome],
    ['system-edge', system.edge],
    ['system-chromium', system.chromium],
  ];
  for (const [source, group] of groups) {
    candidates.push(...group);
    for (const candidate of group) {
      if (exists(candidate)) return { path: candidate, source, candidates };
    }
  }

  throw new ChromiumNotFoundError(candidates);
}

// ---------------------------------------------------------------------------
// Chromium flags
// ---------------------------------------------------------------------------

export interface ChromiumArgsOptions {
  /** Isolated `--user-data-dir` (required — never the user's real profile). */
  userDataDir: string;
  headless?: boolean;
  platform?: NodeJS.Platform;
  /** Force the `/dev/shm` decision; defaults to `shouldDisableDevShmUsage()`. */
  disableDevShmUsage?: boolean;
  devShmMinMb?: number;
  windowSize?: { width: number; height: number };
  extraArgs?: readonly string[];
}

/**
 * Build the direct-Chromium argv. The only conditional flag is
 * `--disable-dev-shm-usage` (Linux `/dev/shm` below threshold); `--no-sandbox`
 * is always passed on Linux (container runtime).
 */
export function buildChromiumArgs(options: ChromiumArgsOptions): string[] {
  const platform = options.platform ?? process.platform;
  const windowSize = options.windowSize ?? { width: 1920, height: 1080 };
  const disableDevShmUsage =
    options.disableDevShmUsage ??
    shouldDisableDevShmUsage({ platform, minMb: options.devShmMinMb ?? DEFAULT_DEV_SHM_MIN_MB });

  const args: string[] = [
    `--user-data-dir=${options.userDataDir}`,
    ...(options.headless === false ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--mute-audio',
    '--force-color-profile=srgb',
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    '--enable-zero-copy',
    '--disable-gpu-vsync',
    '--disable-features=LocalNetworkAccessChecks',
    '--disk-cache-size=1048576',
    '--media-cache-size=1048576',
    '--disable-gpu-shader-disk-cache',
    `--window-size=${windowSize.width},${windowSize.height}`,
  ];

  if (platform === 'linux') {
    args.push('--no-sandbox');
    if (disableDevShmUsage) args.push('--disable-dev-shm-usage');
  }

  if (options.extraArgs !== undefined) args.push(...options.extraArgs);
  return args;
}

// ---------------------------------------------------------------------------
// DevTools stderr parsing + HTTP-only client
// ---------------------------------------------------------------------------

export interface DevToolsEndpoint {
  readonly wsUrl: string;
  readonly port: number;
}

/** Extract the `DevTools listening on ws://127.0.0.1:<port>/…` endpoint. */
export function parseDevToolsListening(stderr: string): DevToolsEndpoint | null {
  const match = DEVTOOLS_LISTENING_RE.exec(stderr);
  if (match === null) return null;
  const wsUrl = match[1];
  const portText = match[2];
  if (wsUrl === undefined || portText === undefined) return null;
  const port = Number.parseInt(portText, 10);
  if (!Number.isFinite(port) || port <= 0) return null;
  return { wsUrl, port };
}

/** `ws://127.0.0.1:<port>/devtools/browser/<id>` → `http://127.0.0.1:<port>`. */
export function devToolsHttpBase(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  return `http://${parsed.hostname}:${parsed.port}`;
}

export interface DevToolsTarget {
  readonly id: string;
  readonly type?: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

export class DevToolsHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(message: string, init: { status: number; url: string }) {
    super(message);
    this.name = 'DevToolsHttpError';
    this.status = init.status;
    this.url = init.url;
  }
}

/**
 * Minimal HTTP-only DevTools client. Deliberately exposes no CDP method: the
 * only operations are target create / close / list and `/json/version`.
 */
export class DevToolsHttpClient {
  readonly httpBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(httpBase: string, fetchImpl: typeof fetch = fetch) {
    this.httpBase = httpBase.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  /** `PUT /json/new?<url>` → the new target id. */
  async newTarget(url: string): Promise<string> {
    const endpoint = `${this.httpBase}/json/new?${encodeURIComponent(url)}`;
    const response = await this.fetchImpl(endpoint, { method: 'PUT' });
    if (!response.ok) {
      throw new DevToolsHttpError(`DevTools PUT /json/new failed with HTTP ${response.status}`, {
        status: response.status,
        url: endpoint,
      });
    }
    const target = (await response.json()) as Partial<DevToolsTarget>;
    if (typeof target.id !== 'string' || target.id.length === 0) {
      throw new DevToolsHttpError('DevTools /json/new returned no target id', {
        status: response.status,
        url: endpoint,
      });
    }
    return target.id;
  }

  /** `GET /json/close/<id>` — idempotent target teardown. */
  async closeTarget(targetId: string): Promise<void> {
    const endpoint = `${this.httpBase}/json/close/${encodeURIComponent(targetId)}`;
    const response = await this.fetchImpl(endpoint, { method: 'GET' });
    if (!response.ok && response.status !== 404) {
      throw new DevToolsHttpError(`DevTools GET /json/close failed with HTTP ${response.status}`, {
        status: response.status,
        url: endpoint,
      });
    }
  }

  /** `GET /json/list` — current targets (diagnostics only). */
  async listTargets(): Promise<DevToolsTarget[]> {
    const endpoint = `${this.httpBase}/json/list`;
    const response = await this.fetchImpl(endpoint, { method: 'GET' });
    if (!response.ok) {
      throw new DevToolsHttpError(`DevTools GET /json/list failed with HTTP ${response.status}`, {
        status: response.status,
        url: endpoint,
      });
    }
    const targets = (await response.json()) as unknown;
    return Array.isArray(targets) ? (targets as DevToolsTarget[]) : [];
  }

  /** `GET /json/version` — browser version banner (diagnostics only). */
  async version(): Promise<Record<string, unknown>> {
    const endpoint = `${this.httpBase}/json/version`;
    const response = await this.fetchImpl(endpoint, { method: 'GET' });
    if (!response.ok) {
      throw new DevToolsHttpError(
        `DevTools GET /json/version failed with HTTP ${response.status}`,
        {
          status: response.status,
          url: endpoint,
        },
      );
    }
    return (await response.json()) as Record<string, unknown>;
  }
}

// ---------------------------------------------------------------------------
// Direct launcher
// ---------------------------------------------------------------------------

export class ChromiumLaunchError extends Error {
  readonly exitCode: number | null;
  readonly stderrTail: string;

  constructor(message: string, init: { exitCode?: number | null; stderrTail?: string } = {}) {
    super(message);
    this.name = 'ChromiumLaunchError';
    this.exitCode = init.exitCode ?? null;
    this.stderrTail = init.stderrTail ?? '';
  }
}

export interface DirectChromiumLaunchOptions {
  /** Explicit binary; defaults to `discoverChromium()`. */
  chromePath?: string;
  /** Isolated profile dir; defaults to a fresh `<tmp>/bandori-chrome-*`. */
  userDataDir?: string;
  headless?: boolean;
  platform?: NodeJS.Platform;
  env?: EnvRecord;
  disableDevShmUsage?: boolean;
  devShmMinMb?: number;
  windowSize?: { width: number; height: number };
  extraArgs?: readonly string[];
  launchTimeoutMs?: number;
  killGraceMs?: number;
  /** Injectable `spawn` (tests). */
  spawnImpl?: typeof nodeSpawn;
  /** Injectable `fetch` for the HTTP-only DevTools calls (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable temp-dir factory (tests). */
  makeTempDir?: () => Promise<string>;
  /** Injectable process-tree kill override after SIGKILL (tests with fake PIDs). */
  killTreeImpl?: (child: ChildProcess) => void | Promise<void>;
  /** Delay before removing an unexpectedly-exited browser's temp profile (default 2000 ms). */
  exitCleanupDelayMs?: number;
}

const STDERR_TAIL_CHARS = 2_000;
const PROFILE_RM_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 200,
} as const;

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return waitForChildExit(child, timeoutMs);
}

/**
 * A directly spawned full Chromium process addressed over HTTP-only DevTools.
 */
export class DirectChromiumBrowser {
  readonly chromePath: string;
  readonly userDataDir: string;
  readonly args: readonly string[];
  readonly wsUrl: string;
  readonly port: number;
  readonly devTools: DevToolsHttpClient;

  private readonly child: ChildProcess;
  private readonly killGraceMs: number;
  private readonly ownsUserDataDir: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly treeKillImpl: ((child: ChildProcess) => void | Promise<void>) | undefined;
  private readonly exitCleanupDelayMs: number;
  private closed = false;
  private exited = false;
  private closePromise: Promise<void> | null = null;
  private exitCleanupTimer: NodeJS.Timeout | null = null;

  private constructor(init: {
    chromePath: string;
    userDataDir: string;
    args: readonly string[];
    endpoint: DevToolsEndpoint;
    devTools: DevToolsHttpClient;
    child: ChildProcess;
    killGraceMs: number;
    ownsUserDataDir: boolean;
    platform: NodeJS.Platform;
    treeKillImpl?: (child: ChildProcess) => void | Promise<void>;
    exitCleanupDelayMs: number;
  }) {
    this.chromePath = init.chromePath;
    this.userDataDir = init.userDataDir;
    this.args = init.args;
    this.wsUrl = init.endpoint.wsUrl;
    this.port = init.endpoint.port;
    this.devTools = init.devTools;
    this.child = init.child;
    this.killGraceMs = init.killGraceMs;
    this.ownsUserDataDir = init.ownsUserDataDir;
    this.platform = init.platform;
    this.treeKillImpl = init.treeKillImpl;
    this.exitCleanupDelayMs = init.exitCleanupDelayMs;
    this.child.once('exit', () => {
      this.exited = true;
      if (!this.closed && this.ownsUserDataDir) this.scheduleUnexpectedExitCleanup();
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isClosed(): boolean {
    return this.closed || this.exited;
  }

  private scheduleUnexpectedExitCleanup(): void {
    if (this.exitCleanupTimer !== null) return;
    const timer = setTimeout(
      () => {
        this.exitCleanupTimer = null;
        if (this.closed || !this.ownsUserDataDir) return;
        void rm(this.userDataDir, PROFILE_RM_OPTIONS).catch(() => undefined);
      },
      Math.max(0, this.exitCleanupDelayMs),
    );
    timer.unref?.();
    this.exitCleanupTimer = timer;
  }

  private async killTree(child: ChildProcess): Promise<void> {
    await killProcessTree(
      child,
      this.treeKillImpl !== undefined
        ? { platform: this.platform, treeKillImpl: this.treeKillImpl }
        : { platform: this.platform },
    );
  }

  /** Spawn Chromium and wait for its `DevTools listening on …` stderr line. */
  static async launch(options: DirectChromiumLaunchOptions = {}): Promise<DirectChromiumBrowser> {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? (process.env as EnvRecord);
    const chromePath = options.chromePath ?? discoverChromium({ env, platform }).path;

    const ownsUserDataDir = options.userDataDir === undefined;
    const userDataDir =
      options.userDataDir ??
      (options.makeTempDir !== undefined
        ? await options.makeTempDir()
        : await mkdtemp(path.join(tmpdir(), 'bandori-chrome-')));

    const disableDevShmUsage =
      options.disableDevShmUsage ??
      shouldDisableDevShmUsage({
        platform,
        minMb: options.devShmMinMb ?? DEFAULT_DEV_SHM_MIN_MB,
      });

    const args = buildChromiumArgs({
      userDataDir,
      headless: options.headless ?? true,
      platform,
      disableDevShmUsage,
      windowSize: options.windowSize,
      extraArgs: options.extraArgs,
    });

    const spawnImpl = options.spawnImpl ?? nodeSpawn;
    const child = spawnImpl(chromePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    const launchTimeoutMs = options.launchTimeoutMs ?? LAUNCH_DEFAULTS.launchTimeoutMs;
    const killGraceMs = options.killGraceMs ?? LAUNCH_DEFAULTS.killGraceMs;

    try {
      const endpoint = await waitForDevToolsEndpoint(child, launchTimeoutMs);
      const httpBase = devToolsHttpBase(endpoint.wsUrl);
      const devTools = new DevToolsHttpClient(httpBase, options.fetchImpl ?? fetch);
      return new DirectChromiumBrowser({
        chromePath,
        userDataDir,
        args,
        endpoint,
        devTools,
        child,
        killGraceMs,
        ownsUserDataDir,
        platform,
        ...(options.killTreeImpl === undefined ? {} : { treeKillImpl: options.killTreeImpl }),
        exitCleanupDelayMs: options.exitCleanupDelayMs ?? 2_000,
      });
    } catch (error) {
      await killProcessTree(
        child,
        options.killTreeImpl !== undefined
          ? { platform, treeKillImpl: options.killTreeImpl }
          : { platform },
      ).catch(() => undefined);
      await waitForExit(child, Math.max(3_000, killGraceMs)).catch(() => false);
      if (ownsUserDataDir) await rm(userDataDir, PROFILE_RM_OPTIONS).catch(() => undefined);
      throw error;
    }
  }

  /** Create a fresh page target via `PUT /json/new?<url>`. */
  async newTarget(url: string): Promise<string> {
    return this.devTools.newTarget(url);
  }

  /** Close a target via `GET /json/close/<id>`. */
  async closeTarget(targetId: string): Promise<void> {
    return this.devTools.closeTarget(targetId);
  }

  /**
   * `SIGTERM` → grace → `SIGKILL` (process tree on Windows) → wait for real exit →
   * remove owned temp profile (`maxRetries`). Concurrent `close()` calls share one run.
   */
  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.closePromise = this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    if (this.exitCleanupTimer !== null) {
      clearTimeout(this.exitCleanupTimer);
      this.exitCleanupTimer = null;
    }

    if (!this.exited && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const exited = await waitForExit(this.child, this.killGraceMs);
      if (!exited && !this.exited && this.child.exitCode === null) {
        await this.killTree(this.child);
      }
    }

    // Never delete the profile before SIGKILL/SIGTERM child has actually exited.
    await waitForExit(this.child, Math.max(3_000, this.killGraceMs));

    if (this.ownsUserDataDir) {
      await rm(this.userDataDir, PROFILE_RM_OPTIONS).catch(() => undefined);
    }
  }
}

function waitForDevToolsEndpoint(
  child: ChildProcess,
  timeoutMs: number,
): Promise<DevToolsEndpoint> {
  return new Promise<DevToolsEndpoint>((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    const finish = (endpoint: DevToolsEndpoint): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(endpoint);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const endpoint = parseDevToolsListening(buffer);
      if (endpoint !== null) finish(endpoint);
    };

    const onExit = (code: number | null): void => {
      fail(
        new ChromiumLaunchError(
          `Chromium exited before announcing a DevTools endpoint (exit code ${String(code)})`,
          { exitCode: code, stderrTail: buffer.slice(-STDERR_TAIL_CHARS) },
        ),
      );
    };

    const onError = (error: Error): void => {
      fail(new ChromiumLaunchError(`Failed to spawn Chromium: ${error.message}`));
    };

    const timer = setTimeout(() => {
      fail(
        new ChromiumLaunchError(
          `Chromium did not announce a DevTools endpoint within ${timeoutMs} ms`,
          {
            stderrTail: buffer.slice(-STDERR_TAIL_CHARS),
          },
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}
