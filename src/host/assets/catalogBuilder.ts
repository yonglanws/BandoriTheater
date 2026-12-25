/**
 * Asset catalog builder (`cache/catalog/*.json`).
 *
 * Generates the catalog JSON consumed by the host REST API and the AI asset
 * selector: bands, characters, outfits, backgrounds, bgm, se and summary.
 * Metadata comes from the Bestdori API (`bands`, `characters`) and the region
 * explorer (`bg/scenario*`, `sound/scenario/bgm`, `sound/se`); the verified
 * Ave Mujica overlay fills the gap Bestdori still leaves for band 46.
 *
 * Every slice is Zod-validated against `src/common/assetSchema.ts` and written
 * atomically, so a crash can never leave a partial catalog on disk. GBP full
 * backgrounds are 1024×1024 and anamorphically squeezed → `anamorphic: true`.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  BandCatalogEntrySchema,
  BackgroundCatalogEntrySchema,
  BgmCatalogEntrySchema,
  CATALOG_FILES,
  CatalogSummarySchema,
  CharacterCatalogEntrySchema,
  OutfitCatalogEntrySchema,
  REGION_FALLBACK_ORDER,
  SeCatalogEntrySchema,
  type BackgroundCatalogEntry,
  type BandCatalogEntry,
  type BgmCatalogEntry,
  type CatalogSummary,
  type CharacterCatalogEntry,
  type LocalizedText,
  type OutfitCatalogEntry,
  type RegionTag,
  type SeCatalogEntry,
  type SeCategory,
  type TimeOfDay,
} from '../../common/assetSchema.js';
import { posixJoin } from '../../common/pathUtils.js';
import { applyAveMujicaOverlay } from './aveMujicaOverlay.js';
import { atomicWriteJson, readJsonFile } from './atomicFs.js';
import { type BestdoriClient, isNotFoundLikeError } from './bestdoriClient.js';

// ---------------------------------------------------------------------------
// Options & catalog shape
// ---------------------------------------------------------------------------

/** Default catalog directory (`cache/catalog`). */
export const DEFAULT_CATALOG_DIR = 'cache/catalog';

/** Highest `bg/scenario{N}` bundle probed during background discovery. */
export const MAX_BACKGROUND_SCENARIOS = 20;

export interface CatalogBuilderOptions {
  /** Directory that receives `bands.json`, `characters.json`, … Defaults to `cache/catalog`. */
  catalogDir?: string;
  /** Regions recorded in `summary.json`; defaults to the full fallback order. */
  regions?: readonly RegionTag[];
  /** Abort signal forwarded to every Bestdori request. */
  signal?: AbortSignal;
  /** Optional `bgId → label` overrides used by the heuristic keyword tagger. */
  backgroundLabels?: Readonly<Record<string, string>>;
}

/** In-memory catalog matching the on-disk `cache/catalog/*.json` layout. */
export interface AssetCatalog {
  readonly bands: BandCatalogEntry[];
  readonly characters: CharacterCatalogEntry[];
  readonly outfits: OutfitCatalogEntry[];
  readonly backgrounds: BackgroundCatalogEntry[];
  readonly bgm: BgmCatalogEntry[];
  readonly se: SeCatalogEntry[];
  readonly summary: CatalogSummary;
}

/** The slice of `BestdoriClient` the builder needs (fakeable in tests). */
export type CatalogClient = Pick<
  BestdoriClient,
  'fetchJson' | 'fetchExplorerList' | 'resolveApiUrl'
>;

// ---------------------------------------------------------------------------
// Tolerant Bestdori payload helpers
// ---------------------------------------------------------------------------

interface RawBand {
  bandId?: number;
  bandName?: unknown;
  colorCode?: unknown;
  mainMusic?: boolean;
}

interface RawCharacter {
  characterId?: number;
  bandId?: number;
  bandName?: unknown;
  characterName?: unknown;
  colorCode?: unknown;
  school?: unknown;
  yearClass?: unknown;
  part?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Bestdori name arrays are `[jp, en, tw, cn, kr]`; objects use the same keys. */
function toLocalizedText(value: unknown, fallback = ''): LocalizedText {
  const field = (source: unknown): string | undefined =>
    typeof source === 'string' && source.trim() !== '' ? source.trim() : undefined;
  if (Array.isArray(value)) {
    const jp = field(value[0]) ?? fallback;
    return {
      jp,
      cn: field(value[3]) ?? field(value[2]) ?? jp,
      tw: field(value[2]),
      en: field(value[1]),
      kr: field(value[4]),
    };
  }
  if (isRecord(value)) {
    const jp = field(value.jp) ?? fallback;
    return {
      jp,
      cn: field(value.cn) ?? jp,
      tw: field(value.tw),
      en: field(value.en),
      kr: field(value.kr),
    };
  }
  return { jp: fallback, cn: fallback };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function hexColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

function rawEntries(raw: unknown): Array<[string, Record<string, unknown>]> {
  if (!isRecord(raw)) return [];
  return Object.entries(raw).filter((entry): entry is [string, Record<string, unknown>] =>
    isRecord(entry[1]),
  );
}

async function fetchApiMap(
  client: CatalogClient,
  primary: string,
  secondary: string,
  signal?: AbortSignal,
): Promise<Array<[string, Record<string, unknown>]>> {
  for (const apiPath of [primary, secondary]) {
    try {
      const raw = await client.fetchJson<unknown>(client.resolveApiUrl(apiPath), { signal });
      const entries = rawEntries(raw);
      if (entries.length > 0) return entries;
    } catch (error) {
      if (!isNotFoundLikeError(error)) throw error;
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Heuristic location / time-of-day / mood keyword tags
// ---------------------------------------------------------------------------

type TagRule<T> = readonly [RegExp, T];
type LocationRule = readonly [RegExp, string, boolean];

const LOCATION_RULES: ReadonlyArray<LocationRule> = [
  [/school|classroom|corridor|hallway|gym/, 'school', true],
  [/rooftop|park|street|city|station|plaza|garden/, 'outdoor', false],
  [/beach|sea|ocean|harbor|river|lake|bridge/, 'waterside', false],
  [/live|stage|concert|studio|rehearsal/, 'livehouse', true],
  [/room|home|house|apartment|kitchen/, 'home', true],
  [/cafe|shop|store|restaurant|mall/, 'commercial', true],
];

const TIME_RULES: ReadonlyArray<TagRule<TimeOfDay>> = [
  [/night|moon|midnight/, 'night'],
  [/evening|sunset|dusk|twilight/, 'evening'],
  [/abstract|gradient|effect|plain/, 'abstract'],
  [/room|classroom|corridor|studio|stage|indoor/, 'indoor'],
  [/day|morning|noon|afternoon|outdoor/, 'day'],
];

const MOOD_RULES: ReadonlyArray<TagRule<string>> = [
  [/sakura|flower|spring|smile|happy/, 'bright'],
  [/sunset|evening|golden/, 'warm'],
  [/night|moon|rain|sad/, 'calm'],
  [/stage|live|concert/, 'energetic'],
  [/school|classroom/, 'nostalgic'],
];

const BGM_MOOD_RULES: ReadonlyArray<readonly [RegExp, string, 1 | 2 | 3 | 4 | 5]> = [
  [/battle|fight|climax|intense/, 'intense', 5],
  [/live|stage|concert/, 'energetic', 4],
  [/tense|mystery|suspense/, 'tense', 4],
  [/happy|comedy|bright|cheer/, 'cheerful', 3],
  [/sad|sorrow|lonely|tear/, 'melancholy', 2],
  [/calm|quiet|peace|daily/, 'calm', 1],
];

const SE_CATEGORY_RULES: ReadonlyArray<TagRule<SeCategory>> = [
  [/door|gate/, 'door'],
  [/foot|step|walk/, 'footsteps'],
  [/school|bell|chime/, 'school'],
  [/guitar|drum|bass|piano|keyboard|instrument/, 'instrument'],
  [/phone|call|message|mail/, 'phone'],
  [/crowd|cheer|audience/, 'crowd'],
  [/ambient|wind|rain|nature/, 'ambient'],
];

/** Infer `{ locationGroup, indoor, timeOfDay, moodTags }` from a background label / file stem. */
export function inferBackgroundTags(seed: string): {
  locationGroup: string;
  indoor: boolean;
  timeOfDay: TimeOfDay;
  moodTags: string[];
} {
  const lower = seed.toLowerCase();
  const location = LOCATION_RULES.find(([pattern]) => pattern.test(lower));
  const time = TIME_RULES.find(([pattern]) => pattern.test(lower))?.[1];
  const moodTags = MOOD_RULES.filter(([pattern]) => pattern.test(lower)).map(([, tag]) => tag);
  return {
    locationGroup: location?.[1] ?? 'other',
    indoor: location ? location[2] : time === 'indoor',
    timeOfDay: time ?? (location?.[2] ? 'indoor' : 'day'),
    moodTags: [...new Set(moodTags)].slice(0, 4),
  };
}

function inferBgmMood(seed: string): { moodTags: string[]; intensity: 1 | 2 | 3 | 4 | 5 } {
  const lower = seed.toLowerCase();
  const matches = BGM_MOOD_RULES.filter(([pattern]) => pattern.test(lower));
  return {
    moodTags: [...new Set(matches.map(([, tag]) => tag))].slice(0, 4),
    intensity: matches[0]?.[2] ?? 2,
  };
}

// ---------------------------------------------------------------------------
// Bands, characters, outfits
// ---------------------------------------------------------------------------

function mapBand(key: string, raw: Record<string, unknown>): BandCatalogEntry | null {
  const source = raw as RawBand;
  const id = Number.parseInt(key, 10) || num(source.bandId, 0);
  if (!Number.isInteger(id) || id < 1) return null;
  return BandCatalogEntrySchema.parse({
    id,
    name: toLocalizedText(source.bandName, `Band ${id}`),
    isMainPlayable: source.mainMusic !== false,
    colorCode:
      typeof source.colorCode === 'string' ? hexColor(source.colorCode, '#888888') : undefined,
    memberIds: [],
  });
}

function mapCharacter(key: string, raw: Record<string, unknown>): CharacterCatalogEntry | null {
  const source = raw as RawCharacter;
  const id = Number.parseInt(key, 10) || num(source.characterId, 0);
  const bandId = num(source.bandId, 0);
  if (!Number.isInteger(id) || id < 1 || bandId < 1) return null;
  const name = toLocalizedText(source.characterName, `Character ${id}`);
  const padded = String(id).padStart(3, '0');
  return CharacterCatalogEntrySchema.parse({
    id,
    bandId,
    bandName: toLocalizedText(source.bandName, `Band ${bandId}`),
    name: { ...name, displayCn: name.cn || name.jp || `Character ${id}` },
    colorCode: hexColor(source.colorCode, '#888888'),
    school: text(source.school),
    yearClass: text(source.yearClass),
    part: text(source.part),
    defaultOutfitKey: `${padded}_casual-2023`,
    generalBundleKey: `${padded}_general`,
    source: 'bestdori_api',
  });
}

/** Seed one default-outfit row per character; the Ave Mujica overlay adds the rest. */
function seedOutfits(
  characters: readonly CharacterCatalogEntry[],
  region: RegionTag,
): OutfitCatalogEntry[] {
  return characters.map((character) =>
    OutfitCatalogEntrySchema.parse({
      bundleKey: character.defaultOutfitKey,
      characterId: character.id,
      region,
      runtime: 'cubism2',
      names: { ...character.name },
      category: 'casual',
      occasionTags: [],
      visualSummary: '',
      hasPhysics: false,
      mocFile: `${character.defaultOutfitKey}.moc`,
      modelManifestPath: posixJoin(
        DEFAULT_CATALOG_DIR,
        CATALOG_FILES.modelsDir,
        `${character.defaultOutfitKey}.json`,
      ),
    }),
  );
}

function linkBandMembers(
  bands: BandCatalogEntry[],
  characters: readonly CharacterCatalogEntry[],
): void {
  const byBand = new Map<number, number[]>();
  for (const character of characters) {
    byBand.set(character.bandId, [...(byBand.get(character.bandId) ?? []), character.id]);
  }
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index];
    const members = band ? byBand.get(band.id) : undefined;
    if (band && members && band.memberIds.length === 0) {
      bands[index] = { ...band, memberIds: [...members].sort((a, b) => a - b) };
    }
  }
}

// ---------------------------------------------------------------------------
// Backgrounds, BGM, SE (explorer discovery + keyword heuristics)
// ---------------------------------------------------------------------------

function backgroundEntry(bgId: string, region: RegionTag, label: string): BackgroundCatalogEntry {
  const digits = /^bg(\d+)$/i.exec(bgId)?.[1] ?? '0';
  const tags = inferBackgroundTags(`${bgId} ${label}`);
  return BackgroundCatalogEntrySchema.parse({
    bgId,
    bundleKey: `bg/scenario${Math.floor(Number.parseInt(digits, 10) / 10)}`,
    region,
    locationGroup: tags.locationGroup,
    labelCn: label || `背景 ${bgId}`,
    timeOfDay: tags.timeOfDay,
    indoor: tags.indoor,
    moodTags: tags.moodTags,
    width: 1024,
    height: 1024,
    // GBP full backgrounds are 1024×1024 and anamorphically squeezed.
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  });
}

async function listExplorer(
  client: CatalogClient,
  region: RegionTag,
  bundlePath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    return await client.fetchExplorerList(region, bundlePath, { signal });
  } catch (error) {
    if (isNotFoundLikeError(error)) return [];
    throw error;
  }
}

async function discoverBackgrounds(
  client: CatalogClient,
  region: RegionTag,
  labels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<BackgroundCatalogEntry[]> {
  const ids = new Set<string>();
  for (let scenario = 0; scenario <= MAX_BACKGROUND_SCENARIOS; scenario += 1) {
    const listing = await listExplorer(client, region, `bg/scenario${scenario}`, signal);
    for (const fileName of listing) {
      const match = /^(bg\d+)\.png$/i.exec(fileName);
      if (match?.[1]) ids.add(match[1]);
    }
  }
  if (ids.size === 0) ids.add('bg01000'); // canonical default when discovery finds nothing
  return [...ids].sort().map((bgId) => backgroundEntry(bgId, region, labels[bgId] ?? ''));
}

async function discoverBgmEntries(
  client: CatalogClient,
  region: RegionTag,
  signal?: AbortSignal,
): Promise<BgmCatalogEntry[]> {
  const keys = new Set<string>(['00_Muon']);
  const listing = await listExplorer(client, region, 'sound/scenario/bgm', signal);
  for (const key of listing) {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) keys.add(key);
  }
  return [...keys].map((key) => {
    const isSilence = key.toLowerCase() === '00_muon';
    const mood = inferBgmMood(key);
    return BgmCatalogEntrySchema.parse({
      id: key,
      kind: 'scenario',
      bundlePath: posixJoin('sound', 'scenario', 'bgm', key),
      fileName: `${key}.mp3`,
      region,
      title: { jp: key },
      durationSec: 0,
      sampleRateHz: 32000,
      moodTags: mood.moodTags,
      intensity: mood.intensity,
      loopPolicy: isSilence ? 'play_once' : 'crossfade_loop',
      isSilenceSentinel: isSilence,
    });
  });
}

function seCategoryFor(bundle: string): SeCategory {
  const lower = bundle.toLowerCase();
  return SE_CATEGORY_RULES.find(([pattern]) => pattern.test(lower))?.[1] ?? 'ui';
}

async function discoverSeEntries(
  client: CatalogClient,
  region: RegionTag,
  signal?: AbortSignal,
): Promise<SeCatalogEntry[]> {
  const entries: SeCatalogEntry[] = [];
  for (const bundle of (await listExplorer(client, region, 'sound/se', signal)).slice(0, 16)) {
    const files = await listExplorer(client, region, `sound/se/${bundle}`, signal);
    for (const file of files) {
      const seName = /^(.+)\.mp3$/i.exec(file)?.[1];
      if (!seName) continue;
      entries.push(
        SeCatalogEntrySchema.parse({
          id: `${bundle}:${seName}`,
          seBundleName: bundle,
          seName,
          fileName: file,
          region,
          category: seCategoryFor(bundle),
          descriptionCn: '',
          durationSec: 0,
          ambientLoopable: seCategoryFor(bundle) === 'ambient',
        }),
      );
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// buildCatalog / loadCatalog
// ---------------------------------------------------------------------------

async function countModelManifests(catalogDir: string): Promise<number> {
  try {
    const names = await fs.readdir(path.join(catalogDir, CATALOG_FILES.modelsDir));
    return names.filter((name) => name.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function summarize(
  catalog: Omit<AssetCatalog, 'summary'>,
  regions: readonly RegionTag[],
  models: number,
  lastSyncedAt: string | null,
): CatalogSummary {
  return CatalogSummarySchema.parse({
    counts: {
      bands: catalog.bands.length,
      characters: catalog.characters.length,
      outfits: catalog.outfits.length,
      backgrounds: catalog.backgrounds.length,
      bgm: catalog.bgm.length,
      se: catalog.se.length,
      models,
    },
    regions: [...regions],
    lastSyncedAt,
  });
}

/**
 * Build the full catalog and atomically write `bands.json`, `characters.json`,
 * `outfits.json`, `backgrounds.json`, `bgm.json`, `se.json` + `summary.json`
 * into `options.catalogDir` (default `cache/catalog`).
 */
export async function buildCatalog(
  client: CatalogClient,
  options: CatalogBuilderOptions = {},
): Promise<AssetCatalog> {
  const catalogDir = options.catalogDir ?? DEFAULT_CATALOG_DIR;
  const regions = options.regions ?? REGION_FALLBACK_ORDER;
  const region = regions[0] ?? 'cn';

  const [rawBands, rawCharacters] = await Promise.all([
    fetchApiMap(client, 'bands/all.1.json', 'bands/all.5.json', options.signal),
    fetchApiMap(client, 'characters/all.5.json', 'characters/all.1.json', options.signal),
  ]);

  const bands = rawBands
    .map(([key, raw]) => mapBand(key, raw))
    .filter((band): band is BandCatalogEntry => band !== null);
  const characters = rawCharacters
    .map(([key, raw]) => mapCharacter(key, raw))
    .filter((character): character is CharacterCatalogEntry => character !== null);

  const outfits = seedOutfits(characters, region);
  const live2dBundleKeys = outfits.map((outfit) => outfit.bundleKey);
  applyAveMujicaOverlay(bands, characters, outfits, live2dBundleKeys, region);
  linkBandMembers(bands, characters);

  const [backgrounds, bgm, se] = await Promise.all([
    discoverBackgrounds(client, region, options.backgroundLabels ?? {}, options.signal),
    discoverBgmEntries(client, region, options.signal),
    discoverSeEntries(client, region, options.signal),
  ]);

  const partial = { bands, characters, outfits, backgrounds, bgm, se };
  const summary = summarize(
    partial,
    regions,
    await countModelManifests(catalogDir),
    new Date().toISOString(),
  );
  const catalog: AssetCatalog = { ...partial, summary };

  const write = (fileName: string, value: unknown): Promise<void> =>
    atomicWriteJson(path.join(catalogDir, fileName), value);
  await Promise.all([
    write(CATALOG_FILES.bands, catalog.bands),
    write(CATALOG_FILES.characters, catalog.characters),
    write(CATALOG_FILES.outfits, catalog.outfits),
    write(CATALOG_FILES.backgrounds, catalog.backgrounds),
    write(CATALOG_FILES.bgm, catalog.bgm),
    write(CATALOG_FILES.se, catalog.se),
    write(CATALOG_FILES.summary, catalog.summary),
  ]);
  return catalog;
}

async function readCatalogFile<T>(
  catalogDir: string,
  fileName: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const raw = await readJsonFile<unknown>(path.join(catalogDir, fileName));
  return raw === null ? null : schema.parse(raw);
}

/**
 * Load and Zod-validate a catalog directory (`cache/catalog` by default).
 *
 * Missing files become empty arrays and a recomputed summary so the host can
 * boot before the first catalog build; a file that exists but fails schema
 * validation throws.
 */
export async function loadCatalog(catalogDir = DEFAULT_CATALOG_DIR): Promise<AssetCatalog> {
  const [bands, characters, outfits, backgrounds, bgm, se, summary] = await Promise.all([
    readCatalogFile(catalogDir, CATALOG_FILES.bands, z.array(BandCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.characters, z.array(CharacterCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.outfits, z.array(OutfitCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.backgrounds, z.array(BackgroundCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.bgm, z.array(BgmCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.se, z.array(SeCatalogEntrySchema)),
    readCatalogFile(catalogDir, CATALOG_FILES.summary, CatalogSummarySchema),
  ]);

  const partial = {
    bands: bands ?? [],
    characters: characters ?? [],
    outfits: outfits ?? [],
    backgrounds: backgrounds ?? [],
    bgm: bgm ?? [],
    se: se ?? [],
  };
  return {
    ...partial,
    summary:
      summary ??
      summarize(partial, [...REGION_FALLBACK_ORDER], await countModelManifests(catalogDir), null),
  };
}
