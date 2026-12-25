/**
 * POSIX-normalized path guards shared by the asset cache and the Bestdori URL
 * builder.
 *
 * Every cache key that crosses the host ↔ filesystem boundary is a relative,
 * POSIX-style path (`bg/scenario0/bg00001.png`). Windows separators are
 * normalised before validation so `..\..\` traversal is rejected identically on
 * Linux, macOS and Windows.
 */
import { isSafeRelativePath, toPosixPath } from '../../common/pathUtils.js';

/** Maximum length of a single path segment. */
export const MAX_PATH_SEGMENT_LENGTH = 255;

/**
 * True when `value` contains an ASCII control character (`0x00`–`0x1F`, `0x7F`).
 *
 * NUL bytes, `\x0b` and friends never belong in a cache key or bundle name and
 * are rejected everywhere a path crosses the filesystem boundary.
 */
export function containsControlCharacter(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Validate a single path segment (a file or directory name).
 *
 * Rejects empty strings, `.` / `..`, separators (`/` and `\`), drive prefixes,
 * NUL / control characters and overly long names.
 */
export function assertSafePathSegment(value: string, label = 'path segment'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Unsafe ${label}: empty value`);
  }
  if (value === '.' || value === '..') {
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)}`);
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)} (must be a single path segment)`);
  }
  if (/^[A-Za-z]:/.test(value)) {
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)} (drive prefix)`);
  }
  if (containsControlCharacter(value)) {
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)} (control character)`);
  }
  if (value.length > MAX_PATH_SEGMENT_LENGTH) {
    throw new Error(`Unsafe ${label}: ${value.length} chars exceeds ${MAX_PATH_SEGMENT_LENGTH}`);
  }
  return value;
}

/**
 * Normalise a cache-relative key to canonical POSIX form and reject anything
 * that could escape its root.
 *
 * - Windows `\` separators are converted to `/` before validation, so
 *   `..\..\etc\passwd` is rejected with Linux semantics too.
 * - Leading/trailing slashes, absolute paths, drive prefixes, empty segments,
 *   `.` / `..` segments and NUL bytes are rejected (never silently collapsed).
 */
export function normalizePosixPath(value: string, label = 'path'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Unsafe ${label}: empty path`);
  }
  if (value.includes('\0')) {
    throw new Error(`Unsafe ${label}: NUL byte`);
  }
  const normalized = toPosixPath(value).replace(/\/+$/, '');
  if (!isSafeRelativePath(normalized)) {
    throw new Error(
      `Unsafe ${label}: ${JSON.stringify(value)} (must be a relative POSIX path without . or .. segments)`,
    );
  }
  return normalized;
}

/** Non-throwing variant of {@link assertSafePathSegment}. */
export function isSafePathSegment(value: string): boolean {
  try {
    assertSafePathSegment(value);
    return true;
  } catch {
    return false;
  }
}

/** Split a validated relative POSIX path into safe segments. */
export function splitSafePosixPath(value: string, label = 'path'): string[] {
  const normalized = normalizePosixPath(value, label);
  return normalized.split('/').map((segment) => assertSafePathSegment(segment, label));
}

/** Percent-encode every segment of a validated relative POSIX path. */
export function encodePosixPath(value: string, label = 'path'): string {
  return splitSafePosixPath(value, label).map(encodeURIComponent).join('/');
}
