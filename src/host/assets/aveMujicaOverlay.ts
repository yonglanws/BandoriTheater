/**
 * Verified Ave Mujica metadata overlay (`bandId: 46`, character ids `337..341`).
 *
 * Bestdori's `/api/characters/all.5.json` and `/api/costumes/all.5.json` omit
 * Ave Mujica entirely even though 26 Live2D bundles exist under `337..341`
 * (see `docs/research/04-bandori-assets-and-live2d.md` §2.3). This module
 * supplies the verified band, character and costume metadata so the catalog
 * builder can fill the gap without ever clobbering real Bestdori entries once
 * upstream catches up.
 */
import {
  AVE_MUJICA_CHARACTER_IDS,
  AVE_MUJICA_OVERLAY,
  BAND_IDS,
  type BandCatalogEntry,
  type CharacterCatalogEntry,
  type LocalizedText,
  type OutfitCatalogEntry,
  type RegionTag,
} from '../../common/assetSchema.js';
import { assertSafeId, posixJoin } from '../../common/pathUtils.js';

/** Canonical band id for Ave Mujica (`bands/all.1.json` only). */
export const AVE_MUJICA_BAND_ID = BAND_IDS.aveMujica;

/** Verified Ave Mujica band colour (docs/research/04 §2.3). */
export const AVE_MUJICA_BAND_COLOR = '#881144';

/** Region used when an overlay outfit has no region of its own. */
export const AVE_MUJICA_REGION: RegionTag = 'jp';

/** Canonical `BandCatalogEntry` for Ave Mujica. */
export function buildAveMujicaBandEntry(): BandCatalogEntry {
  return {
    id: AVE_MUJICA_BAND_ID,
    name: { jp: 'Ave Mujica', cn: 'Ave Mujica', tw: 'Ave Mujica', en: 'Ave Mujica' },
    isMainPlayable: false,
    colorCode: AVE_MUJICA_BAND_COLOR,
    memberIds: [...AVE_MUJICA_CHARACTER_IDS],
  };
}

/** `337_casual-2023` → `337_general` (shared `texture_00.png` + `.mtn` bundle). */
export function generalBundleKeyFor(characterId: number): string {
  if (!Number.isInteger(characterId) || characterId < 1) {
    throw new Error(`Unsafe character id: ${JSON.stringify(characterId)}`);
  }
  return `${String(characterId).padStart(3, '0')}_general`;
}

/**
 * Verified costume bundle suffixes per character (docs/research/04 §2.3).
 * `{id}_{suffix}` for every suffix plus `{id}_general` accounts for all 26
 * Ave Mujica Live2D bundles.
 */
export const AVE_MUJICA_COSTUME_SUFFIXES: Readonly<Record<number, readonly string[]>> = {
  337: [
    'casual-2023',
    'casual-2023_nocap',
    'event_297_story_01',
    'school_summer-2023',
    'school_winter-2023',
    'sumimi',
  ],
  338: ['casual-2023', 'event_297_story_01', 'school_summer-2023', 'school_winter-2023'],
  339: ['casual-2023', 'event_297_story_01', 'school_summer-2023', 'school_winter-2023'],
  340: ['casual-2023', 'event_297_story_01'],
  341: [
    'casual-2023',
    'event_297_story_01',
    'jh_school_winter-2023',
    'school_summer-2023',
    'school_winter-2023',
  ],
};

const SUFFIX_LABELS: Readonly<Record<string, LocalizedText>> = {
  'casual-2023': { jp: '私服', cn: '常服', en: 'Casual' },
  'casual-2023_nocap': { jp: '私服（帽子なし）', cn: '常服（无帽）', en: 'Casual (no cap)' },
  event_297_story_01: { jp: 'イベント衣装', cn: '活动服装', en: 'Event costume' },
  'school_summer-2023': { jp: '夏制服', cn: '夏季校服', en: 'Summer uniform' },
  'school_winter-2023': { jp: '冬制服', cn: '冬季校服', en: 'Winter uniform' },
  'jh_school_winter-2023': {
    jp: '中学校 冬制服',
    cn: '初中冬季校服',
    en: 'Junior high winter uniform',
  },
  sumimi: { jp: 'sumimi 衣装', cn: 'sumimi 服装', en: 'sumimi costume' },
};

function costumeCategory(suffix: string): OutfitCatalogEntry['category'] {
  if (suffix.startsWith('school_winter') || suffix.startsWith('jh_school_winter')) {
    return 'school_winter';
  }
  if (suffix.startsWith('school_summer')) return 'school_summer';
  if (suffix.startsWith('casual')) return 'casual';
  if (suffix.startsWith('event')) return 'event';
  return 'special';
}

/** `uika_casual-2023.moc` → `uika`. */
function mocPrefixOf(mocName: string): string {
  const stripped = mocName.replace(/_casual-2023\.moc$/i, '').replace(/\.moc$/i, '');
  return stripped.length > 0 ? stripped : mocName.replace(/\.moc$/i, '');
}

/** All verified Ave Mujica Live2D bundle keys (21 costumes + 5 `_general`). */
export function aveMujicaBundleKeys(): string[] {
  const keys: string[] = [];
  for (const entry of AVE_MUJICA_OVERLAY) {
    keys.push(generalBundleKeyFor(entry.characterId));
    for (const suffix of AVE_MUJICA_COSTUME_SUFFIXES[entry.characterId] ?? []) {
      keys.push(`${entry.characterId}_${suffix}`);
    }
  }
  return keys;
}

/** Build the five verified `CharacterCatalogEntry` rows. */
export function buildAveMujicaCharacterEntries(): CharacterCatalogEntry[] {
  const bandName: LocalizedText = { jp: 'Ave Mujica', cn: 'Ave Mujica', en: 'Ave Mujica' };
  return AVE_MUJICA_OVERLAY.map((entry) => ({
    id: entry.characterId,
    bandId: entry.bandId,
    bandName: { ...bandName },
    name: { ...entry.name },
    colorCode: entry.colorCode,
    defaultOutfitKey: entry.defaultOutfitKey,
    generalBundleKey: generalBundleKeyFor(entry.characterId),
    source: 'ave_mujica_overlay' as const,
  }));
}

/** Build the 21 verified `OutfitCatalogEntry` rows for Ave Mujica. */
export function buildAveMujicaOutfitEntries(
  region: RegionTag = AVE_MUJICA_REGION,
): OutfitCatalogEntry[] {
  const outfits: OutfitCatalogEntry[] = [];
  for (const entry of AVE_MUJICA_OVERLAY) {
    const prefix = mocPrefixOf(entry.mocName);
    for (const suffix of AVE_MUJICA_COSTUME_SUFFIXES[entry.characterId] ?? []) {
      const bundleKey = assertSafeId(`${entry.characterId}_${suffix}`, 'bundleKey');
      const isDefault = bundleKey === entry.defaultOutfitKey;
      const names = SUFFIX_LABELS[suffix] ?? { jp: suffix, cn: suffix };
      outfits.push({
        bundleKey,
        characterId: entry.characterId,
        region,
        runtime: 'cubism2',
        names: { ...names },
        category: costumeCategory(suffix),
        occasionTags: [],
        visualSummary: '',
        hasPhysics: true,
        // The verified `.moc` name is only documented for the default outfit;
        // for the others this is the canonical derivation and the resolver
        // always re-reads the authoritative name from `buildData.asset`.
        mocFile: isDefault ? entry.mocName : `${prefix}_${suffix}.moc`,
        modelManifestPath: posixJoin('cache', 'catalog', 'models', `${bundleKey}.json`),
      });
    }
  }
  return outfits;
}

export interface AveMujicaOverlaySummary {
  readonly bandAdded: boolean;
  readonly charactersAdded: number;
  readonly costumesAdded: number;
  readonly bundleKeysAdded: number;
}

/**
 * Fill in missing Ave Mujica rows in already-built catalogs.
 *
 * The arrays are mutated in place (push only). Existing entries always win: if
 * Bestdori adds `337..341` or `bandId 46` to its own API later, the real rows
 * are left untouched and only still-missing rows are appended. `live2dBundleKeys`
 * is likewise extended with the verified Ave Mujica bundle keys that are absent.
 */
export function applyAveMujicaOverlay(
  bands: BandCatalogEntry[],
  characters: CharacterCatalogEntry[],
  costumes: OutfitCatalogEntry[],
  live2dBundleKeys: string[] = [],
  region: RegionTag = AVE_MUJICA_REGION,
): AveMujicaOverlaySummary {
  let bandAdded = false;
  if (!bands.some((band) => band.id === AVE_MUJICA_BAND_ID)) {
    bands.push(buildAveMujicaBandEntry());
    bandAdded = true;
  }

  const characterIds = new Set(characters.map((character) => character.id));
  let charactersAdded = 0;
  for (const entry of buildAveMujicaCharacterEntries()) {
    if (characterIds.has(entry.id)) continue;
    characters.push(entry);
    charactersAdded += 1;
  }

  const outfitKeys = new Set(costumes.map((costume) => costume.bundleKey));
  let costumesAdded = 0;
  for (const entry of buildAveMujicaOutfitEntries(region)) {
    if (outfitKeys.has(entry.bundleKey)) continue;
    costumes.push(entry);
    costumesAdded += 1;
  }

  const bundleKeys = new Set(live2dBundleKeys);
  let bundleKeysAdded = 0;
  for (const key of aveMujicaBundleKeys()) {
    if (bundleKeys.has(key)) continue;
    bundleKeys.add(key);
    live2dBundleKeys.push(key);
    bundleKeysAdded += 1;
  }

  return { bandAdded, charactersAdded, costumesAdded, bundleKeysAdded };
}

export { AVE_MUJICA_OVERLAY };
