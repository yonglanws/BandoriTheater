/**
 * Stale temporary file sweeper (`P1-16`).
 *
 * Kept separate from `server.ts`'s `scanOutputFiles` (which intentionally skips
 * dotfiles for the frontend file list) and wired into `main.ts`'s lifecycle.
 *
 * Safety rules:
 * - Only deletes stale `.tmp-*` entries and `*.ffconcat` lists inside an explicit
 *   target dir (`outputDir`) plus stale Bandori-owned temp directories with our
 *   exact prefixes. Never touches final MP4s, `.diagnostics.json`, or user files.
 * - In `os.tmpdir()` ONLY matches Bandori-owned temp dir prefixes (never sweeps
 *   loose `.tmp-*` files or other tools' directories in system tmp).
 * - For candidate directories, skips removal if any sampled child (first 32
 *   entries) has mtime newer than the cutoff, protecting active jobs whose root
 *   directory mtime might lag behind recent file writes.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const STALE_TEMP_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1_000;

/** Exact Bandori-owned temp directory prefixes created by adapter/chromiumLauncher. */
export const BANDORI_OWNED_TEMP_DIR_PREFIXES = [
  'bandori-export-',
  'bandori-chrome-',
  'bandori-segs-',
] as const;

export function isBandoriOwnedTempDirName(name: string): boolean {
  return BANDORI_OWNED_TEMP_DIR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface SweepResult {
  removed: number;
  errors: number;
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Returns true when directory is unsafe to delete (fresh child mtime or vanished). */
async function hasFreshChildren(dirPath: string, cutoffMs: number): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir(dirPath);
  } catch {
    return true; // vanished or unreadable -> leave alone
  }
  const sample = entries.slice(0, 32);
  for (const name of sample) {
    try {
      const st = await fs.stat(path.join(dirPath, name));
      if (st.mtimeMs >= cutoffMs) return true;
    } catch {
      return true; // race / unreadable child -> conservative skip
    }
  }
  return false;
}

async function sweepEntries(
  dir: string,
  maxAgeMs: number,
  nowMs: number,
  shouldConsider: (name: string, isDir: boolean) => boolean,
): Promise<SweepResult> {
  const cutoffMs = nowMs - Math.max(0, maxAgeMs);
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return { removed: 0, errors: 0 };
    return { removed: 0, errors: 1 };
  }

  let removed = 0;
  let errors = 0;
  for (const entry of entries) {
    const isDir = entry.isDirectory();
    if (!shouldConsider(entry.name, isDir)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const st = await fs.stat(fullPath);
      if (st.mtimeMs >= cutoffMs) continue;
      if (st.isDirectory() && (await hasFreshChildren(fullPath, cutoffMs))) continue;
      await fs.rm(fullPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed += 1;
    } catch (error) {
      if (!isNotFound(error)) errors += 1;
    }
  }
  return { removed, errors };
}

/**
 * Remove stale `.tmp-*` files/dirs, `*.ffconcat` files and stale Bandori-owned
 * temp directories inside `dir` (one level; `dir` itself is never removed).
 */
export async function sweepStaleTempFiles(
  dir: string,
  maxAgeMs: number = DEFAULT_STALE_TEMP_MAX_AGE_MS,
  nowMs: number = Date.now(),
): Promise<SweepResult> {
  return sweepEntries(dir, maxAgeMs, nowMs, (name, isDir) => {
    if (name.startsWith('.tmp-')) return true;
    if (name.endsWith('.ffconcat')) return true;
    return isDir && isBandoriOwnedTempDirName(name);
  });
}

/**
 * Remove stale Bandori-owned temp dirs directly inside `tmpRoot` (defaults to
 * `os.tmpdir()`). NEVER touches non-Bandori directories or loose `.tmp-*` files.
 */
export async function sweepBandoriOsTmpTempDirs(
  maxAgeMs: number = DEFAULT_STALE_TEMP_MAX_AGE_MS,
  nowMs: number = Date.now(),
  tmpRoot: string = os.tmpdir(),
): Promise<SweepResult> {
  return sweepEntries(tmpRoot, maxAgeMs, nowMs, (name, isDir) => {
    return isDir && isBandoriOwnedTempDirName(name);
  });
}

export interface StaleTempSweeper {
  stop(): void;
  runOnce(): Promise<SweepResult>;
}

export interface StartStaleTempSweeperOptions {
  readonly outputDir: string;
  readonly maxAgeMs?: number;
  readonly intervalMs?: number;
  readonly osTmpMaxAgeMs?: number;
  readonly includeOsTmp?: boolean;
  readonly runImmediately?: boolean;
  readonly now?: () => number;
  readonly onWarn?: (message: string) => void;
}

/**
 * Run one immediate sweep plus a 6h `.unref()` interval. All errors are caught
 * and reported via `onWarn` — a sweep failure never crashes the host.
 */
export function startStaleTempSweeper(options: StartStaleTempSweeperOptions): StaleTempSweeper {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_TEMP_MAX_AGE_MS;
  const osTmpMaxAgeMs = options.osTmpMaxAgeMs ?? maxAgeMs;
  const includeOsTmp = options.includeOsTmp ?? true;
  const now = options.now ?? (() => Date.now());
  let stopped = false;
  let running = false;
  let lastResult: SweepResult = { removed: 0, errors: 0 };

  const runOnce = async (): Promise<SweepResult> => {
    if (stopped || running) return { removed: 0, errors: 0 };
    running = true;
    try {
      const nowMs = now();
      const outRes = await sweepStaleTempFiles(options.outputDir, maxAgeMs, nowMs).catch(
        (error: unknown): SweepResult => {
          options.onWarn?.(
            `[temp-sweep] outputDir sweep failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { removed: 0, errors: 1 };
        },
      );
      let tmpRes: SweepResult = { removed: 0, errors: 0 };
      if (includeOsTmp) {
        tmpRes = await sweepBandoriOsTmpTempDirs(osTmpMaxAgeMs, nowMs).catch(
          (error: unknown): SweepResult => {
            options.onWarn?.(
              `[temp-sweep] tmp sweep failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return { removed: 0, errors: 1 };
          },
        );
      }
      lastResult = {
        removed: outRes.removed + tmpRes.removed,
        errors: outRes.errors + tmpRes.errors,
      };
      if (lastResult.errors > 0) {
        options.onWarn?.(
          `[temp-sweep] completed with ${lastResult.errors} error(s) (removed ${lastResult.removed})`,
        );
      }
      return lastResult;
    } catch (error) {
      options.onWarn?.(
        `[temp-sweep] unexpected sweep error: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { removed: 0, errors: 1 };
    } finally {
      running = false;
    }
  };

  const timer = setInterval(
    () => {
      void runOnce();
    },
    Math.max(1, options.intervalMs ?? STALE_TEMP_SWEEP_INTERVAL_MS),
  );
  timer.unref?.();

  if (options.runImmediately !== false) void runOnce();

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
    runOnce,
  };
}
