/**
 * Child process-tree termination and bounded exit waiting.
 *
 * Only ever called on `ChildProcess` handles spawned by this process. On Windows
 * `child.kill('SIGKILL')` terminates only the direct child, so we also invoke
 * `taskkill /pid <pid> /T /F` for the process tree (argv array, no shell). Tests
 * with fake PIDs must inject `treeKillImpl` so no real `taskkill` ever runs.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

export interface KillProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  /** Test override for the OS tree-kill step (direct `child.kill('SIGKILL')` still runs). */
  readonly treeKillImpl?: (child: ChildProcess) => void | Promise<void>;
  /** Injectable `spawn` for the `taskkill` helper itself (tests). */
  readonly taskkillSpawn?: typeof nodeSpawn;
  /** Bounded wait for the taskkill helper itself (default 3000 ms). */
  readonly taskkillTimeoutMs?: number;
}

/** Wait until `child` has exited (`exitCode`/`signalCode` set or `'exit'` event), bounded by `timeoutMs`. */
export function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const onError = (): void => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    timer.unref?.();
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function runTaskkill(
  pid: number,
  spawnImpl: typeof nodeSpawn,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve) => {
    let child: ChildProcess;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    try {
      child = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      finish();
      return;
    }
    child.once('exit', finish);
    child.once('error', finish);
  });
}

/**
 * Best-effort `SIGKILL` on the direct child plus process-tree kill on Windows.
 * Resolves once the tree-kill helper has exited (bounded by `taskkillTimeoutMs`).
 */
export async function killProcessTree(
  child: ChildProcess,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  try {
    child.kill('SIGKILL');
  } catch {
    // Already dead or signal unsupported — still sweep tree on Windows below.
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' && options.treeKillImpl === undefined) return;
  const pid = child.pid;
  if (options.treeKillImpl !== undefined) {
    try {
      await options.treeKillImpl(child);
    } catch {
      // Best-effort cleanup.
    }
    return;
  }
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await runTaskkill(pid, options.taskkillSpawn ?? nodeSpawn, options.taskkillTimeoutMs ?? 3_000);
}
