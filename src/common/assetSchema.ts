/**
 * `AssetCatalog` JSON schemas — Phase 0 locked contract (Zod v4).
 *
 * Every catalog file under `cache/catalog/*.json` and every per-model manifest
 * under `cache/catalog/models/{bundleKey}.json` validates against these schemas.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Regions & shared leaf types
// ---------------------------------------------------------------------------

/** Region fallback order (server-side only — Bestdori has NO CORS). */
export const REGION_TAGS = ['cn', 'jp', 'en', 'tw', 'kr'] as const;
export type RegionTag = (typeof REGION_TAGS)[number];
export const RegionTagSchema = z.enum(REGION_TAGS);

/** `kr` is frozen prior to MyGO!!!!! / Ave Mujica, so it must stay last. */
export const REGION_FALLBACK_ORDER = [
  'cn',
  'jp',
  'en',
  'tw',
  'kr',
] as const satisfies readonly RegionTag[];

export const LocalizedTextSchema = z.object({
  jp: z.string(),
  cn: z.string().optional(),
  tw: z.string().optional(),
  en: z.string().optional(),
  kr: z.string().optional(),
});
export type LocalizedText = z.infer<typeof LocalizedTextSchema>;

export const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Expected #rrggbb hex color');

// ---------------------------------------------------------------------------
// Bands & characters
// ---------------------------------------------------------------------------

/** Canonical Bestdori band ids (all 8 main bands + Ave Mujica). */
export const BAND_IDS = {
  poppinParty: 1,
  afterglow: 2,
  helloHappyWorld: 3,
  pastelPalettes: 4,
  roselia: 5,
  raiseASuilen: 18,
  morfonica: 21,
  mygo: 45,
  aveMujica: 46,
} as const;

export type BandId = (typeof BAND_IDS)[keyof typeof BAND_IDS];

export const BandCatalogEntrySchema = z.object({
  id: z.number().int().min(1),
  name: LocalizedTextSchema,
  isMainPlayable: z.boolean(),
  colorCode: HexColorSchema.optional(),
  memberIds: z.array(z.number().int().min(1)).default([]),
});
export type BandCatalogEntry = z.infer<typeof BandCatalogEntrySchema>;

/** Character ids covered by the main roster (1..40), Ave Mujica (337..341) and Misaki (601). */
export const MAIN_CHARACTER_IDS = { min: 1, max: 40 } as const;
export const AVE_MUJICA_CHARACTER_IDS = [337, 338, 339, 340, 341] as const;
export const EXTRA_CHARACTER_IDS = [601] as const;

export const CharacterCatalogEntrySchema = z.object({
  id: z.number().int().min(1),
  bandId: z.number().int().min(1),
  bandName: LocalizedTextSchema,
  name: LocalizedTextSchema.extend({ displayCn: z.string().min(1) }),
  colorCode: HexColorSchema,
  school: z.string().optional(),
  yearClass: z.string().optional(),
  part: z.string().optional(),
  defaultOutfitKey: z.string().min(1),
  generalBundleKey: z.string().min(1),
  source: z.enum(['bestdori_api', 'ave_mujica_overlay']),
});
export type CharacterCatalogEntry = z.infer<typeof CharacterCatalogEntrySchema>;

// ---------------------------------------------------------------------------
// Ave Mujica overlay (verified in docs/research/04 §2.3)
// ---------------------------------------------------------------------------

export interface AveMujicaOverlayEntry {
  readonly characterId: number;
  readonly bandId: typeof BAND_IDS.aveMujica;
  readonly name: LocalizedText & { readonly displayCn: string };
  readonly colorCode: string;
  readonly defaultOutfitKey: string;
  readonly mocName: string;
}

export const AVE_MUJICA_OVERLAY: readonly AveMujicaOverlayEntry[] = [
  {
    characterId: 337,
    bandId: BAND_IDS.aveMujica,
    name: { jp: '三角初華', cn: '三角初华', en: 'Uika Misumi', displayCn: '三角初华' },
    colorCode: '#BB9955',
    defaultOutfitKey: '337_casual-2023',
    mocName: 'uika_casual-2023.moc',
  },
  {
    characterId: 338,
    bandId: BAND_IDS.aveMujica,
    name: { jp: '若葉睦', cn: '若叶睦', en: 'Mutsumi Wakaba', displayCn: '若叶睦' },
    colorCode: '#779977',
    defaultOutfitKey: '338_casual-2023',
    mocName: 'mutsumi_casual-2023.moc',
  },
  {
    characterId: 339,
    bandId: BAND_IDS.aveMujica,
    name: { jp: '八幡海鈴', cn: '八幡海铃', en: 'Umiri Yahata', displayCn: '八幡海铃' },
    colorCode: '#335566',
    defaultOutfitKey: '339_casual-2023',
    mocName: 'umiri_casual-2023.moc',
  },
  {
    characterId: 340,
    bandId: BAND_IDS.aveMujica,
    name: { jp: '祐天寺にゃむ', cn: '祐天寺若麦', en: 'Nyamu Yūtenji', displayCn: '祐天寺若麦' },
    colorCode: '#AA4477',
    defaultOutfitKey: '340_casual-2023',
    mocName: 'nyamu_casual-2023.moc',
  },
  {
    characterId: 341,
    bandId: BAND_IDS.aveMujica,
    name: { jp: '豊川祥子', cn: '丰川祥子', en: 'Sakiko Togawa', displayCn: '丰川祥子' },
    colorCode: '#7799CC',
    defaultOutfitKey: '341_casual-2023',
    mocName: 'sakiko_casual-2023.moc',
  },
];

// ---------------------------------------------------------------------------
// buildData.asset manifest
// ---------------------------------------------------------------------------

export const BuildDataAssetRefSchema = z.object({
  bundleName: z.string().min(1),
  fileName: z.string().min(1),
});
export type BuildDataAssetRef = z.infer<typeof BuildDataAssetRefSchema>;

/**
 * Parsed from `buildData.asset`'s `Base`. Tolerates Craft Egg's
 * `"praramGeneralA"` typo verbatim (never rename the field).
 */
export const BuildDataManifestSchema = z.object({
  model: BuildDataAssetRefSchema,
  physics: BuildDataAssetRefSchema.optional(),
  textures: z.array(BuildDataAssetRefSchema).default([]),
  transition: BuildDataAssetRefSchema.optional(),
  motions: z.array(BuildDataAssetRefSchema).default([]),
  expressions: z.array(BuildDataAssetRefSchema).default([]),
  praramGeneralA: z.record(z.string(), z.number()).optional(),
  paramLoop: z.record(z.string(), z.number()).optional(),
});
export type BuildDataManifest = z.infer<typeof BuildDataManifestSchema>;

// ---------------------------------------------------------------------------
// Outfits & per-model manifests
// ---------------------------------------------------------------------------

export const RUNTIMES = ['cubism2', 'cubism4'] as const;
export type ModelRuntime = (typeof RUNTIMES)[number];
export const ModelRuntimeSchema = z.enum(RUNTIMES);

export const OUTFIT_CATEGORIES = [
  'school_winter',
  'school_summer',
  'casual',
  'live',
  'event',
  'collab',
  'special',
] as const;
export type OutfitCategory = (typeof OUTFIT_CATEGORIES)[number];

export const OutfitCatalogEntrySchema = z.object({
  bundleKey: z.string().min(1),
  characterId: z.number().int().min(1),
  region: RegionTagSchema,
  runtime: ModelRuntimeSchema,
  names: LocalizedTextSchema,
  category: z.enum(OUTFIT_CATEGORIES),
  occasionTags: z.array(z.string()).default([]),
  visualSummary: z.string().default(''),
  hasPhysics: z.boolean().default(false),
  mocFile: z.string().min(1),
  modelManifestPath: z.string().min(1),
});
export type OutfitCatalogEntry = z.infer<typeof OutfitCatalogEntrySchema>;

export const ModelTextureRefSchema = z.object({
  bundleName: z.string().min(1),
  fileName: z.string().min(1),
  localPath: z.string().min(1),
});
export type ModelTextureRef = z.infer<typeof ModelTextureRefSchema>;

/** `cache/catalog/models/{bundleKey}.json` */
export const ModelManifestEntrySchema = z.object({
  bundleKey: z.string().min(1),
  characterId: z.number().int().min(1),
  region: RegionTagSchema,
  runtime: ModelRuntimeSchema,
  mocFile: z.string().min(1),
  physicsFile: z.string().optional(),
  textures: z.array(ModelTextureRefSchema),
  motions: z.array(z.string()),
  motionOverrides: z.array(z.string()),
  expressions: z.array(z.string()),
  /** `'idle'` | `'idle01'` | first match available on the model. */
  idleExpressionName: z.string().min(1),
  synthesizedModelJsonPath: z.string().min(1),
});
export type ModelManifestEntry = z.infer<typeof ModelManifestEntrySchema>;

// ---------------------------------------------------------------------------
// Backgrounds, BGM, SE
// ---------------------------------------------------------------------------

export const TIME_OF_DAY = ['day', 'evening', 'night', 'indoor', 'abstract'] as const;
export type TimeOfDay = (typeof TIME_OF_DAY)[number];

export const BackgroundVariantIdsSchema = z.object({
  day: z.string().optional(),
  evening: z.string().optional(),
  night: z.string().optional(),
});

export const BackgroundCatalogEntrySchema = z.object({
  bgId: z.string().min(1),
  bundleKey: z.string().min(1),
  region: RegionTagSchema,
  locationGroup: z.string(),
  labelCn: z.string(),
  timeOfDay: z.enum(TIME_OF_DAY),
  indoor: z.boolean(),
  moodTags: z.array(z.string()).default([]),
  /** GBP full backgrounds are 1024×1024 and anamorphically squeezed. */
  width: z.number().int().positive().default(1024),
  height: z.number().int().positive().default(1024),
  anamorphic: z.boolean().default(true),
  displayAspectRatio: z
    .number()
    .positive()
    .default(16 / 9),
  variantIds: BackgroundVariantIdsSchema.optional(),
});
export type BackgroundCatalogEntry = z.infer<typeof BackgroundCatalogEntrySchema>;

export const BGM_SAMPLE_RATES = [32000, 48000] as const;
export type BgmSampleRate = (typeof BGM_SAMPLE_RATES)[number];

export const BgmCatalogEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['scenario', 'song']),
  bundlePath: z.string().min(1),
  /** Exact explorer casing — never normalize case. */
  fileName: z.string().min(1),
  region: RegionTagSchema,
  title: LocalizedTextSchema,
  bandId: z.number().int().optional(),
  durationSec: z.number().min(0),
  sampleRateHz: z.union([z.literal(32000), z.literal(48000)]),
  moodTags: z.array(z.string()).default([]),
  intensity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  loopPolicy: z.enum(['crossfade_loop', 'play_once']),
  /** `true` for the `00_muon` silence sentinel. */
  isSilenceSentinel: z.boolean().default(false),
});
export type BgmCatalogEntry = z.infer<typeof BgmCatalogEntrySchema>;

export const SE_CATEGORIES = [
  'door',
  'footsteps',
  'school',
  'instrument',
  'phone',
  'crowd',
  'ambient',
  'ui',
] as const;
export type SeCategory = (typeof SE_CATEGORIES)[number];

export const SeCatalogEntrySchema = z.object({
  /** `"{seBundleName}:{seName}"` */
  id: z.string().min(1),
  seBundleName: z.string().min(1),
  seName: z.string().min(1),
  fileName: z.string().min(1),
  region: RegionTagSchema,
  category: z.enum(SE_CATEGORIES),
  descriptionCn: z.string().default(''),
  durationSec: z.number().min(0),
  ambientLoopable: z.boolean().default(false),
});
export type SeCatalogEntry = z.infer<typeof SeCatalogEntrySchema>;

// ---------------------------------------------------------------------------
// Catalog summary
// ---------------------------------------------------------------------------

export const CatalogSummarySchema = z.object({
  counts: z.object({
    bands: z.number().int().min(0),
    characters: z.number().int().min(0),
    outfits: z.number().int().min(0),
    backgrounds: z.number().int().min(0),
    bgm: z.number().int().min(0),
    se: z.number().int().min(0),
    models: z.number().int().min(0),
  }),
  regions: z.array(RegionTagSchema),
  lastSyncedAt: z.string().nullable(),
});
export type CatalogSummary = z.infer<typeof CatalogSummarySchema>;

/** File names inside `cache/catalog/`. */
export const CATALOG_FILES = {
  bands: 'bands.json',
  characters: 'characters.json',
  outfits: 'outfits.json',
  backgrounds: 'backgrounds.json',
  bgm: 'bgm.json',
  se: 'se.json',
  summary: 'summary.json',
  modelsDir: 'models',
} as const;
