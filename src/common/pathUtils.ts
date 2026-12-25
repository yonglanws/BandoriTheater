/**
 * Cross-platform POSIX path helpers + safe identifier guards.
 *
 * Everything that crosses the host ↔ renderer ↔ Rust boundary is normalized to
 * POSIX slashes (`path.posix` semantics) so Windows backslashes never leak into
 * bundle keys, URLs or `ffconcat` manifests.
 */

/** Normalize Windows backslashes to POSIX slashes. */
export function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

/** POSIX `path.basename` that also accepts Windows-style input. */
export function posixBasename(value: string): string {
  const normalized = toPosixPath(value).replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/** POSIX `path.dirname` that also accepts Windows-style input. */
export function posixDirname(value: string): string {
  const normalized = toPosixPath(value).replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  if (index === -1) return '.';
  if (index === 0) return '/';
  return normalized.slice(0, index);
}

/** POSIX `path.join` (normalizes separators, `.` and `..` segments). */
export function posixJoin(...parts: string[]): string {
  const joined = parts
    .filter((part) => part.length > 0)
    .map(toPosixPath)
    .join('/');
  if (joined.length === 0) return '.';

  const absolute = joined.startsWith('/');
  const segments: string[] = [];
  for (const segment of joined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      const last = segments[segments.length - 1];
      if (last !== undefined && last !== '..') segments.pop();
      else if (!absolute) segments.push('..');
      continue;
    }
    segments.push(segment);
  }

  const body = segments.join('/');
  if (absolute) return `/${body}`;
  return body.length > 0 ? body : '.';
}

/**
 * Safe identifier used for bundle keys, catalog ids, file stems and job ids.
 * Must start with an alphanumeric character and contain only `A-Za-z0-9._-`
 * (max 128 chars) — this rejects `..`, absolute paths and drive prefixes.
 */
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeId(value: string): boolean {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

export function assertSafeId(value: string, label = 'id'): string {
  if (!isSafeId(value)) {
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)} (must match ${SAFE_ID_PATTERN})`);
  }
  return value;
}

/**
 * True when `value` is a relative, POSIX-normalized path with no `.`/`..`
 * segments, no NUL bytes, no drive prefix and no leading slash.
 */
export function isSafeRelativePath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\0')) return false;

  const normalized = toPosixPath(value);
  if (normalized.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(normalized)) return false;

  return normalized
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * True when `candidate` is `root` itself or lives underneath it after POSIX
 * normalization. Rejects any candidate containing a `..` segment.
 * (Callers must additionally `fs.realpathSync` both sides before I/O.)
 */
export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = toPosixPath(root).replace(/\/+$/, '');
  const normalizedCandidate = toPosixPath(candidate);
  if (normalizedRoot.length === 0) return false;
  if (normalizedCandidate.split('/').includes('..')) return false;
  return (
    normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

/** Turn arbitrary text into a filename-safe stem (never empty). */
export function sanitizeFileStem(value: string, fallback = 'untitled'): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '')
    .slice(0, 96);
  return cleaned.length > 0 ? cleaned : fallback;
}
