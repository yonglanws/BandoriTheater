/**
 * Canonical BanG Dream! band registry (all 9 main bands).
 *
 * Data source: `docs/research/05-bandori-official-story-grammar.md`
 * (section 4 "Complete Bandori Character & Band Voice Bible", lines 360-456).
 *
 * `bandId` values match Bestdori's canonical band ids and `BAND_IDS` in
 * `src/common/assetSchema.ts` (1, 2, 3, 4, 5, 18, 21, 45, 46).
 */
import { BAND_IDS, type BandId } from '../assetSchema.js';

/** Stable string keys for each of the 9 main bands. */
export type BandKey = keyof typeof BAND_IDS;

/** Localized band name triple (JP is canonical, CN/EN are display names). */
export interface LocalizedBandName {
  readonly cn: string;
  readonly jp: string;
  readonly en: string;
}

/** Static descriptive metadata for one band. */
export interface BandProfile {
  readonly bandId: BandId;
  readonly key: BandKey;
  readonly name: LocalizedBandName;
  /** Short all-lowercase slug suitable for file names / lookup keys. */
  readonly slug: string;
  /** Main accent color (`#rrggbb`, uppercase hex) used by the UI and story grammar. */
  readonly colorCode: string;
  /** School/theme note describing the band's setting and emotional register. */
  readonly theme: string;
  /** Canonical character ids (Bestdori ids) belonging to this band. */
  readonly memberIds: readonly number[];
}

/**
 * All 9 main bands in canonical order.
 *
 * Member ids: PoPiPa 1-5, Afterglow 6-10, HHW 11-15, PasuPare 16-20, Roselia 21-25,
 * Morfonica 26-30, RAS 31-35, MyGO!!!!! 36-40, Ave Mujica 337-341.
 */
export const BAND_PROFILES: readonly BandProfile[] = [
  {
    bandId: BAND_IDS.poppinParty,
    key: 'poppinParty',
    name: { cn: 'Poppin’Party', jp: 'Poppin’Party', en: "Poppin'Party" },
    slug: 'popipa',
    colorCode: '#FF5522',
    theme:
      '花咲川女子学園の仲良しバンド。星を見上げるような等身大のキラキラした青春と、温かく前向きなエネルギー。',
    memberIds: [1, 2, 3, 4, 5],
  },
  {
    bandId: BAND_IDS.afterglow,
    key: 'afterglow',
    name: { cn: 'Afterglow', jp: 'Afterglow', en: 'Afterglow' },
    slug: 'afterglow',
    colorCode: '#E53344',
    theme:
      '羽丘女子学園の幼なじみバンド。気取らない口喧嘩と、いつも通りの居場所を守る一途なロック。',
    memberIds: [6, 7, 8, 9, 10],
  },
  {
    bandId: BAND_IDS.helloHappyWorld,
    key: 'helloHappyWorld',
    name: {
      cn: 'Hello, Happy World!',
      jp: 'ハロー、ハッピーワールド！',
      en: 'Hello, Happy World!',
    },
    slug: 'hhw',
    colorCode: '#FFEE22',
    theme:
      '世界を笑顔にするための演劇的カオス。お金持ちのお嬢様の奔放なひらめきと、底抜けのハッピー。',
    memberIds: [11, 12, 13, 14, 15],
  },
  {
    bandId: BAND_IDS.pastelPalettes,
    key: 'pastelPalettes',
    name: { cn: 'Pastel＊Palettes', jp: 'パステル＊パレット', en: 'Pastel*Palettes' },
    slug: 'pasupare',
    colorCode: '#33DDAA',
    theme: '事務所所属のアイドルバンド。華やかな衣装の裏にある努力・葛藤・素直さのコントラスト。',
    memberIds: [16, 17, 18, 19, 20],
  },
  {
    bandId: BAND_IDS.roselia,
    key: 'roselia',
    name: { cn: 'Roselia', jp: 'Roselia', en: 'Roselia' },
    slug: 'roselia',
    colorCode: '#3344AA',
    theme:
      'ゴシックで耽美な本格派バンド。音楽への一切の妥協を許さないストイックな献身と、隠れた優しさ。',
    memberIds: [21, 22, 23, 24, 25],
  },
  {
    bandId: BAND_IDS.raiseASuilen,
    key: 'raiseASuilen',
    name: { cn: 'RAISE A SUILEN', jp: 'RAISE A SUILEN', en: 'RAISE A SUILEN' },
    slug: 'ras',
    colorCode: '#88DDDD',
    theme: 'プロの腕前を持つ実力派バンド。鋭い野心と、それぞれ正反対な個性のぶつかり合い。',
    memberIds: [31, 32, 33, 34, 35],
  },
  {
    bandId: BAND_IDS.morfonica,
    key: 'morfonica',
    name: { cn: 'Morfonica', jp: 'Morfonica', en: 'Morfonica' },
    slug: 'morfonica',
    colorCode: '#33AAFF',
    theme: '月ノ森女子学園の優雅な空気。自信のなさと、仲間と共に成長していく繊細な物語。',
    memberIds: [26, 27, 28, 29, 30],
  },
  {
    bandId: BAND_IDS.mygo,
    key: 'mygo',
    name: { cn: 'MyGO!!!!!', jp: 'MyGO!!!!!', en: 'MyGO!!!!!' },
    slug: 'mygo',
    colorCode: '#3388BB',
    theme: '生々しい感情の摩擦、沈黙、そして短い言葉。迷いながらも「今」を生きるバンド。',
    memberIds: [36, 37, 38, 39, 40],
  },
  {
    bandId: BAND_IDS.aveMujica,
    key: 'aveMujica',
    name: { cn: 'Ave Mujica', jp: 'Ave Mujica', en: 'Ave Mujica' },
    slug: 'avemujica',
    colorCode: '#881144',
    theme: '仮面を纏うゴシックな貴族趣味のバンド。心理的な緊張と、仮面の下のプライド・罪悪感。',
    memberIds: [337, 338, 339, 340, 341],
  },
] as const;

/** `bandId` → profile lookup table. */
const BAND_BY_ID: ReadonlyMap<BandId, BandProfile> = new Map(
  BAND_PROFILES.map((profile) => [profile.bandId, profile]),
);

function normalizeBandLookupKey(value: string): string {
  return value.toLowerCase().replace(/[\s'’!！＊*・、。,.!?？]/g, '');
}

/** Case-insensitive name/slug lookup keys (CN/JP/EN names + slug + key). */
function bandLookupKeys(profile: BandProfile): string[] {
  const raw = [profile.slug, profile.key, profile.name.cn, profile.name.jp, profile.name.en];
  return raw.flatMap((value) => {
    const normalized = normalizeBandLookupKey(value);
    return normalized.length > 0 ? [normalized] : [];
  });
}

const BAND_BY_LOOKUP_KEY: ReadonlyMap<string, BandProfile> = new Map(
  BAND_PROFILES.flatMap((profile) => bandLookupKeys(profile).map((key) => [key, profile] as const)),
);

/** All valid band ids in canonical order. */
export const ALL_BAND_IDS: readonly BandId[] = BAND_PROFILES.map((profile) => profile.bandId);

/** True when `value` is one of the 9 canonical band ids. */
export function isBandId(value: number): value is BandId {
  return BAND_BY_ID.has(value as BandId);
}

/** Look up a band profile by canonical Bestdori `bandId`. */
export function getBandProfile(bandId: number): BandProfile | undefined {
  return BAND_BY_ID.get(bandId as BandId);
}

/** Look up a band profile by `BandKey` (`poppinParty`, `mygo`, …). */
export function getBandByKey(key: BandKey): BandProfile {
  const profile = BAND_PROFILES.find((candidate) => candidate.key === key);
  if (!profile) {
    throw new Error(`Unknown band key: ${key}`);
  }
  return profile;
}

/**
 * Find a band by any of its CN/JP/EN names or its slug/key (case- and
 * punctuation-insensitive). Returns `undefined` when nothing matches.
 */
export function findBandByName(name: string): BandProfile | undefined {
  const normalized = normalizeBandLookupKey(name);
  if (normalized.length === 0) {
    return undefined;
  }
  return BAND_BY_LOOKUP_KEY.get(normalized);
}

/** List all band profiles (canonical order). */
export function listBands(): readonly BandProfile[] {
  return BAND_PROFILES;
}
