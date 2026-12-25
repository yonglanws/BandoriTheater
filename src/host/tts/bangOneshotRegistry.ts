/**
 * BanG Dream! 35-character Irodori-TTS one-shot voice registry (`main120_cap7`).
 *
 * Loads operator-supplied `plugin_config_oneshot_bang.json` (e.g. from
 * `D:\Users\桌面\TTS\deliverables_oneshot_bang\plugin_config_oneshot_bang.json`
 * via `BANDORI_TTS_ONESHOT_CONFIG`) without committing any `.wav` or model
 * binaries into git.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getCharacterProfile } from '../../common/bandori/characters.js';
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
  resolveVoice(characterId: number, emotion?: string): TtsVoiceProfile | undefined;
}

/** Canonical Bestdori characterId (1..35) -> deliverables directory romaji. */
export const BANDORI_ROMAJI_BY_ID: Readonly<Record<number, string>> = {
  1: 'kasumi',
  2: 'tae',
  3: 'rimi',
  4: 'saaya',
  5: 'arisa',
  6: 'ran',
  7: 'moka',
  8: 'himari',
  9: 'tomoe',
  10: 'tsugumi',
  11: 'kokoro',
  12: 'kaoru',
  13: 'hagumi',
  14: 'kanon',
  15: 'misaki',
  16: 'aya',
  17: 'hina',
  18: 'chisato',
  19: 'maya',
  20: 'eve',
  21: 'yukina',
  22: 'sayo',
  23: 'lisa',
  24: 'ako',
  25: 'rinko',
  26: 'mashiro',
  27: 'toko',
  28: 'nanami',
  29: 'tsukushi',
  30: 'rui',
  31: 'layer',
  32: 'lock',
  33: 'masking',
  34: 'pareo',
  35: 'chuchu',
};

function normalizePersonaKey(raw: string): string {
  return raw.replace(/[\s\u3000（）()]/g, '').toLowerCase();
}

function buildPersonaLookup(): Map<string, number> {
  const map = new Map<string, number>();
  for (const [idStr, romaji] of Object.entries(BANDORI_ROMAJI_BY_ID)) {
    const id = Number(idStr);
    const profile = getCharacterProfile(id);
    if (profile !== undefined) {
      map.set(normalizePersonaKey(profile.name.cn), id);
      map.set(normalizePersonaKey(profile.name.jp), id);
    }
    map.set(romaji, id);
  }
  // Known display aliases in plugin_config_oneshot_bang.json.
  map.set(normalizePersonaKey('奥泽美咲（米歇尔）'), 15);
  map.set(normalizePersonaKey('CHU²（珠手知由）'), 35);
  map.set(normalizePersonaKey('LAYER（和奏瑞依）'), 31);
  map.set(normalizePersonaKey('LOCK（朝日六花）'), 32);
  map.set(normalizePersonaKey('MASKING（佐藤益木）'), 33);
  map.set(normalizePersonaKey('PAREO（鳰原令王那）'), 34);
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
  for (const entry of raw.persona_storage ?? []) {
    if (!entry.persona_id || !entry.ref_audio_path) continue;
    const key = normalizePersonaKey(entry.persona_id);
    const characterId = lookup.get(key);
    if (characterId === undefined) continue;
    const romaji = BANDORI_ROMAJI_BY_ID[characterId];
    if (!romaji) continue;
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
    resolveVoice(characterId: number, emotion = '平静'): TtsVoiceProfile | undefined {
      const voice = byCharacterId.get(characterId);
      if (voice === undefined) return undefined;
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
