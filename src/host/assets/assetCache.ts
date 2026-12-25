/**
 * Disk cache manager for Bestdori assets (`cache/assets/`).
 *
 * Every entry is fetch-on-miss, byte-validated, atomically written and
 * single-flight de-duplicated so two concurrent jobs can never race the same
 * file. Paths are always validated through `pathSafety.ts` (POSIX, relative,
 * no `..`) and resolved beneath the cache root; the Bestdori SPA fallback trap
 * (`200 text/html`) is rejected by `BestdoriClient` before bytes reach disk.
 *
 * Layout (docs/research/04 §4.2):
 *   assets/live2d/chara/{bundleKey}/...   (plus deduplicated {id}_general/)
 *   assets/bg/scenario{N}/bg{ID:05d}.png
 *   assets/bg/thumb/bg{ID:05d}_s.png
 *   assets/sound/scenario_bgm/{key}/{file}.mp3
 *   assets/sound/bgm/{file}.mp3
 *   assets/sound/se/{seBundle}/{file}.mp3
 *   assets/scenario/{region}/{category}/{bundle}/{file}.asset
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  ModelManifestEntrySchema,
  RegionTagSchema,
  type RegionTag,
} from '../../common/assetSchema.js';
import { assertSafeId, posixJoin } from '../../common/pathUtils.js';
import { atomicWriteFile, atomicWriteJson, readFileIfExists, readJsonFile } from './atomicFs.js';
import {
  BestdoriClient,
  isNotFoundLikeError,
  type BestdoriClientOptions,
  type BestdoriRequestOptions,
} from './bestdoriClient.js';
import {
  LIVE2D_CHARA_ROOT,
  resolveLive2dBundle,
  validateMocBytes,
  type Live2dBundleSource,
  type ModelManifest,
  type ResolvedLive2dBundle,
} from './live2dResolver.js';
import { assertSafePathSegment, normalizePosixPath, splitSafePosixPath } from './pathSafety.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_ASSETS_CACHE_DIR = 'cache/assets';

/** `bg01000` → `bg/scenario100`. */
export const BG_BUNDLE_ROOT = 'bg';
export const SONG_BGM_BUNDLE_ROOT = 'sound/bgm';
export const SE_BUNDLE_ROOT = 'sound/se';
export const SCENARIO_ROOT = 'scenario';
export const LIVE2D_COMPLETE_MARKER = '.complete.json';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A cached or fetched asset failed magic-byte / payload validation. */
export class InvalidAssetBytesError extends Error {
  readonly localPath: string;

  constructor(localPath: string, message: string) {
    super(`${localPath}: ${message}`);
    this.name = 'InvalidAssetBytesError';
    this.localPath = localPath;
  }
}

// ---------------------------------------------------------------------------
// Magic byte validators
// ---------------------------------------------------------------------------

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  for (let index = 0; index < PNG_MAGIC.length; index += 1) {
    if (bytes[index] !== PNG_MAGIC[index]) return false;
  }
  return true;
}

/**
 * True for an MP3 payload: an `ID3` tag header or an MPEG audio frame sync
 * (`0xFF` + 3 sync bits, with a non-`0xFF` MPEG-version/layer byte).
 */
export function isMp3Bytes(bytes: Uint8Array): boolean {
  if (bytes.length < 3) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  if (bytes.length < 4) return false;
  const second = bytes[1] ?? 0;
  return bytes[0] === 0xff && second >= 0xe0 && second !== 0xff;
}

/** True when the payload parses as a JSON object (scenario `.asset` files). */
export function isJsonObjectBytes(bytes: Uint8Array): boolean {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim();
  if (!text.startsWith('{')) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function assertPngBytes(bytes: Uint8Array, localPath: string): void {
  if (!isPngBytes(bytes)) throw new InvalidAssetBytesError(localPath, 'expected PNG magic bytes');
}

function assertMp3Bytes(bytes: Uint8Array, localPath: string): void {
  if (!isMp3Bytes(bytes)) throw new InvalidAssetBytesError(localPath, 'expected MP3 magic bytes');
}

function assertJsonObjectBytes(bytes: Uint8Array, localPath: string): void {
  if (!isJsonObjectBytes(bytes)) {
    throw new InvalidAssetBytesError(localPath, 'expected a JSON object payload');
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AssetCacheOptions {
  /** Cache root; defaults to `cache/assets`. Relative to `process.cwd()`. */
  cacheDir?: string;
  /** Shared polite client; one is created when omitted. */
  client?: BestdoriClient;
  /** Client options used when `client` is omitted. */
  clientOptions?: BestdoriClientOptions;
}

export interface CachedAsset {
  /** Cache-relative POSIX path (`bg/scenario0/bg00001.png`). */
  readonly localPath: string;
  /** Absolute filesystem path inside the cache root. */
  readonly absolutePath: string;
  /** Bytes on disk (or fetched). */
  readonly bytes: Uint8Array;
  /** Winning region; `null` when served from cache (origin region unknown). */
  readonly region: RegionTag | null;
}

export interface CachedLive2dBundle {
  readonly bundleKey: string;
  readonly region: RegionTag;
  readonly manifest: ModelManifest;
  /** Cache-relative path of the synthesized Cubism 2 `model.json`. */
  readonly modelJsonPath: string;
  /** Absolute path of the synthesized Cubism 2 `model.json`. */
  readonly modelJsonAbsolutePath: string;
  /** Every cached file in the bundle, keyed by cache-relative POSIX path. */
  readonly files: ReadonlyArray<{ readonly localPath: string; readonly absolutePath: string }>;
}

export interface Live2dBundleRequestOptions extends BestdoriRequestOptions {
  /** Pre-fetched `buildData.asset` bytes. */
  readonly buildDataBytes?: Uint8Array;
  /** Pre-resolved bundle; skips the network when supplied. */
  readonly resolved?: ResolvedLive2dBundle;
  readonly characterId?: number;
}

export interface BgmCacheRequest {
  /** Cache key (`03_normal` or `bgm001`). */
  readonly key: string;
  /** Bundle path (`sound/scenario/bgm/03_normal` or `sound/bgm001`). */
  readonly bundlePath: string;
  /** Exact, case-sensitive file name from the explorer listing. */
  readonly fileName: string;
}

export interface SeCacheRequest {
  readonly seBundleName: string;
  readonly seName: string;
  /** Defaults to `${seName}.mp3`. */
  readonly fileName?: string;
}

type RegionRequestOptions = BestdoriRequestOptions & { regions?: readonly RegionTag[] };

const Live2dCompleteMarkerSchema = z.object({
  bundleKey: z.string().min(1),
  region: RegionTagSchema,
  modelJsonPath: z.string().min(1),
  files: z.array(z.string().min(1)),
  manifest: ModelManifestEntrySchema,
  verifiedAt: z.string(),
});
type Live2dCompleteMarker = z.infer<typeof Live2dCompleteMarkerSchema>;

// ---------------------------------------------------------------------------
// Single-flight
// ---------------------------------------------------------------------------

class SingleFlight {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = task().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function stripRegions(options: RegionRequestOptions): {
  regions: readonly RegionTag[] | undefined;
  requestOptions: BestdoriRequestOptions;
} {
  const { regions, ...requestOptions } = options;
  return { regions, requestOptions };
}

// ---------------------------------------------------------------------------
// AssetCache
// ---------------------------------------------------------------------------

export class AssetCache {
  /** Cache root, normalized to POSIX (`cache/assets`). */
  readonly cacheDir: string;
  /** Absolute cache root. */
  readonly absoluteCacheDir: string;
  /** Shared Bestdori client (also used for region fallback). */
  readonly client: BestdoriClient;

  private readonly flight = new SingleFlight();

  constructor(options: AssetCacheOptions = {}) {
    this.cacheDir = normalizePosixPath(options.cacheDir ?? DEFAULT_ASSETS_CACHE_DIR, 'cacheDir');
    this.absoluteCacheDir = path.resolve(process.cwd(), ...this.cacheDir.split('/'));
    this.client = options.client ?? new BestdoriClient(options.clientOptions);
  }

  // -------------------------------------------------------------------------
  // Path helpers
  // -------------------------------------------------------------------------

  /** Resolve a cache-relative POSIX path to its absolute filesystem path. */
  absolutePathFor(localPath: string): string {
    const normalized = normalizePosixPath(localPath, 'localPath');
    return path.resolve(this.absoluteCacheDir, ...normalized.split('/'));
  }

  /** Cache-relative POSIX path for a bundle file (`live2d/chara/036_general/x.png`). */
  bundleFilePath(bundlePath: string, fileName: string): string {
    return posixJoin(
      normalizePosixPath(bundlePath, 'bundlePath'),
      assertSafePathSegment(fileName, 'fileName'),
    );
  }

  // -------------------------------------------------------------------------
  // Core fetch + cache primitives
  // -------------------------------------------------------------------------

  private async readCached(localPath: string): Promise<Uint8Array | null> {
    return readFileIfExists(this.absolutePathFor(localPath));
  }

  private async storeFile(localPath: string, bytes: Uint8Array): Promise<void> {
    await atomicWriteFile(this.absolutePathFor(localPath), bytes);
  }

  /** Fetch a bundle file from a pinned region, rejecting HTML SPA fallbacks. */
  private async fetchFromRegion(
    region: RegionTag,
    bundlePath: string,
    fileName: string,
    options: BestdoriRequestOptions = {},
  ): Promise<Uint8Array> {
    const url = this.client.resolveAssetUrl(region, bundlePath, fileName);
    return this.client.fetchBytes(url, options);
  }

  /**
   * Ensure a single asset file is cached under `localPath`.
   *
   * Cache hits are re-validated; a corrupt entry is re-fetched. A miss walks
   * the region fallback chain (`cn → jp → en → tw → kr`) and returns the first
   * region whose bytes pass `validate`.
   */
  private async ensureFile(params: {
    localPath: string;
    bundlePath: string;
    fileName: string;
    validate: (bytes: Uint8Array, localPath: string) => void;
    regions?: readonly RegionTag[] | undefined;
    requestOptions?: BestdoriRequestOptions;
    regionHint?: RegionTag | undefined;
  }): Promise<CachedAsset> {
    const localPath = normalizePosixPath(params.localPath, 'localPath');
    return this.flight.run(`file:${localPath}`, async () => {
      const cached = await this.readCached(localPath);
      if (cached) {
        try {
          params.validate(cached, localPath);
          return {
            localPath,
            absolutePath: this.absolutePathFor(localPath),
            bytes: cached,
            region: params.regionHint ?? null,
          };
        } catch {
          // Corrupt/legacy cache entry: fall through and re-fetch.
        }
      }

      const { region, value: bytes } = await this.client.withRegionFallback(
        async (candidate) => {
          const fetched = await this.fetchFromRegion(
            candidate,
            params.bundlePath,
            params.fileName,
            params.requestOptions,
          );
          params.validate(fetched, localPath);
          return fetched;
        },
        { regions: params.regions, signal: params.requestOptions?.signal },
      );

      await this.storeFile(localPath, bytes);
      return {
        localPath,
        absolutePath: this.absolutePathFor(localPath),
        bytes,
        region,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Backgrounds
  // -------------------------------------------------------------------------

  /** `bg01000` → `bg/scenario100`. */
  static backgroundBundlePath(bgId: string): string {
    const digits = /^bg(\d+)$/.exec(bgId)?.[1];
    if (!digits) throw new Error(`Unsafe bgId: ${JSON.stringify(bgId)}`);
    const scenario = Math.floor(Number.parseInt(digits, 10) / 10);
    return `${BG_BUNDLE_ROOT}/scenario${scenario}`;
  }

  /** Ensure a full-size background PNG is cached; returns its local path. */
  async ensureBackground(bgId: string, options: RegionRequestOptions = {}): Promise<CachedAsset> {
    const safeBgId = assertSafePathSegment(bgId, 'bgId');
    if (!/^bg\d+$/.test(safeBgId)) {
      throw new Error(`Unsafe bgId: ${JSON.stringify(bgId)}`);
    }
    const bundlePath = AssetCache.backgroundBundlePath(safeBgId);
    const fileName = `${safeBgId}.png`;
    const { regions, requestOptions } = stripRegions(options);
    return this.ensureFile({
      localPath: this.bundleFilePath(bundlePath, fileName),
      bundlePath,
      fileName,
      validate: assertPngBytes,
      regions,
      requestOptions,
    });
  }

  /** Ensure a 256×256 `story/bg/backgroundNNN` thumbnail is cached. */
  async ensureBackgroundThumb(
    bgId: string,
    options: RegionRequestOptions = {},
  ): Promise<CachedAsset> {
    const safeBgId = assertSafePathSegment(bgId, 'bgId');
    const digits = /^bg(\d+)$/.exec(safeBgId)?.[1];
    if (!digits) throw new Error(`Unsafe bgId: ${JSON.stringify(bgId)}`);
    const thumbIndex = Math.floor(Number.parseInt(digits, 10) / 100);
    const bundlePath = `story/bg/background${String(thumbIndex).padStart(3, '0')}`;
    const fileName = `${safeBgId}_s.png`;
    const { regions, requestOptions } = stripRegions(options);
    return this.ensureFile({
      localPath: posixJoin(BG_BUNDLE_ROOT, 'thumb', fileName),
      bundlePath,
      fileName,
      validate: assertPngBytes,
      regions,
      requestOptions,
    });
  }

  // -------------------------------------------------------------------------
  // Audio
  // -------------------------------------------------------------------------

  /** Ensure a scenario or song BGM MP3 is cached. */
  async ensureBgm(
    request: BgmCacheRequest,
    options: RegionRequestOptions = {},
  ): Promise<CachedAsset> {
    const key = assertSafePathSegment(request.key, 'bgm key');
    const bundlePath = normalizePosixPath(request.bundlePath, 'bgm bundlePath');
    const fileName = assertSafePathSegment(request.fileName, 'bgm fileName');
    const isSong =
      bundlePath === SONG_BGM_BUNDLE_ROOT || bundlePath.startsWith(`${SONG_BGM_BUNDLE_ROOT}/`);
    const localPath = isSong
      ? posixJoin('sound', 'bgm', fileName)
      : posixJoin('sound', 'scenario_bgm', key, fileName);
    const { regions, requestOptions } = stripRegions(options);
    return this.ensureFile({
      localPath,
      bundlePath,
      fileName,
      validate: assertMp3Bytes,
      regions,
      requestOptions,
    });
  }

  /** Ensure a sound-effect MP3 is cached under `sound/se/{bundle}/{file}`. */
  async ensureSe(
    request: SeCacheRequest,
    options: RegionRequestOptions = {},
  ): Promise<CachedAsset> {
    const seBundleName = assertSafePathSegment(request.seBundleName, 'seBundleName');
    const seName = assertSafePathSegment(request.seName, 'seName');
    const fileName = assertSafePathSegment(request.fileName ?? `${seName}.mp3`, 'se fileName');
    const bundlePath = `${SE_BUNDLE_ROOT}/${seBundleName}`;
    const { regions, requestOptions } = stripRegions(options);
    return this.ensureFile({
      localPath: this.bundleFilePath(bundlePath, fileName),
      bundlePath,
      fileName,
      validate: assertMp3Bytes,
      regions,
      requestOptions,
    });
  }

  // -------------------------------------------------------------------------
  // Scenarios
  // -------------------------------------------------------------------------

  /**
   * Ensure an official GBP scenario `.asset` JSON is cached for `region`.
   * `pathKey` is `"{category}/{bundle}/{file}"` (e.g.
   * `eventstory/event245/Scenarioevent245-01.asset`).
   */
  async ensureScenario(
    region: RegionTag,
    pathKey: string,
    options: BestdoriRequestOptions = {},
  ): Promise<CachedAsset> {
    const parsedRegion = RegionTagSchema.safeParse(region);
    if (!parsedRegion.success) {
      throw new Error(`Unknown Bestdori region tag: ${JSON.stringify(region)}`);
    }
    const normalizedKey = normalizePosixPath(pathKey, 'scenario pathKey');
    const segments = splitSafePosixPath(normalizedKey, 'scenario pathKey');
    const fileName = segments[segments.length - 1];
    const bundlePath = segments.slice(0, -1).join('/');
    if (!fileName || bundlePath.length === 0) {
      throw new Error(
        `Scenario pathKey must be "{category}/{bundle}/{file}": ${JSON.stringify(pathKey)}`,
      );
    }
    return this.ensureFile({
      localPath: posixJoin(SCENARIO_ROOT, parsedRegion.data, normalizedKey),
      bundlePath,
      fileName,
      validate: assertJsonObjectBytes,
      regions: [parsedRegion.data],
      requestOptions: options,
      regionHint: parsedRegion.data,
    });
  }

  // -------------------------------------------------------------------------
  // Live2D bundles
  // -------------------------------------------------------------------------

  /**
   * Ensure a complete Cubism 2.1 Live2D bundle is cached.
   *
   * Pins the winning region for the whole bundle (never mixing a `cn`
   * `buildData.asset` with `jp` textures). Every referenced file is written
   * atomically, the `.moc` is magic-byte validated, the synthesized Cubism 2
   * `model.json` is written next to the costume files, and a `.complete.json`
   * marker makes subsequent calls network-free.
   */
  async ensureLive2dBundle(
    bundleKey: string,
    options: Live2dBundleRequestOptions = {},
  ): Promise<CachedLive2dBundle> {
    const safeBundleKey = assertSafeId(bundleKey, 'bundleKey');
    return this.flight.run(`live2d:${safeBundleKey}`, async () => {
      const markerPath = posixJoin(LIVE2D_CHARA_ROOT, safeBundleKey, LIVE2D_COMPLETE_MARKER);
      const cached = await this.readCompleteMarker(markerPath);
      if (cached && (await this.markerFilesPresent(cached))) {
        return this.toCachedBundle(cached);
      }

      const resolved =
        options.resolved ?? (await this.resolveLive2dForBundle(safeBundleKey, options));
      const region = resolved.manifest.region;

      const written: Array<{ localPath: string; absolutePath: string }> = [];
      for (const file of resolved.files) {
        const localPath = normalizePosixPath(file.localPath, 'live2d localPath');
        if (/\.moc3?$/i.test(file.fileName) && !validateMocBytes(file.bytes)) {
          throw new InvalidAssetBytesError(
            localPath,
            `expected "moc\\x0b" or "MOC3" magic bytes for ${file.fileName}`,
          );
        }
        await this.storeFile(localPath, file.bytes);
        written.push({ localPath, absolutePath: this.absolutePathFor(localPath) });
      }

      const modelJsonPath = normalizePosixPath(resolved.modelJsonPath, 'modelJsonPath');
      await atomicWriteJson(this.absolutePathFor(modelJsonPath), resolved.modelJson);

      const marker: Live2dCompleteMarker = {
        bundleKey: safeBundleKey,
        region,
        modelJsonPath,
        files: written.map((file) => file.localPath),
        manifest: resolved.manifest,
        verifiedAt: new Date().toISOString(),
      };
      await atomicWriteJson(this.absolutePathFor(markerPath), marker);
      return this.toCachedBundle(marker);
    });
  }

  private async readCompleteMarker(markerPath: string): Promise<Live2dCompleteMarker | null> {
    try {
      const raw = await readJsonFile<unknown>(this.absolutePathFor(markerPath));
      if (raw === null) return null;
      const parsed = Live2dCompleteMarkerSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async markerFilesPresent(marker: Live2dCompleteMarker): Promise<boolean> {
    const paths = [...marker.files, marker.modelJsonPath];
    for (const localPath of paths) {
      if ((await this.readCached(localPath)) === null) return false;
    }
    return true;
  }

  private toCachedBundle(marker: Live2dCompleteMarker): CachedLive2dBundle {
    return {
      bundleKey: marker.bundleKey,
      region: marker.region,
      manifest: marker.manifest,
      modelJsonPath: marker.modelJsonPath,
      modelJsonAbsolutePath: this.absolutePathFor(marker.modelJsonPath),
      files: marker.files.map((localPath) => ({
        localPath,
        absolutePath: this.absolutePathFor(localPath),
      })),
    };
  }

  /**
   * Resolve a bundle across the region fallback chain.
   *
   * The costume bundle's `buildData.asset` pins the region; every referenced
   * file is fetched from that same region with `{id}_general` cross-bundle
   * fallback.
   */
  private async resolveLive2dForBundle(
    bundleKey: string,
    options: Live2dBundleRequestOptions,
  ): Promise<ResolvedLive2dBundle> {
    const costumeBundleName = posixJoin(LIVE2D_CHARA_ROOT, bundleKey);

    const { value } = await this.client.withRegionFallback(async (candidate) => {
      const source: Live2dBundleSource = {
        fetchFile: async (bundleName, fileName) => {
          try {
            return await this.fetchFromRegion(candidate, bundleName, fileName, options);
          } catch (error) {
            if (isNotFoundLikeError(error)) return null;
            throw error;
          }
        },
        listBundle: async (bundleName) => {
          try {
            return await this.client.fetchExplorerList(candidate, bundleName, options);
          } catch (error) {
            if (isNotFoundLikeError(error)) return null;
            throw error;
          }
        },
      };

      const buildDataBytes =
        options.buildDataBytes ??
        (await this.fetchFromRegion(candidate, costumeBundleName, 'buildData.asset', options));

      return resolveLive2dBundle({
        bundleKey,
        region: candidate,
        source,
        characterId: options.characterId,
        buildDataBytes,
      });
    });

    return value;
  }

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

  /** Read a cached file's bytes (throws on miss). */
  async readCachedFile(localPath: string): Promise<Uint8Array> {
    const bytes = await this.readCached(localPath);
    if (!bytes) throw new Error(`Asset not in cache: ${localPath}`);
    return bytes;
  }

  /** True when a cache-relative path exists on disk. */
  async has(localPath: string): Promise<boolean> {
    return (await this.readCached(localPath)) !== null;
  }

  /** SHA-256 of a cached file, or `null` when absent. */
  async sha256(localPath: string): Promise<string | null> {
    const bytes = await this.readCached(localPath);
    return bytes ? sha256Hex(bytes) : null;
  }
}

/** Convenience factory matching the `assets.cacheDir` config field. */
export function createAssetCache(options: AssetCacheOptions = {}): AssetCache {
  return new AssetCache(options);
}
