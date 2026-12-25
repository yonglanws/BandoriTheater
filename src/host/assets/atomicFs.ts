/**
 * Atomic filesystem helpers shared by the asset cache and the catalog builder.
 *
 * Every write goes to a sibling `*.tmp` file first and is then `rename`d over
 * the target, so a crash (or a concurrent reader) never observes a partially
 * written JSON document or binary asset.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** True for Node `ErrnoException` objects (type guard for `error.code`). */
export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}

/** `mkdir -p` for the parent directory of `filePath`. */
export async function ensureParentDir(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

/**
 * Write `data` to `targetPath` atomically (`.tmp` → `rename`).
 *
 * The temporary file lives in the same directory as the target so the rename
 * stays on one filesystem (and therefore atomic on POSIX + Windows).
 */
export async function atomicWriteFile(
  targetPath: string,
  data: Uint8Array | string,
): Promise<void> {
  await ensureParentDir(targetPath);
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Serialize `value` as pretty JSON and write it atomically. */
export async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  await atomicWriteFile(targetPath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Read and parse a JSON file; returns `null` when the file does not exist. */
export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(text) as T;
}

/** Read raw bytes; returns `null` when the file does not exist. */
export async function readFileIfExists(filePath: string): Promise<Uint8Array | null> {
  try {
    const buffer = await fs.readFile(filePath);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}
