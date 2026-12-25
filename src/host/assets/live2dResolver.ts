/**
 * Bestdori `buildData.asset` → Cubism 2.1 Live2D bundle resolver.
 *
 * Every GBP Live2D model verified from 2017 through late 2026 is Cubism 2.1
 * (`moc\x0b`), but costumes routinely split their files across bundles:
 * `texture_00.png` lives in `live2d/chara/{id}_general` while `texture_01.png`
 * lives in the costume bundle (Mutsumi `338_casual-2023` ships both locally),
 * and late costumes override `.mtn` files inside the costume bundle. This
 * module:
 *
 * - parses `buildData.asset` (both the Unity `{ Base: {...} }` wrapper and a
 *   flat object), stripping the `.bytes` suffix and defaulting texture
 *   extensions;
 * - resolves every referenced file across candidate bundles (costume →
 *   `{id}_general` → costume) and de-duplicates `.mtn` overrides;
 * - normalises the `idle` / `idle01` expression + motion naming drift;
 * - validates `.moc` magic bytes (`moc\x0b` / `MOC3`) so an HTML SPA fallback
 *   page can never poison the cache;
 * - emits a schema-validated `ModelManifestEntry` (`ModelManifest`) and a
 *   `pixi-live2d-display-lipsyncpatch/cubism2`-ready `model.json`.
 */
import {
  BuildDataManifestSchema,
  ModelManifestEntrySchema,
  type BuildDataAssetRef,
  type BuildDataManifest,
  type ModelManifestEntry,
  type ModelRuntime,
  type RegionTag,
} from '../../common/assetSchema.js';
import { posixJoin } from '../../common/pathUtils.js';
import { looksLikeHtmlDocument, parseJsonBytes } from './bestdoriClient.js';
import { assertSafePathSegment, normalizePosixPath } from './pathSafety.js';

/** `ModelManifestEntry` alias used by the resolver/consumer API. */
export type ModelManifest = ModelManifestEntry;

/** Bestdori bundle root for character Live2D assets. */
export const LIVE2D_CHARA_ROOT = 'live2d/chara';

/** `buildData.asset` file name inside a costume bundle. */
export const BUILD_DATA_ASSET_NAME = 'buildData.asset';

/** Synthesized Cubism 2 `model.json` file name inside a costume bundle. */
export const SYNTHESIZED_MODEL_JSON_NAME = 'model.synthesized.json';

/** Layout used when `buildData.asset` carries none (matches Live2D samples). */
export const DEFAULT_CUBISM2_LAYOUT: Readonly<Cubism2Layout> = {
  width: 2,
  height: 2,
  center_x: 0,
  center_y: 0,
};

// ---------------------------------------------------------------------------
// Cubism 2 `model.json` shapes (pixi-live2d-display-lipsyncpatch/cubism2)
// ---------------------------------------------------------------------------

export interface Cubism2Layout {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  center_x?: number;
  center_y?: number;
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

export interface Cubism2HitArea {
  name: string;
  id: string;
}

export interface Cubism2MotionJson {
  file: string;
  sound?: string;
  fade_in?: number;
  fade_out?: number;
}

export interface Cubism2ExpressionJson {
  name: string;
  file: string;
}

export interface Cubism2ModelJson {
  name: string;
  model: string;
  textures: string[];
  physics?: string;
  layout?: Cubism2Layout;
  hit_areas?: Cubism2HitArea[];
  motions: Record<string, Cubism2MotionJson[]>;
  expressions: Cubism2ExpressionJson[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A bundle could not be resolved from its `buildData.asset` + referenced files. */
export class Live2dResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Live2dResolutionError';
  }
}

/** The bytes served for a `.moc` file are neither Cubism 2.1 nor Cubism 4/5. */
export class InvalidMocMagicError extends Live2dResolutionError {
  readonly label: string;
  readonly headHex: string;

  constructor(label: string, bytes: Uint8Array) {
    const headHex = Array.from(bytes.subarray(0, 8), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join(' ');
    const htmlHint = looksLikeHtmlDocument(bytes) ? ' (looks like an HTML SPA fallback page)' : '';
    super(
      `${label} is not a Live2D moc file: expected "moc\\x0b" (Cubism 2.1) or "MOC3" (Cubism 4/5), got [${headHex}]${htmlHint}`,
    );
    this.name = 'InvalidMocMagicError';
    this.label = label;
    this.headHex = headHex;
  }
}

// ---------------------------------------------------------------------------
// Magic byte validation
// ---------------------------------------------------------------------------

const CUBISM2_MAGIC = [0x6d, 0x6f, 0x63, 0x0b] as const; // "moc\x0b"
const CUBISM4_MAGIC = [0x4d, 0x4f, 0x43, 0x33] as const; // "MOC3"

function startsWithBytes(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let index = 0; index < magic.length; index += 1) {
    if (bytes[index] !== magic[index]) return false;
  }
  return true;
}

/** Detect the Live2D runtime from the leading magic bytes, or `null` when invalid. */
export function detectMocRuntime(bytes: Uint8Array): ModelRuntime | null {
  if (startsWithBytes(bytes, CUBISM2_MAGIC)) return 'cubism2';
  if (startsWithBytes(bytes, CUBISM4_MAGIC)) return 'cubism4';
  return null;
}

/**
 * True when `bytes` start with `moc\x0b` (Cubism 2.1) or `MOC3` (Cubism 4/5).
 * Rejects HTML error pages, empty bodies and truncated downloads.
 */
export function validateMocBytes(bytes: Uint8Array): boolean {
  return detectMocRuntime(bytes) !== null;
}

/** Throwing variant of {@link validateMocBytes}; returns the detected runtime. */
export function assertValidMocBytes(bytes: Uint8Array, label = 'moc'): ModelRuntime {
  const runtime = detectMocRuntime(bytes);
  if (runtime === null) throw new InvalidMocMagicError(label, bytes);
  return runtime;
}

// ---------------------------------------------------------------------------
// buildData.asset parsing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBuildDataRef(
  ref: BuildDataAssetRef,
  options: { defaultExtension?: string } = {},
): BuildDataAssetRef {
  let fileName = ref.fileName.trim().replace(/\.bytes$/i, '');
  if (options.defaultExtension && !/\.[A-Za-z0-9]+$/.test(fileName)) {
    fileName += options.defaultExtension;
  }
  const rawBundle = normalizePosixPath(ref.bundleName.trim(), 'buildData bundleName');
  const bundleName = rawBundle.includes('/') ? rawBundle : posixJoin(LIVE2D_CHARA_ROOT, rawBundle);
  return {
    bundleName,
    fileName: assertSafePathSegment(fileName, 'buildData fileName'),
  };
}

/** Strip `.bytes` from `model`/`motions[]`, default texture extensions, validate segments. */
export function normalizeBuildDataManifest(manifest: BuildDataManifest): BuildDataManifest {
  const normalized: BuildDataManifest = {
    ...manifest,
    model: normalizeBuildDataRef(manifest.model),
    textures: manifest.textures.map((ref) =>
      normalizeBuildDataRef(ref, { defaultExtension: '.png' }),
    ),
    motions: manifest.motions.map((ref) => normalizeBuildDataRef(ref)),
    expressions: manifest.expressions.map((ref) => normalizeBuildDataRef(ref)),
  };
  if (manifest.physics) normalized.physics = normalizeBuildDataRef(manifest.physics);
  if (manifest.transition) normalized.transition = normalizeBuildDataRef(manifest.transition);
  return normalized;
}

/**
 * Parse a Bestdori `buildData.asset` document.
 *
 * Accepts the Unity wrapper (`{ Base: { ... } }`) or a flat object, and a raw
 * JSON string. The Craft Egg typo `praramGeneralA` is preserved verbatim by
 * `BuildDataManifestSchema`.
 */
export function parseBuildDataAsset(raw: unknown): BuildDataManifest {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch (error) {
      throw new Live2dResolutionError(
        `buildData.asset is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!isRecord(value)) {
    throw new Live2dResolutionError('buildData.asset must be a JSON object');
  }
  const base = isRecord(value.Base) ? value.Base : value;
  const parsed = BuildDataManifestSchema.safeParse(base);
  if (!parsed.success) {
    throw new Live2dResolutionError(
      `buildData.asset failed schema validation: ${parsed.error.message}`,
    );
  }
  return normalizeBuildDataManifest(parsed.data);
}

// ---------------------------------------------------------------------------
// Naming helpers (`.mtn`, `.exp.json`, `idle` vs `idle01`)
// ---------------------------------------------------------------------------

/** `angry01.mtn.bytes` → `angry01`. */
export function motionNameFromFile(fileName: string): string {
  return fileName.replace(/\.bytes$/i, '').replace(/\.mtn$/i, '');
}

/** `idle01.exp.json` → `idle01`. */
export function expressionNameFromFile(fileName: string): string {
  return fileName.replace(/\.bytes$/i, '').replace(/\.exp\.json$/i, '');
}

const IDLE_EXPRESSION_PREFERENCE = ['idle', 'idle01'] as const;
const IDLE_MOTION_PREFERENCE = ['idle', 'idle01'] as const;

function findPreferredName(names: readonly string[], preferred: readonly string[]): string | null {
  for (const candidate of preferred) {
    const match = names.find((name) => name.toLowerCase() === candidate);
    if (match) return match;
  }
  return null;
}

/**
 * `idle` → `idle`, else `idle01` → `idle01`, else the first expression name.
 * GBP models are inconsistent (`036_general` ships `idle.exp.json`, classic
 * models ship `idle01.exp.json`); files are never renamed on disk.
 */
export function resolveIdleExpressionName(expressionNames: readonly string[]): string {
  return (
    findPreferredName(expressionNames, IDLE_EXPRESSION_PREFERENCE) ?? expressionNames[0] ?? 'idle'
  );
}

/** `idle` → `idle`, else `idle01` → `idle01`, else `null`. */
export function resolveIdleMotionName(motionNames: readonly string[]): string | null {
  return findPreferredName(motionNames, IDLE_MOTION_PREFERENCE);
}

/** `337_casual-2023` → `337_general`, `bili_036_collabo_ur` → `bili_036_general`, `036_general`. */
export function deriveGeneralBundleKeys(bundleKey: string): string[] {
  const safeKey = assertSafePathSegment(bundleKey, 'bundleKey');
  const match = /^(?:([A-Za-z]+)_)?(\d+)_/.exec(safeKey);
  if (!match) return [];
  const id = match[2];
  if (!id) return [];
  const keys: string[] = [];
  if (match[1]) keys.push(`${match[1]}_${id}_general`);
  keys.push(`${id}_general`);
  return keys.filter((key) => key !== safeKey);
}

/** `036_casual-2023` → `36`, `337_casual-2023` → `337`, `bili_036_collabo_ur` → `36`. */
export function characterIdFromBundleKey(bundleKey: string): number | null {
  const match = /^(?:[A-Za-z]+_)?(\d+)_/.exec(bundleKey);
  const digits = match?.[1];
  if (!digits) return null;
  const parsed = Number.parseInt(digits, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// ---------------------------------------------------------------------------
// Relative path helper for the synthesized model.json
// ---------------------------------------------------------------------------

/**
 * Relative POSIX path from `fromDir` to `toPath` (both cache-relative).
 * `live2d/chara/036_casual-2023` → `live2d/chara/036_general/texture_00.png`
 * yields `../036_general/texture_00.png`.
 */
export function relativePosixPath(fromDir: string, toPath: string): string {
  const fromParts = normalizePosixPath(fromDir, 'fromDir').split('/');
  const toParts = normalizePosixPath(toPath, 'toPath').split('/');
  const toDirParts = toParts.slice(0, -1);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toDirParts.length &&
    fromParts[common] === toDirParts[common]
  ) {
    common += 1;
  }
  const up = Array.from({ length: fromParts.length - common }, () => '..');
  const down = toParts.slice(common);
  const segments = [...up, ...down];
  return segments.length > 0 ? segments.join('/') : '.';
}

// ---------------------------------------------------------------------------
// Cubism 2 model.json synthesis
// ---------------------------------------------------------------------------

export interface Cubism2ModelMotionInput {
  readonly name: string;
  /** Cache-relative local path of the `.mtn` file. */
  readonly localPath: string;
}

export interface Cubism2ModelExpressionInput {
  readonly name: string;
  /** Cache-relative local path of the `.exp.json` file. */
  readonly localPath: string;
}

export interface Cubism2ModelJsonInput {
  readonly bundleKey: string;
  /** Cache-relative directory holding the synthesized model.json. */
  readonly modelDir: string;
  /** Cache-relative path of the `.moc` file. */
  readonly mocLocalPath: string;
  /** Cache-relative texture paths in draw order. */
  readonly textureLocalPaths: readonly string[];
  /** Cache-relative path of the physics JSON, when present. */
  readonly physicsLocalPath?: string;
  readonly motions: readonly Cubism2ModelMotionInput[];
  readonly expressions: readonly Cubism2ModelExpressionInput[];
  /** Defaults to `resolveIdleMotionName(motions)`. */
  readonly idleMotionName?: string | null;
  readonly layout?: Cubism2Layout;
  readonly hitAreas?: readonly Cubism2HitArea[];
  /** Model `name` field; defaults to `bundleKey`. */
  readonly name?: string;
}

/**
 * Build a `pixi-live2d-display-lipsyncpatch/cubism2`-ready `model.json`.
 *
 * All paths are relative to the model.json location (cross-bundle files become
 * `../{otherBundle}/{file}`). Each GBP motion name becomes its own motion
 * group; the idle motion is additionally aliased under the `idle` group that
 * pixi-live2d-display requests by default (even when the file is `idle01.mtn`).
 */
export function buildCubism2ModelJson(input: Cubism2ModelJsonInput): Cubism2ModelJson {
  const modelDir = normalizePosixPath(input.modelDir, 'modelDir');
  const rel = (localPath: string): string =>
    relativePosixPath(modelDir, normalizePosixPath(localPath, 'localPath'));

  const motions: Record<string, Cubism2MotionJson[]> = {};
  for (const motion of input.motions) {
    motions[motion.name] = [{ file: rel(motion.localPath) }];
  }
  const idleMotionName =
    input.idleMotionName === undefined
      ? resolveIdleMotionName(input.motions.map((motion) => motion.name))
      : input.idleMotionName;
  if (idleMotionName && !Object.prototype.hasOwnProperty.call(motions, 'idle')) {
    const idleMotion = input.motions.find((motion) => motion.name === idleMotionName);
    if (idleMotion) motions.idle = [{ file: rel(idleMotion.localPath) }];
  }

  const modelJson: Cubism2ModelJson = {
    name: input.name ?? input.bundleKey,
    model: rel(input.mocLocalPath),
    textures: input.textureLocalPaths.map(rel),
    layout: { ...DEFAULT_CUBISM2_LAYOUT, ...input.layout },
    motions,
    expressions: input.expressions.map((expression) => ({
      name: expression.name,
      file: rel(expression.localPath),
    })),
  };
  if (input.physicsLocalPath) modelJson.physics = rel(input.physicsLocalPath);
  if (input.hitAreas && input.hitAreas.length > 0) {
    modelJson.hit_areas = input.hitAreas.map((hitArea) => ({ ...hitArea }));
  }
  return modelJson;
}

// ---------------------------------------------------------------------------
// Bundle resolution
// ---------------------------------------------------------------------------

export interface Live2dBundleSource {
  /**
   * Fetch one file from a Bestdori bundle (`live2d/chara/036_general`).
   * Returns `null` when the file does not exist so the resolver can try the
   * fallback bundles.
   */
  fetchFile(bundleName: string, fileName: string): Promise<Uint8Array | null>;
  /**
   * Optional explorer listing of a bundle (exact file names). When provided,
   * costume-local `.mtn`/`.exp.json` overrides are detected without extra
   * probe requests.
   */
  listBundle?(bundleName: string): Promise<readonly string[] | null>;
}

export interface ResolvedLive2dFile {
  /** Bestdori bundle path (`live2d/chara/036_general`). */
  readonly bundleName: string;
  /** Exact Bestdori file name (`texture_00.png`). */
  readonly fileName: string;
  /** Cache-relative POSIX path under the assets cache root. */
  readonly localPath: string;
  readonly bytes: Uint8Array;
}

export interface ResolvedLive2dMotion extends ResolvedLive2dFile {
  readonly name: string;
  /** True when the winning file lives in the costume bundle (local override). */
  readonly isOverride: boolean;
}

export interface ResolvedLive2dExpression extends ResolvedLive2dFile {
  readonly name: string;
}

export interface ResolvedLive2dBundle {
  readonly manifest: ModelManifest;
  readonly modelJson: Cubism2ModelJson;
  /** Cache-relative path where `modelJson` must be written. */
  readonly modelJsonPath: string;
  /** Every file to persist (includes `buildData.asset`; excludes model.json). */
  readonly files: readonly ResolvedLive2dFile[];
}

export interface ResolveLive2dBundleInput {
  readonly bundleKey: string;
  readonly region: RegionTag;
  readonly source: Live2dBundleSource;
  /** Defaults to the numeric prefix of `bundleKey` (`036_casual-2023` → 36). */
  readonly characterId?: number;
  /** Pre-fetched `buildData.asset` bytes; skips the internal fetch. */
  readonly buildDataBytes?: Uint8Array;
}

interface BundleFileCandidate {
  readonly bundleName: string;
  readonly fileName: string;
}

class FileStore {
  private readonly cache = new Map<string, Uint8Array | null>();

  constructor(private readonly source: Live2dBundleSource) {}

  async get(bundleName: string, fileName: string): Promise<Uint8Array | null> {
    const key = `${bundleName}\u0000${fileName}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const bytes = await this.source.fetchFile(bundleName, fileName);
    this.cache.set(key, bytes);
    return bytes;
  }
}

interface RefGroup {
  readonly name: string;
  readonly refs: BuildDataAssetRef[];
}

function groupRefsByName(
  refs: readonly BuildDataAssetRef[],
  nameOf: (fileName: string) => string,
): RefGroup[] {
  const groups = new Map<string, RefGroup>();
  for (const ref of refs) {
    const name = nameOf(ref.fileName);
    const existing = groups.get(name);
    if (existing) existing.refs.push(ref);
    else groups.set(name, { name, refs: [ref] });
  }
  return [...groups.values()];
}

/** Primary bundle first, then the character's `{id}_general` bundles, then the costume. */
function candidateBundleNames(
  primary: string,
  costumeBundleName: string,
  generalBundles: readonly string[],
): string[] {
  const ordered: string[] = [];
  const push = (bundleName: string): void => {
    if (!ordered.includes(bundleName)) ordered.push(bundleName);
  };
  push(primary);
  for (const general of generalBundles) push(general);
  push(costumeBundleName);
  return ordered;
}

async function fetchResolvedFile(
  store: FileStore,
  candidates: readonly BundleFileCandidate[],
): Promise<ResolvedLive2dFile | null> {
  for (const candidate of candidates) {
    const bytes = await store.get(candidate.bundleName, candidate.fileName);
    if (bytes) {
      return {
        bundleName: candidate.bundleName,
        fileName: candidate.fileName,
        localPath: posixJoin(candidate.bundleName, candidate.fileName),
        bytes,
      };
    }
  }
  return null;
}

/**
 * Resolve one motion/expression group: costume-local files win (detected from
 * the explorer listing or from `buildData.asset` itself), then the original
 * reference order, then the `{id}_general` / costume fallbacks.
 */
async function resolveRefGroup(
  store: FileStore,
  group: RefGroup,
  costumeBundleName: string,
  costumeFileSet: ReadonlySet<string> | null,
  generalBundles: readonly string[],
): Promise<ResolvedLive2dFile | null> {
  const ordered: BundleFileCandidate[] = [];
  const seen = new Set<string>();
  const push = (bundleName: string, fileName: string): void => {
    const key = `${bundleName}\u0000${fileName}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push({ bundleName, fileName });
  };

  if (costumeFileSet) {
    for (const ref of group.refs) {
      if (costumeFileSet.has(ref.fileName)) push(costumeBundleName, ref.fileName);
    }
  }
  for (const ref of group.refs) {
    if (ref.bundleName === costumeBundleName) push(ref.bundleName, ref.fileName);
  }
  for (const ref of group.refs) {
    if (ref.bundleName !== costumeBundleName) push(ref.bundleName, ref.fileName);
  }

  for (const candidate of ordered) {
    const resolved = await fetchResolvedFile(
      store,
      candidateBundleNames(candidate.bundleName, costumeBundleName, generalBundles).map(
        (bundleName) => ({ bundleName, fileName: candidate.fileName }),
      ),
    );
    if (resolved) return resolved;
  }
  return null;
}

function dedupeFiles(files: readonly ResolvedLive2dFile[]): ResolvedLive2dFile[] {
  const seen = new Set<string>();
  const result: ResolvedLive2dFile[] = [];
  for (const file of files) {
    if (seen.has(file.localPath)) continue;
    seen.add(file.localPath);
    result.push(file);
  }
  return result;
}

/**
 * Resolve a complete Cubism 2.1 Live2D bundle from its `buildData.asset`.
 *
 * The returned `files` carry the fetched bytes; `modelJson` is validated
 * against `ModelManifestEntrySchema` via `manifest` and must be written to
 * `modelJsonPath`.
 */
export async function resolveLive2dBundle(
  input: ResolveLive2dBundleInput,
): Promise<ResolvedLive2dBundle> {
  const bundleKey = assertSafePathSegment(input.bundleKey, 'bundleKey');
  const costumeBundleName = posixJoin(LIVE2D_CHARA_ROOT, bundleKey);
  const generalBundles = deriveGeneralBundleKeys(bundleKey).map((key) =>
    posixJoin(LIVE2D_CHARA_ROOT, key),
  );
  const characterId = input.characterId ?? characterIdFromBundleKey(bundleKey);
  if (characterId === null) {
    throw new Live2dResolutionError(
      `Cannot derive a character id from bundleKey ${JSON.stringify(bundleKey)}`,
    );
  }

  const store = new FileStore(input.source);

  let costumeFileSet: ReadonlySet<string> | null = null;
  if (input.source.listBundle) {
    try {
      const listing = await input.source.listBundle(costumeBundleName);
      if (listing) costumeFileSet = new Set(listing);
    } catch {
      costumeFileSet = null;
    }
  }

  // --- buildData.asset -----------------------------------------------------
  const buildDataBytes =
    input.buildDataBytes ?? (await store.get(costumeBundleName, BUILD_DATA_ASSET_NAME));
  if (!buildDataBytes) {
    throw new Live2dResolutionError(
      `Missing ${BUILD_DATA_ASSET_NAME} in bundle ${costumeBundleName}`,
    );
  }
  const buildData = parseBuildDataAsset(
    parseJsonBytes<unknown>(buildDataBytes, `${costumeBundleName}/${BUILD_DATA_ASSET_NAME}`),
  );

  // --- .moc (required, magic-byte validated) -------------------------------
  const modelFile = await fetchResolvedFile(
    store,
    candidateBundleNames(buildData.model.bundleName, costumeBundleName, generalBundles).map(
      (bundleName) => ({ bundleName, fileName: buildData.model.fileName }),
    ),
  );
  if (!modelFile) {
    throw new Live2dResolutionError(
      `Live2D model ${buildData.model.fileName} not found (bundle ${buildData.model.bundleName})`,
    );
  }
  const runtime = assertValidMocBytes(modelFile.bytes, modelFile.fileName);
  if (runtime !== 'cubism2') {
    throw new Live2dResolutionError(
      `Live2D model ${modelFile.fileName} is ${runtime}; only Cubism 2.1 (.moc) bundles can be synthesized`,
    );
  }

  // --- textures (cross-bundle aware) ---------------------------------------
  const textures: ResolvedLive2dFile[] = [];
  for (const ref of buildData.textures) {
    const resolved = await fetchResolvedFile(
      store,
      candidateBundleNames(ref.bundleName, costumeBundleName, generalBundles).map((bundleName) => ({
        bundleName,
        fileName: ref.fileName,
      })),
    );
    if (!resolved) {
      throw new Live2dResolutionError(
        `Live2D texture ${ref.fileName} not found (bundle ${ref.bundleName})`,
      );
    }
    textures.push(resolved);
  }

  // --- motions (.mtn, costume-local overrides win) -------------------------
  const motions: ResolvedLive2dMotion[] = [];
  for (const group of groupRefsByName(buildData.motions, motionNameFromFile)) {
    const resolved = await resolveRefGroup(
      store,
      group,
      costumeBundleName,
      costumeFileSet,
      generalBundles,
    );
    if (!resolved) {
      throw new Live2dResolutionError(`Live2D motion ${group.name} not found in any bundle`);
    }
    motions.push({
      ...resolved,
      name: group.name,
      isOverride: resolved.bundleName === costumeBundleName,
    });
  }

  // --- expressions (.exp.json) ---------------------------------------------
  const expressions: ResolvedLive2dExpression[] = [];
  for (const group of groupRefsByName(buildData.expressions, expressionNameFromFile)) {
    const resolved = await resolveRefGroup(
      store,
      group,
      costumeBundleName,
      costumeFileSet,
      generalBundles,
    );
    if (!resolved) {
      throw new Live2dResolutionError(`Live2D expression ${group.name} not found in any bundle`);
    }
    expressions.push({ ...resolved, name: group.name });
  }

  // --- physics (optional; missing file is not fatal) -----------------------
  let physics: ResolvedLive2dFile | null = null;
  if (buildData.physics) {
    const ref = buildData.physics;
    physics = await fetchResolvedFile(
      store,
      candidateBundleNames(ref.bundleName, costumeBundleName, generalBundles).map((bundleName) => ({
        bundleName,
        fileName: ref.fileName,
      })),
    );
    if (physics) {
      try {
        parseJsonBytes<unknown>(physics.bytes, `${physics.bundleName}/${physics.fileName}`);
      } catch (error) {
        throw new Live2dResolutionError(
          `Live2D physics ${physics.fileName} is not valid JSON: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  // --- manifest + synthesized model.json -----------------------------------
  const motionNames = motions.map((motion) => motion.name);
  const motionOverrides = motions
    .filter((motion) => motion.isOverride)
    .map((motion) => motion.name);
  const expressionNames = expressions.map((expression) => expression.name);
  const idleExpressionName = resolveIdleExpressionName(expressionNames);
  const modelJsonPath = posixJoin(costumeBundleName, SYNTHESIZED_MODEL_JSON_NAME);

  const manifest = ModelManifestEntrySchema.parse({
    bundleKey,
    characterId,
    region: input.region,
    runtime: 'cubism2',
    mocFile: modelFile.fileName,
    physicsFile: physics?.fileName,
    textures: textures.map((texture) => ({
      bundleName: texture.bundleName,
      fileName: texture.fileName,
      localPath: texture.localPath,
    })),
    motions: motionNames,
    motionOverrides,
    expressions: expressionNames,
    idleExpressionName,
    synthesizedModelJsonPath: modelJsonPath,
  });

  const modelJson = buildCubism2ModelJson({
    bundleKey,
    modelDir: costumeBundleName,
    mocLocalPath: modelFile.localPath,
    textureLocalPaths: textures.map((texture) => texture.localPath),
    physicsLocalPath: physics?.localPath,
    motions: motions.map((motion) => ({ name: motion.name, localPath: motion.localPath })),
    expressions: expressions.map((expression) => ({
      name: expression.name,
      localPath: expression.localPath,
    })),
    idleMotionName: resolveIdleMotionName(motionNames),
  });

  const buildDataFile: ResolvedLive2dFile = {
    bundleName: costumeBundleName,
    fileName: BUILD_DATA_ASSET_NAME,
    localPath: posixJoin(costumeBundleName, BUILD_DATA_ASSET_NAME),
    bytes: buildDataBytes,
  };

  const files = dedupeFiles([
    buildDataFile,
    modelFile,
    ...(physics ? [physics] : []),
    ...textures,
    ...motions,
    ...expressions,
  ]);

  return { manifest, modelJson, modelJsonPath, files };
}
