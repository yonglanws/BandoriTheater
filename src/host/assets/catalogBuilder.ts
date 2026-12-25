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

/** Highest `bg/scenario{N}` bundle probed during legacy fallback discovery (when `_info.json` is unavailable). */
export const MAX_BACKGROUND_SCENARIOS = 20;

/** Default cap on SE bundles expanded during catalog build (Bestdori has ~208). */
export const DEFAULT_MAX_SE_BUNDLES = 250;

/** Semantic enrichment maps derived from official GBP stories / curated dictionaries. */
export interface BackgroundSemanticMeta {
  readonly labelCn?: string;
  readonly locationGroup?: string;
  readonly indoor?: boolean;
  readonly timeOfDay?: TimeOfDay;
  readonly moodTags?: readonly string[];
  readonly variantIds?: {
    readonly day?: string;
    readonly evening?: string;
    readonly night?: string;
  };
}

export interface BgmSemanticMeta {
  readonly labelCn?: string;
  readonly moodTags?: readonly string[];
  readonly intensity?: 1 | 2 | 3 | 4 | 5;
  readonly bandId?: number;
  readonly exactFileName?: string;
  readonly usageCount?: number;
}

export interface SeSemanticMeta {
  readonly descriptionCn?: string;
  readonly category?: SeCategory;
  readonly usageCount?: number;
}

export interface CatalogSemantics {
  readonly backgrounds?: Readonly<Record<string, BackgroundSemanticMeta>>;
  readonly bgm?: Readonly<Record<string, BgmSemanticMeta>>;
  readonly se?: Readonly<Record<string, SeSemanticMeta>>;
}

export interface CatalogBuilderOptions {
  /** Directory that receives `bands.json`, `characters.json`, … Defaults to `cache/catalog`. */
  catalogDir?: string;
  /** Regions recorded in `summary.json`; defaults to the full fallback order. */
  regions?: readonly RegionTag[];
  /** Abort signal forwarded to every Bestdori request. */
  signal?: AbortSignal;
  /** Optional `bgId → label` overrides used by the heuristic keyword tagger. */
  backgroundLabels?: Readonly<Record<string, string>>;
  /** Optional semantic dictionaries overriding generic labels/tags. */
  semantics?: CatalogSemantics;
  /** Optional map of lowercase scenario BGM key → exact explorer `.mp3` filename. */
  bgmFileMap?: Readonly<Record<string, string>>;
  /** Max SE bundles to expand via explorer listing (default 250). */
  maxSeBundles?: number;
  /** When true and `_info.json` is used, list every scenario BGM bundle for exact `.mp3` casing. */
  resolveBgmFileNames?: boolean;
  /** Include playable song BGMs from `songs/all.5.json` (`sound/bgmNNN`). Default true when `_info.json` exists. */
  includeSongs?: boolean;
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
> & {
  fetchAssetInfo?: (
    region: RegionTag,
    options?: { signal?: AbortSignal },
  ) => Promise<Record<string, unknown>>;
};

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
  seasonCostumeListMap?: unknown;
}

interface RawCostume {
  characterId?: number;
  assetBundleName?: unknown;
  description?: unknown;
}

interface RawSong {
  bandId?: number;
  musicTitle?: unknown;
}

interface AssetInfoIndex {
  readonly bgBundles: Map<string, RegionTag>;
  readonly bgmKeys: Map<string, { key: string; region: RegionTag }>;
  readonly seBundles: Map<string, RegionTag>;
  readonly songBundles: Map<string, { bundleKey: string; region: RegionTag }>;
  readonly live2dBundles: Map<string, RegionTag>;
  readonly regionsUsed: RegionTag[];
}

const EXCLUDED_NPC_CHARACTER_IDS = new Set([335, 336]);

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
  [
    /school|classroom|corridor|hallway|gym|学校|教室|走廊|廊下|体育馆|部室|校舍|保健室|图书馆|屋顶|天台/,
    'school',
    true,
  ],
  [
    /rooftop|park|street|city|station|plaza|garden|公园|街道|商店街|车站|广场|庭院|神社|夜市|海边|道/,
    'outdoor',
    false,
  ],
  [/beach|sea|ocean|harbor|river|lake|bridge|海|沙滩|河|桥|湖|港|水族馆/, 'waterside', false],
  [
    /live|stage|concert|studio|rehearsal|circle|ring|练习室|录音室|舞台|现场|演展|空间|后台|楽屋|乐屋/,
    'livehouse',
    true,
  ],
  [/room|home|house|apartment|kitchen|房间|家|卧室|客厅|厨房|宅|邸|公寓/, 'home', true],
  [
    /cafe|shop|store|restaurant|mall|bakery|咖啡|店|餐厅|甜品|便利店|购物|商场|面屋|拉面|羽泽|羽沢/,
    'commercial',
    true,
  ],
];

const TIME_RULES: ReadonlyArray<TagRule<TimeOfDay>> = [
  [/night|moon|midnight|夜|晚|深夜|星空|月/, 'night'],
  [/evening|sunset|dusk|twilight|黄昏|傍晚|夕阳|夕暮|日落/, 'evening'],
  [/abstract|gradient|effect|plain|纯色|黑屏|白屏|抽象|回忆|闪回/, 'abstract'],
  [
    /room|classroom|corridor|studio|stage|indoor|室内|教室|房间|走廊|咖啡|录音室|练习室|后台|大厅/,
    'indoor',
  ],
  [/day|morning|noon|afternoon|outdoor|昼|白天|早晨|午后|晴|上午/, 'day'],
];

const MOOD_RULES: ReadonlyArray<TagRule<string>> = [
  [/sakura|flower|spring|smile|happy|樱|花|春|明亮|开心|阳光/, 'bright'],
  [/sunset|evening|golden|黄昏|夕|暖|温暖/, 'warm'],
  [/night|moon|rain|sad|夜|雨|安静|宁静|忧伤|星空/, 'calm'],
  [/stage|live|concert|舞台|演出|live|热血|兴奋|热闹/i, 'energetic'],
  [/school|classroom|教室|校园|学校|走廊|怀旧/, 'nostalgic'],
];

const BGM_MOOD_RULES: ReadonlyArray<readonly [RegExp, string, 1 | 2 | 3 | 4 | 5]> = [
  [/battle|fight|climax|intense|rock|metal|激|战斗|高潮|紧张/, 'intense', 5],
  [/live|stage|concert|encore|upbeat|excited|热闹|演出|欢腾/, 'energetic', 4],
  [
    /tense|mystery|suspense|sirious|serious|anxious|uneasy|crisis|dark|严肃|不安|悬疑|压抑/,
    'tense',
    4,
  ],
  [/happy|comedy|bright|cheer|pop|fun|dotabata|tanoshii|waku|搞笑|明快|愉快|欢乐/, 'cheerful', 3],
  [
    /sad|sorrow|lonely|tear|cry|melancholy|setsu|kuyashii|悲伤|忧郁|孤独|落泪|伤感/,
    'melancholy',
    2,
  ],
  [
    /calm|quiet|peace|daily|normal|nobiri|nonbiri|warm|gentle|yasashii|日常|平静|悠闲|温柔|宁静/,
    'calm',
    1,
  ],
];

const SE_CATEGORY_RULES: ReadonlyArray<TagRule<SeCategory>> = [
  [/door|gate|knock|open|close|shut|slide|curtain|门|窗|敲/, 'door'],
  [/foot|step|walk|run|dash|jump|stomp|鞋|走|跑|脚步/, 'footsteps'],
  [/school|bell|chime|chalk|desk|chair|book|page|pen|zipper|bag|铃|钟|翻书|课/, 'school'],
  [
    /guitar|drum|bass|piano|keyboard|violin|instrument|amp|pick|chord|tun|string|mic|吉他|鼓|贝斯|钢琴|乐器/,
    'instrument',
  ],
  [
    /phone|call|message|mail|ringtone|vibrate|notify|camera|shutter|sns|手机|电话|短信|铃声|快门/,
    'phone',
  ],
  [/crowd|cheer|audience|applause|clap|chatter|gasp|laugh|murmur|欢呼|掌声|人群/, 'crowd'],
  [
    /ambient|wind|rain|thunder|water|wave|bird|cicada|insect|fire|clock|train|car|traffic|风|雨|雷|鸟|蝉|电车|车/,
    'ambient',
  ],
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

function inferOutfitCategory(bundleKey: string, labelSeed = ''): OutfitCatalogEntry['category'] {
  const lower = `${bundleKey} ${labelSeed}`.toLowerCase();
  if (/school_winter|jh_school_winter|uniform_winter|冬.*校服|冬季制服/.test(lower)) {
    return 'school_winter';
  }
  if (/school_summer|uniform_summer|夏.*校服|夏季制服/.test(lower)) {
    return 'school_summer';
  }
  if (/school|uniform|校服|制服/.test(lower)) return 'school_winter';
  if (/collabo|collab|bili_|联动/.test(lower)) return 'collab';
  if (/casual|私服|常服|room|pajama|arbeit|cafe/.test(lower)) return 'casual';
  if (/live_|stage|舞台|演出/.test(lower)) return 'live';
  if (/event_|story_|活动/.test(lower)) return 'event';
  return 'special';
}

function outfitOccasionTags(category: OutfitCatalogEntry['category'], bundleKey: string): string[] {
  const tags = new Set<string>([category]);
  const lower = bundleKey.toLowerCase();
  if (lower.includes('school')) tags.add('school');
  if (lower.includes('summer')) tags.add('summer');
  if (lower.includes('winter')) tags.add('winter');
  if (lower.includes('live')) tags.add('stage');
  if (lower.includes('arbeit') || lower.includes('cafe')) tags.add('work');
  if (lower.includes('2023')) tags.add('season3');
  if (lower.includes('nocap')) tags.add('no_cap');
  return [...tags];
}

function extractSeasonalBundles(raw: Record<string, unknown>): Array<{
  bundleKey: string;
  seasonType: string;
  costumeType: string;
  seasonCostumeType: string;
}> {
  const map = raw.seasonCostumeListMap;
  if (!isRecord(map)) return [];
  const entriesObj = isRecord(map.entries) ? map.entries : map;
  const results: Array<{
    bundleKey: string;
    seasonType: string;
    costumeType: string;
    seasonCostumeType: string;
  }> = [];
  const seen = new Set<string>();
  const seasonOrder = ['season_3', 'season_2', 'season_1'];
  const keys = [
    ...seasonOrder.filter((k) => k in entriesObj),
    ...Object.keys(entriesObj).filter((k) => !seasonOrder.includes(k)),
  ];
  for (const seasonKey of keys) {
    const bucket = entriesObj[seasonKey];
    const list =
      isRecord(bucket) && Array.isArray(bucket.entries)
        ? bucket.entries
        : Array.isArray(bucket)
          ? bucket
          : [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const bundleKey = text(item.live2dAssetBundleName);
      if (!bundleKey || seen.has(bundleKey)) continue;
      seen.add(bundleKey);
      results.push({
        bundleKey,
        seasonType: text(item.seasonType) ?? seasonKey,
        costumeType: text(item.costumeType) ?? '',
        seasonCostumeType: text(item.seasonCostumeType) ?? '',
      });
    }
  }
  return results;
}

const SEASONAL_LABELS: Readonly<Record<string, LocalizedText>> = {
  CASUAL_SPRING: { jp: '私服（春）', cn: '春日常服', en: 'Casual (Spring)' },
  CASUAL_SUMMER: { jp: '私服（夏）', cn: '夏日常服', en: 'Casual (Summer)' },
  CASUAL_WINTER: { jp: '私服（冬）', cn: '冬日常服', en: 'Casual (Winter)' },
  UNIFORM_WINTER: { jp: '冬制服', cn: '冬季校服', en: 'Winter uniform' },
  UNIFORM_SUMMER: { jp: '夏制服', cn: '夏季校服', en: 'Summer uniform' },
};

function mapCharacter(
  key: string,
  raw: Record<string, unknown>,
  bandById: ReadonlyMap<number, BandCatalogEntry>,
  live2dBundles: ReadonlyMap<string, RegionTag> | null,
): CharacterCatalogEntry | null {
  const source = raw as RawCharacter;
  const id = Number.parseInt(key, 10) || num(source.characterId, 0);
  const bandId = num(source.bandId, 0);
  if (!Number.isInteger(id) || id < 1 || bandId < 1) return null;
  if (EXCLUDED_NPC_CHARACTER_IDS.has(id) || (id >= 1000 && id !== 601)) return null;
  const name = toLocalizedText(source.characterName, `Character ${id}`);
  const padded = id === 601 ? '015' : String(id).padStart(3, '0');
  const seasonal = extractSeasonalBundles(raw);
  const validSeasonal = live2dBundles
    ? seasonal.filter((entry) => live2dBundles.has(entry.bundleKey))
    : seasonal;
  const preferredDefault =
    validSeasonal.find((entry) => entry.seasonCostumeType === 'CASUAL_SPRING')?.bundleKey ??
    validSeasonal.find((entry) => entry.costumeType === 'CASUAL')?.bundleKey ??
    validSeasonal[0]?.bundleKey ??
    `${padded}_casual-2023`;
  const bandEntry = bandById.get(bandId);
  const bandName = bandEntry
    ? { ...bandEntry.name }
    : toLocalizedText(source.bandName, `Band ${bandId}`);
  return CharacterCatalogEntrySchema.parse({
    id,
    bandId,
    bandName,
    name: { ...name, displayCn: name.cn || name.jp || `Character ${id}` },
    colorCode: hexColor(source.colorCode, '#888888'),
    school: text(source.school),
    yearClass: text(source.yearClass),
    part: text(source.part),
    defaultOutfitKey: preferredDefault,
    generalBundleKey: `${padded}_general`,
    source: 'bestdori_api',
  });
}

/**
 * Seed real outfits from `seasonCostumeListMap` + `costumes/all.5.json` when
 * available, filtering against `_info.json` `live2d.chara` so every outfit
 * exists on Bestdori. Falls back to one default outfit per character on stubs.
 */
function seedOutfits(
  characters: readonly CharacterCatalogEntry[],
  rawCharactersById: ReadonlyMap<number, Record<string, unknown>>,
  rawCostumes: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  live2dBundles: ReadonlyMap<string, RegionTag> | null,
  defaultRegion: RegionTag,
  catalogDir: string,
): OutfitCatalogEntry[] {
  const outfits: OutfitCatalogEntry[] = [];
  const seen = new Set<string>();
  const characterIds = new Set(characters.map((c) => c.id));

  const pushOutfit = (entry: {
    bundleKey: string;
    characterId: number;
    names: LocalizedText;
    category: OutfitCatalogEntry['category'];
    region: RegionTag;
  }): void => {
    if (seen.has(entry.bundleKey)) return;
    seen.add(entry.bundleKey);
    outfits.push(
      OutfitCatalogEntrySchema.parse({
        bundleKey: entry.bundleKey,
        characterId: entry.characterId,
        region: entry.region,
        runtime: 'cubism2',
        names: entry.names,
        category: entry.category,
        occasionTags: outfitOccasionTags(entry.category, entry.bundleKey),
        visualSummary: '',
        hasPhysics: false,
        mocFile: `${entry.bundleKey}.moc`,
        modelManifestPath: posixJoin(
          catalogDir.replace(/\\/g, '/'),
          CATALOG_FILES.modelsDir,
          `${entry.bundleKey}.json`,
        ),
      }),
    );
  };

  for (const character of characters) {
    const raw = rawCharactersById.get(character.id);
    const seasonal = raw ? extractSeasonalBundles(raw) : [];
    let addedForChar = 0;
    for (const s of seasonal) {
      const region = live2dBundles?.get(s.bundleKey) ?? (live2dBundles ? null : defaultRegion);
      if (!region) continue;
      const label = SEASONAL_LABELS[s.seasonCostumeType] ?? {
        jp: s.bundleKey,
        cn: s.bundleKey,
      };
      const cat = inferOutfitCategory(s.bundleKey, label.cn ?? '');
      pushOutfit({
        bundleKey: s.bundleKey,
        characterId: character.id,
        names: label,
        category: cat,
        region,
      });
      addedForChar += 1;
    }
    if (addedForChar === 0) {
      const region =
        live2dBundles?.get(character.defaultOutfitKey) ?? (live2dBundles ? null : defaultRegion);
      if (region) {
        pushOutfit({
          bundleKey: character.defaultOutfitKey,
          characterId: character.id,
          names: { ...character.name },
          category: inferOutfitCategory(character.defaultOutfitKey),
          region,
        });
      }
    }
  }

  for (const [, raw] of rawCostumes) {
    const source = raw as RawCostume;
    const cid = num(source.characterId, 0);
    const bundleKey = text(source.assetBundleName);
    if (!characterIds.has(cid) || !bundleKey || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bundleKey)) {
      continue;
    }
    const region = live2dBundles?.get(bundleKey) ?? (live2dBundles ? null : defaultRegion);
    if (!region) continue;
    const names = toLocalizedText(source.description, bundleKey);
    const category = inferOutfitCategory(bundleKey, names.cn ?? names.jp ?? '');
    pushOutfit({
      bundleKey,
      characterId: cid,
      names,
      category,
      region,
    });
  }

  return outfits;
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

function recordKeys(node: unknown): string[] {
  return isRecord(node) ? Object.keys(node) : [];
}

function getNested(node: unknown, pathKeys: readonly string[]): unknown {
  let cur: unknown = node;
  for (const key of pathKeys) {
    if (!isRecord(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Build a union bundle index from `_info.json` across `regions` (first region wins). */
async function loadAssetInfoIndex(
  client: CatalogClient,
  regions: readonly RegionTag[],
  signal?: AbortSignal,
): Promise<AssetInfoIndex | null> {
  if (typeof client.fetchAssetInfo !== 'function') return null;
  const bgBundles = new Map<string, RegionTag>();
  const bgmKeys = new Map<string, { key: string; region: RegionTag }>();
  const seBundles = new Map<string, RegionTag>();
  const songBundles = new Map<string, { bundleKey: string; region: RegionTag }>();
  const live2dBundles = new Map<string, RegionTag>();
  const regionsUsed: RegionTag[] = [];

  for (const region of regions.slice(0, 2)) {
    let info: Record<string, unknown>;
    try {
      info = await client.fetchAssetInfo(region, { signal });
    } catch (error) {
      if (isNotFoundLikeError(error)) continue;
      if (regionsUsed.length > 0) continue;
      throw error;
    }
    regionsUsed.push(region);

    for (const key of recordKeys(getNested(info, ['bg']))) {
      if (/^scenario(?:\d+|_[A-Za-z0-9_-]+)$/.test(key) && !bgBundles.has(key)) {
        bgBundles.set(key, region);
      }
    }
    for (const key of recordKeys(getNested(info, ['sound', 'scenario', 'bgm']))) {
      const lower = key.toLowerCase();
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key) && !bgmKeys.has(lower)) {
        bgmKeys.set(lower, { key, region });
      }
    }
    for (const key of recordKeys(getNested(info, ['sound', 'se']))) {
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key) && !seBundles.has(key)) {
        seBundles.set(key, region);
      }
    }
    for (const key of recordKeys(getNested(info, ['sound']))) {
      const match = /^bgm(\d+)$/i.exec(key);
      if (match?.[1] && !songBundles.has(match[1])) {
        songBundles.set(match[1], { bundleKey: key, region });
      }
    }
    for (const key of recordKeys(getNested(info, ['live2d', 'chara']))) {
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key) && !live2dBundles.has(key)) {
        live2dBundles.set(key, region);
      }
    }
  }
  return regionsUsed.length > 0
    ? { bgBundles, bgmKeys, seBundles, songBundles, live2dBundles, regionsUsed }
    : null;
}

function backgroundEntry(
  bgId: string,
  bundleKey: string,
  region: RegionTag,
  label: string,
  semantic?: BackgroundSemanticMeta,
): BackgroundCatalogEntry {
  const effectiveLabel = semantic?.labelCn || label || '';
  const tags = inferBackgroundTags(`${bgId} ${effectiveLabel}`);
  return BackgroundCatalogEntrySchema.parse({
    bgId,
    bundleKey,
    region,
    locationGroup: semantic?.locationGroup ?? tags.locationGroup,
    labelCn: effectiveLabel || `背景 ${bgId}`,
    timeOfDay: semantic?.timeOfDay ?? tags.timeOfDay,
    indoor: semantic?.indoor ?? tags.indoor,
    moodTags: semantic?.moodTags ? [...semantic.moodTags] : tags.moodTags,
    variantIds: semantic?.variantIds,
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

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      const item = items[idx];
      if (item !== undefined) results[idx] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function discoverBackgrounds(
  client: CatalogClient,
  defaultRegion: RegionTag,
  labels: Readonly<Record<string, string>>,
  semantics: Readonly<Record<string, BackgroundSemanticMeta>>,
  assetInfo: AssetInfoIndex | null,
  signal?: AbortSignal,
): Promise<BackgroundCatalogEntry[]> {
  const found = new Map<string, { bundleKey: string; region: RegionTag }>();
  if (assetInfo) {
    const bundleEntries = [...assetInfo.bgBundles.entries()].sort(([a], [b]) => a.localeCompare(b));
    await mapConcurrent(bundleEntries, 3, async ([scenarioKey, region]) => {
      const bundleKey = `bg/${scenarioKey}`;
      const listing = await listExplorer(client, region, bundleKey, signal);
      for (const fileName of listing) {
        const match = /^(bg\d+)\.png$/i.exec(fileName);
        if (match?.[1] && !found.has(match[1])) {
          found.set(match[1], { bundleKey, region });
        }
      }
    });
  } else {
    for (let scenario = 0; scenario <= MAX_BACKGROUND_SCENARIOS; scenario += 1) {
      const bundleKey = `bg/scenario${scenario}`;
      const listing = await listExplorer(client, defaultRegion, bundleKey, signal);
      for (const fileName of listing) {
        const match = /^(bg\d+)\.png$/i.exec(fileName);
        if (match?.[1] && !found.has(match[1])) {
          found.set(match[1], { bundleKey, region: defaultRegion });
        }
      }
    }
  }
  if (found.size === 0) {
    found.set('bg01000', { bundleKey: 'bg/scenario100', region: defaultRegion });
  }
  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bgId, meta]) =>
      backgroundEntry(bgId, meta.bundleKey, meta.region, labels[bgId] ?? '', semantics[bgId]),
    );
}

async function discoverBgmEntries(
  client: CatalogClient,
  defaultRegion: RegionTag,
  assetInfo: AssetInfoIndex | null,
  rawSongs: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  bgmSemantics: Readonly<Record<string, BgmSemanticMeta>>,
  bgmFileMap: Readonly<Record<string, string>>,
  options: { resolveBgmFileNames: boolean; includeSongs: boolean },
  signal?: AbortSignal,
): Promise<BgmCatalogEntry[]> {
  const byLower = new Map<string, { key: string; region: RegionTag }>();
  if (assetInfo) {
    for (const [lower, meta] of assetInfo.bgmKeys.entries()) {
      byLower.set(lower, meta);
    }
  } else {
    const listing = await listExplorer(client, defaultRegion, 'sound/scenario/bgm', signal);
    for (const key of listing) {
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) {
        const lower = key.toLowerCase();
        if (!byLower.has(lower)) byLower.set(lower, { key, region: defaultRegion });
      }
    }
  }
  if (!byLower.has('00_muon')) {
    byLower.set('00_muon', { key: '00_muon', region: defaultRegion });
  }

  const ordered = [...byLower.entries()].sort(([a], [b]) => a.localeCompare(b));
  const resolvedFiles = new Map<string, string>();
  if (options.resolveBgmFileNames) {
    await mapConcurrent(ordered, 3, async ([lower, meta]) => {
      if (bgmFileMap[lower] || bgmSemantics[meta.key]?.exactFileName) return;
      const listing = await listExplorer(
        client,
        meta.region,
        posixJoin('sound', 'scenario', 'bgm', meta.key),
        signal,
      );
      const mp3 =
        listing.find((file) => file.toLowerCase() === `${lower}.mp3`) ??
        listing.find((file) => /\.mp3$/i.test(file));
      if (mp3) resolvedFiles.set(lower, mp3);
    });
  }

  const entries: BgmCatalogEntry[] = ordered.map(([lower, meta]) => {
    const isSilence = lower === '00_muon';
    const sem = bgmSemantics[meta.key] ?? bgmSemantics[lower];
    const mood = inferBgmMood(`${meta.key} ${sem?.labelCn ?? ''}`);
    const fileName =
      sem?.exactFileName ?? bgmFileMap[lower] ?? resolvedFiles.get(lower) ?? `${meta.key}.mp3`;
    return BgmCatalogEntrySchema.parse({
      id: meta.key,
      kind: 'scenario',
      bundlePath: posixJoin('sound', 'scenario', 'bgm', meta.key),
      fileName,
      region: meta.region,
      title: sem?.labelCn ? { jp: meta.key, cn: sem.labelCn } : { jp: meta.key },
      bandId: sem?.bandId,
      durationSec: 0,
      sampleRateHz: 32000,
      moodTags: sem?.moodTags ? [...sem.moodTags] : mood.moodTags,
      intensity: sem?.intensity ?? mood.intensity,
      loopPolicy: isSilence ? 'play_once' : 'crossfade_loop',
      isSilenceSentinel: isSilence,
    });
  });

  if (options.includeSongs && assetInfo && rawSongs.length > 0) {
    for (const [songKey, raw] of rawSongs) {
      const songId = Number.parseInt(songKey, 10);
      if (!Number.isInteger(songId) || songId < 1) continue;
      const padded = String(songId).padStart(3, '0');
      const bundleMeta = assetInfo.songBundles.get(padded);
      if (!bundleMeta) continue;
      const source = raw as RawSong;
      const title = toLocalizedText(source.musicTitle, `BGM ${padded}`);
      const bandId = num(source.bandId, 0) || undefined;
      entries.push(
        BgmCatalogEntrySchema.parse({
          id: `song_${bundleMeta.bundleKey}`,
          kind: 'song',
          bundlePath: posixJoin('sound', bundleMeta.bundleKey),
          fileName: `${bundleMeta.bundleKey}.mp3`,
          region: bundleMeta.region,
          title,
          bandId,
          durationSec: 0,
          sampleRateHz: 48000,
          moodTags: ['song', 'live'],
          intensity: 4,
          loopPolicy: 'crossfade_loop',
          isSilenceSentinel: false,
        }),
      );
    }
  }

  return entries;
}

function seCategoryFor(seName: string, bundle: string): SeCategory {
  const fromName = SE_CATEGORY_RULES.find(([pattern]) => pattern.test(seName.toLowerCase()))?.[1];
  if (fromName) return fromName;
  return SE_CATEGORY_RULES.find(([pattern]) => pattern.test(bundle.toLowerCase()))?.[1] ?? 'ui';
}

async function discoverSeEntries(
  client: CatalogClient,
  defaultRegion: RegionTag,
  assetInfo: AssetInfoIndex | null,
  seSemantics: Readonly<Record<string, SeSemanticMeta>>,
  maxSeBundles: number,
  signal?: AbortSignal,
): Promise<SeCatalogEntry[]> {
  const bundlePairs: Array<[string, RegionTag]> = assetInfo
    ? [...assetInfo.seBundles.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, maxSeBundles)
    : (await listExplorer(client, defaultRegion, 'sound/se', signal))
        .slice(0, maxSeBundles)
        .map((bundle) => [bundle, defaultRegion] as [string, RegionTag]);

  const chunks = await mapConcurrent(bundlePairs, 3, async ([bundle, region]) => {
    const files = await listExplorer(client, region, `sound/se/${bundle}`, signal);
    const out: SeCatalogEntry[] = [];
    for (const file of files) {
      const seName = /^(.+)\.mp3$/i.exec(file)?.[1];
      if (!seName) continue;
      const id = `${bundle}:${seName}`;
      const sem = seSemantics[id] ?? seSemantics[seName.toLowerCase()];
      const category = sem?.category ?? seCategoryFor(seName, bundle);
      out.push(
        SeCatalogEntrySchema.parse({
          id,
          seBundleName: bundle,
          seName,
          fileName: file,
          region,
          category,
          descriptionCn: sem?.descriptionCn ?? '',
          durationSec: 0,
          ambientLoopable: category === 'ambient',
        }),
      );
    }
    return out;
  });
  return chunks.flat();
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
  const maxSeBundles = options.maxSeBundles ?? DEFAULT_MAX_SE_BUNDLES;
  const semantics = options.semantics ?? {};

  const [assetInfo, rawBands, rawCharacters, rawCostumes, rawSongs] = await Promise.all([
    loadAssetInfoIndex(client, regions, options.signal),
    fetchApiMap(client, 'bands/all.1.json', 'bands/all.5.json', options.signal),
    fetchApiMap(client, 'characters/all.5.json', 'characters/all.1.json', options.signal),
    fetchApiMap(client, 'costumes/all.5.json', 'costumes/all.1.json', options.signal),
    fetchApiMap(client, 'songs/all.5.json', 'songs/all.1.json', options.signal),
  ]);

  const bands = rawBands
    .map(([key, raw]) => mapBand(key, raw))
    .filter((band): band is BandCatalogEntry => band !== null);
  const bandById = new Map(bands.map((band) => [band.id, band]));
  const rawCharactersById = new Map<number, Record<string, unknown>>();
  for (const [key, raw] of rawCharacters) {
    const id = Number.parseInt(key, 10) || num((raw as RawCharacter).characterId, 0);
    if (Number.isInteger(id) && id >= 1) rawCharactersById.set(id, raw);
  }
  const characters = rawCharacters
    .map(([key, raw]) => mapCharacter(key, raw, bandById, assetInfo?.live2dBundles ?? null))
    .filter((character): character is CharacterCatalogEntry => character !== null);

  const outfits = seedOutfits(
    characters,
    rawCharactersById,
    rawCostumes,
    assetInfo?.live2dBundles ?? null,
    region,
    catalogDir,
  );
  const live2dBundleKeys = outfits.map((outfit) => outfit.bundleKey);
  const aveRegion =
    assetInfo?.live2dBundles.get('337_casual-2023') ?? (regions.includes('jp') ? 'jp' : region);
  applyAveMujicaOverlay(bands, characters, outfits, live2dBundleKeys, aveRegion);
  linkBandMembers(bands, characters);

  const [backgrounds, bgm, se] = await Promise.all([
    discoverBackgrounds(
      client,
      region,
      options.backgroundLabels ?? {},
      semantics.backgrounds ?? {},
      assetInfo,
      options.signal,
    ),
    discoverBgmEntries(
      client,
      region,
      assetInfo,
      rawSongs,
      semantics.bgm ?? {},
      options.bgmFileMap ?? {},
      {
        resolveBgmFileNames: options.resolveBgmFileNames ?? false,
        includeSongs: options.includeSongs ?? assetInfo !== null,
      },
      options.signal,
    ),
    discoverSeEntries(client, region, assetInfo, semantics.se ?? {}, maxSeBundles, options.signal),
  ]);

  const partial = { bands, characters, outfits, backgrounds, bgm, se };
  const summary = summarize(
    partial,
    assetInfo ? assetInfo.regionsUsed : regions,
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
