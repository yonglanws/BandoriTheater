/**
 * BanG Dream! Irodori-TTS one-shot voice registry (`main120_cap7` pack, 45 canonical characters).
 *
 * Loads operator-supplied `plugin_config_oneshot_bang.json` (e.g. from
 * `plugin_config_oneshot_bang.json` via `BANDORI_TTS_ONESHOT_CONFIG`) without
 * committing any `.wav` or model binaries into git. Character IDs and names
 * come from `CHARACTER_PROFILES` ground truth (MyGO 36..40, Mujica 337..341).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CHARACTER_PROFILES } from '../../common/bandori/characters.js';
import { isIrodoriV5, isIrodoriV5Mf } from './irodoriV5.js';
import type { TtsVoiceProfile } from './ttsClient.js';

export const ONESHOT_DEFAULT_RECIPE = 'main120_cap7' as const;
export const ONESHOT_DEFAULT_PARAMS = {
  numSteps: 24,
  cfgScaleSpeaker: 7,
  cfgScaleCaption: 3,
  cfgScaleText: 3,
} as const;

interface RawPersonaEntry {
  persona_id?: string;
  ref_audio_path?: string;
  num_steps?: number;
}

interface RawEmotionEntry {
  persona_id?: string;
  emotion?: string;
  ref_audio_path?: string;
  caption?: string;
}

interface RawOneshotConfig {
  server_ref_root?: string;
  recipe?: string;
  recommended_params?: {
    num_steps?: number;
    cfg_scale_speaker?: number;
    cfg_scale_caption?: number;
    cfg_scale_text?: number;
  };
  persona_storage?: RawPersonaEntry[];
  emotion_storage?: RawEmotionEntry[];
}

export interface OneshotCharacterVoice {
  readonly characterId: number;
  readonly personaId: string;
  readonly romaji: string;
  readonly serverRefWav: string;
  readonly localRefWav: string;
  readonly numSteps: number;
  readonly cfgScaleSpeaker: number;
  readonly cfgScaleCaption: number;
  readonly cfgScaleText: number;
  readonly emotions: Readonly<Record<string, string>>;
}

export interface OneshotBangRegistry {
  readonly recipe: string;
  readonly serverRefRoot: string;
  readonly localRoot: string;
  readonly byCharacterId: ReadonlyMap<number, OneshotCharacterVoice>;
  /** Number of characters resolved from `persona_storage`. */
  readonly loadedCount: number;
  /** `persona_id` keys from `persona_storage` that could not be mapped to a character ID. */
  readonly unmatchedPersonaIds: readonly string[];
  resolveVoice(
    characterId: number,
    emotion?: string,
    variant?: string,
  ): TtsVoiceProfile | undefined;
}

/**
 * Historical local deliverables directory slugs where `name.en`'s given name
 * differs from the directory slug (e.g. `Moca` -> `moka`, `Rei` -> `layer`).
 */
const LEGACY_DIR_SLUG_OVERRIDES: Readonly<Record<number, string>> = {
  4: 'saaya',
  7: 'moka',
  31: 'layer',
  32: 'lock',
  33: 'masking',
  34: 'pareo',
  35: 'chuchu',
};

function deriveRomajiSlug(id: number, enName: string): string {
  const override = LEGACY_DIR_SLUG_OVERRIDES[id];
  if (override !== undefined) return override;
  const given = (enName.split(' ')[0] ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  return given !== '' ? given : `character-${id}`;
}

/**
 * Canonical characterId -> local directory slug for ALL 45 `CHARACTER_PROFILES`
 * (derived from `name.en` given name plus legacy directory overrides, never
 * truncated at ID 35).
 */
export const BANDORI_ROMAJI_BY_ID: Readonly<Record<number, string>> = Object.fromEntries(
  CHARACTER_PROFILES.map((profile) => [profile.id, deriveRomajiSlug(profile.id, profile.name.en)]),
);

function normalizePersonaKey(raw: string): string {
  return raw.replace(/[\s\u3000（）()]/g, '').toLowerCase();
}

function stripParentheticals(raw: string): string {
  return raw.replace(/[（(][^）)]*[）)]/g, '').trim();
}

function extractParentheticals(raw: string): string[] {
  const out: string[] = [];
  const re = /[（(]([^（）()]+)[）)]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const inner = match[1]?.trim();
    if (inner !== undefined && inner !== '') out.push(inner);
  }
  return out;
}

function buildPersonaLookup(): Map<string, number> {
  const map = new Map<string, number>();

  // Pass 1: full localized names, name segments, stage/parenthetical aliases,
  // and canonical slugs (authoritative keys — later given names never overwrite).
  for (const profile of CHARACTER_PROFILES) {
    const id = profile.id;
    map.set(normalizePersonaKey(profile.name.cn), id);
    for (const part of profile.name.cn.split('/')) {
      const key = normalizePersonaKey(part);
      if (key !== '') map.set(key, id);
    }
    map.set(normalizePersonaKey(profile.name.jp), id);
    map.set(normalizePersonaKey(stripParentheticals(profile.name.jp)), id);
    map.set(normalizePersonaKey(profile.name.en), id);
    map.set(normalizePersonaKey(stripParentheticals(profile.name.en)), id);
    for (const inner of [
      ...extractParentheticals(profile.name.jp),
      ...extractParentheticals(profile.name.en),
      ...extractParentheticals(profile.name.cn),
    ]) {
      const key = normalizePersonaKey(inner);
      if (key !== '' && !map.has(key)) map.set(key, id);
    }
    const slug = BANDORI_ROMAJI_BY_ID[id];
    if (slug !== undefined) map.set(normalizePersonaKey(slug), id);
  }

  // Known display aliases in plugin_config_oneshot_bang.json.
  map.set(normalizePersonaKey('奥泽美咲（米歇尔）'), 15);
  map.set(normalizePersonaKey('CHU²（珠手知由）'), 35);
  map.set(normalizePersonaKey('LAYER（和奏瑞依）'), 31);
  map.set(normalizePersonaKey('LOCK（朝日六花）'), 32);
  map.set(normalizePersonaKey('MASKING（佐藤益木）'), 33);
  map.set(normalizePersonaKey('PAREO（鳰原令王那）'), 34);

  // Pass 2: English given names (`Tomori`, `Uika`, `Sakiko`) — never overwrite
  // a key already claimed by a different character ID.
  for (const profile of CHARACTER_PROFILES) {
    const given = profile.name.en.split(' ')[0] ?? '';
    const key = normalizePersonaKey(given);
    if (key !== '' && !map.has(key)) map.set(key, profile.id);
  }

  return map;
}

/** Parse a `plugin_config_oneshot_bang.json` object into a typed registry. */
export function createBangOneshotRegistry(
  raw: RawOneshotConfig,
  localRoot = '',
): OneshotBangRegistry {
  const lookup = buildPersonaLookup();
  const params = raw.recommended_params ?? {};
  const numSteps = params.num_steps ?? ONESHOT_DEFAULT_PARAMS.numSteps;
  const cfgScaleSpeaker = params.cfg_scale_speaker ?? ONESHOT_DEFAULT_PARAMS.cfgScaleSpeaker;
  const cfgScaleCaption = params.cfg_scale_caption ?? ONESHOT_DEFAULT_PARAMS.cfgScaleCaption;
  const cfgScaleText = params.cfg_scale_text ?? ONESHOT_DEFAULT_PARAMS.cfgScaleText;

  const emotionsByPersona = new Map<string, Record<string, string>>();
  for (const entry of raw.emotion_storage ?? []) {
    if (!entry.persona_id || !entry.emotion || !entry.caption) continue;
    const key = normalizePersonaKey(entry.persona_id);
    const bucket = emotionsByPersona.get(key) ?? {};
    bucket[entry.emotion] = entry.caption;
    emotionsByPersona.set(key, bucket);
  }

  const byCharacterId = new Map<number, OneshotCharacterVoice>();
  const unmatchedPersonaIds: string[] = [];
  for (const entry of raw.persona_storage ?? []) {
    if (!entry.persona_id) continue;
    const key = normalizePersonaKey(entry.persona_id);
    const characterId = lookup.get(key);
    if (characterId === undefined) {
      unmatchedPersonaIds.push(entry.persona_id);
      continue;
    }
    if (!entry.ref_audio_path) continue;
    // Never drop a provided ref_audio_path because a static slug table missed an ID.
    const romaji = BANDORI_ROMAJI_BY_ID[characterId] ?? `character-${characterId}`;
    const localRefWav =
      localRoot.length > 0 ? path.join(localRoot, romaji, 'emotion_refs', 'main.wav') : '';
    byCharacterId.set(characterId, {
      characterId,
      personaId: entry.persona_id,
      romaji,
      serverRefWav: entry.ref_audio_path,
      localRefWav,
      numSteps: entry.num_steps ?? numSteps,
      cfgScaleSpeaker,
      cfgScaleCaption,
      cfgScaleText,
      emotions: emotionsByPersona.get(key) ?? {},
    });
  }

  return {
    recipe: raw.recipe ?? ONESHOT_DEFAULT_RECIPE,
    serverRefRoot: raw.server_ref_root ?? '',
    localRoot,
    byCharacterId,
    loadedCount: byCharacterId.size,
    unmatchedPersonaIds,
    resolveVoice(
      characterId: number,
      emotion = '平静',
      variant?: string,
    ): TtsVoiceProfile | undefined {
      const voice = byCharacterId.get(characterId);
      if (voice === undefined) return undefined;

      // v5 variants: never carry over v4 `emotion_storage` JP `caption` (style_caption is
      // English) or v4 `main120_cap7` recipe steps/CFG defaults (which would override v5
      // defaults 4 / 40). `ttsClient` applies variant-exact defaults and gating.
      if (isIrodoriV5Mf(variant)) {
        return {
          characterId,
          refWav: voice.serverRefWav,
          numSteps: 4,
        };
      }
      if (isIrodoriV5(variant)) {
        return {
          characterId,
          refWav: voice.serverRefWav,
        };
      }

      const caption = voice.emotions[emotion] ?? voice.emotions['平静'] ?? '';
      return {
        characterId,
        refWav: voice.serverRefWav,
        caption,
        numSteps: voice.numSteps,
        cfgScaleSpeaker: voice.cfgScaleSpeaker,
        cfgScaleCaption: voice.cfgScaleCaption,
        cfgScaleText: voice.cfgScaleText,
      };
    },
  };
}

/** Load `plugin_config_oneshot_bang.json` from a local deliverable directory or file path. */
export function loadBangOneshotRegistry(configOrDirPath: string): OneshotBangRegistry {
  const isJson = configOrDirPath.toLowerCase().endsWith('.json');
  const configPath = isJson
    ? configOrDirPath
    : path.join(configOrDirPath, 'plugin_config_oneshot_bang.json');
  const localRoot = isJson ? path.dirname(configOrDirPath) : configOrDirPath;
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as RawOneshotConfig;
  return createBangOneshotRegistry(raw, localRoot);
}
