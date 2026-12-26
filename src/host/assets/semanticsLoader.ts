/**
 * Curated + mined semantic overlays for Bestdori assets.
 *
 * Supplies human-readable Chinese labels, mood tags, intensities, and exact
 * mixed-case `.mp3` filenames for opaque GBP asset identifiers so the AI
 * selects BGs, BGMs, and SEs like an official GBP scenario writer instead of
 * guessing from raw slugs (`04_nobiri`, `bg01000`, `event163:SE_WALK_NORMAL`).
 */
import path from 'node:path';
import { readJsonFile } from './atomicFs.js';
import type {
  BackgroundSemanticMeta,
  BgmSemanticMeta,
  CatalogSemantics,
  SeSemanticMeta,
} from './catalogBuilder.js';

/** Iconic GBP backgrounds that lack explicit telops or need clean indoor/outdoor overrides. */
export const CORE_BACKGROUND_SEMANTICS: Readonly<Record<string, BackgroundSemanticMeta>> = {
  bg00004: {
    labelCn: '花咲川女子学园 校门口',
    locationGroup: 'school',
    indoor: false,
    timeOfDay: 'evening',
    moodTags: ['nostalgic', 'warm'],
  },
  bg00017: {
    labelCn: '商店街',
    locationGroup: 'outdoor',
    indoor: false,
    timeOfDay: 'day',
    moodTags: ['bright', 'warm'],
  },
  bg00033: {
    labelCn: '录音棚',
    locationGroup: 'livehouse',
    indoor: true,
    timeOfDay: 'indoor',
    moodTags: ['energetic', 'calm'],
  },
  bg00055: {
    labelCn: '演艺经纪公司 会议室',
    locationGroup: 'commercial',
    indoor: true,
    timeOfDay: 'indoor',
    moodTags: ['calm'],
  },
  bg00064: {
    labelCn: '黑屏转场（慎选）',
    locationGroup: 'transition',
    indoor: true,
    timeOfDay: 'abstract',
    moodTags: ['calm'],
  },
  bg00065: {
    labelCn: '江户川乐器店',
    locationGroup: 'commercial',
    indoor: true,
    timeOfDay: 'indoor',
    moodTags: ['warm', 'calm'],
  },
  bg01000: {
    labelCn: 'LIVEHOUSE RiNG 外观正门',
    locationGroup: 'livehouse',
    indoor: false,
    timeOfDay: 'day',
    moodTags: ['bright', 'outdoor'],
  },
};

/** Core GBP numeric scenario BGMs (verified CN mood/usage labels from 144 official episodes). */
export const CORE_BGM_SEMANTICS: Readonly<Record<string, BgmSemanticMeta>> = {
  '00_muon': {
    labelCn: '静音/留白（戏剧停顿）',
    moodTags: ['calm', 'silence'],
    intensity: 1,
    exactFileName: '00_Muon.mp3',
  },
  '03_normal': {
    labelCn: '日常交谈（平稳）',
    moodTags: ['calm', 'daily'],
    intensity: 2,
    exactFileName: '03_Normal.mp3',
  },
  '04_nobiri': {
    labelCn: '悠闲日常（温暖轻快）',
    moodTags: ['calm', 'warm', 'daily'],
    intensity: 2,
    exactFileName: '04_Nobiri.mp3',
  },
  '05_sirious': {
    labelCn: '严肃/紧张对峙',
    moodTags: ['tense', 'serious'],
    intensity: 4,
    exactFileName: '05_Sirious.mp3',
  },
  '06_comedy_dotabata': {
    labelCn: '欢脱吵闹/搞笑追逐',
    moodTags: ['cheerful', 'comedy'],
    intensity: 4,
    exactFileName: '06_Comedy_Dotabata.mp3',
  },
  '07_comedy': {
    labelCn: '轻松搞笑',
    moodTags: ['cheerful', 'comedy'],
    intensity: 3,
    exactFileName: '07_Comedy.mp3',
  },
  '08_sad': {
    labelCn: '悲伤/低落/倾诉',
    moodTags: ['melancholy', 'sad'],
    intensity: 2,
    exactFileName: '08_Sad.mp3',
  },
  '09_ending': {
    labelCn: '温馨收尾/余韵',
    moodTags: ['warm', 'calm', 'inspirational'],
    intensity: 2,
    exactFileName: '09_Ending.mp3',
  },
  '12_odekake': {
    labelCn: '出门/逛街/轻快出行',
    moodTags: ['cheerful', 'bright'],
    intensity: 3,
    exactFileName: '12_Odekake.mp3',
  },
  '13_shittori': {
    labelCn: '静谧抒情/温柔倾诉',
    moodTags: ['warm', 'melancholy', 'calm'],
    intensity: 2,
    exactFileName: '13_Shittori.mp3',
  },
  '21_enjoy': {
    labelCn: '开心热闹/愉快相处',
    moodTags: ['cheerful', 'energetic'],
    intensity: 3,
    exactFileName: '21_Enjoy.mp3',
  },
  '23_beforelive': {
    labelCn: '演出前夕/期待紧张',
    moodTags: ['energetic', 'tense'],
    intensity: 4,
    exactFileName: '23_BeforeLive.mp3',
  },
  '29_normal_2': {
    labelCn: '现代日常（平稳对话）',
    moodTags: ['calm', 'daily'],
    intensity: 2,
    exactFileName: '29_Normal_2.mp3',
  },
  '44_evening': {
    labelCn: '黄昏/夕阳下的余韵',
    moodTags: ['warm', 'nostalgic', 'calm'],
    intensity: 2,
    exactFileName: '44_evening.mp3',
  },
  '45_serious_3': {
    labelCn: '现代严肃/心理张力',
    moodTags: ['tense', 'serious'],
    intensity: 4,
    exactFileName: '45_serious_3.mp3',
  },
  '49_comical': {
    labelCn: '俏皮诙谐/轻松吐槽',
    moodTags: ['cheerful', 'comedy'],
    intensity: 3,
    exactFileName: '49_comical.mp3',
  },
  '57_normal_3': {
    labelCn: '日常交谈（第3季/柔和）',
    moodTags: ['calm', 'daily', 'warm'],
    intensity: 2,
    exactFileName: '57_Normal_3.mp3',
  },
};

/** Common GBP SE descriptions (matched by `seName.toLowerCase()` when bundle-specific entry absent). */
export const COMMON_SE_SEMANTICS: Readonly<Record<string, SeSemanticMeta>> = {
  se_walk_normal: { descriptionCn: '普通脚步声', category: 'footsteps' },
  se_walk_fast: { descriptionCn: '急促脚步声', category: 'footsteps' },
  se_foot_run: { descriptionCn: '奔跑脚步声', category: 'footsteps' },
  se_foot_run_app: { descriptionCn: '跑近的脚步声', category: 'footsteps' },
  se_foot_walk_woman: { descriptionCn: '女生轻快脚步声', category: 'footsteps' },
  se_run_normal: { descriptionCn: '奔跑脚步声', category: 'footsteps' },
  se_door_open: { descriptionCn: '开门声', category: 'door' },
  se_door_c_open: { descriptionCn: '推门打开声', category: 'door' },
  se_door_close: { descriptionCn: '关门声', category: 'door' },
  se_door_c_close: { descriptionCn: '关门合上声', category: 'door' },
  se_door_bang: { descriptionCn: '砰地关门声', category: 'door' },
  se_door_knock: { descriptionCn: '敲门声', category: 'door' },
  se_door_slide_open: { descriptionCn: '拉开推拉门', category: 'door' },
  se_chime_school: { descriptionCn: '学校上下课铃声', category: 'school' },
  se_phone_call: { descriptionCn: '手机来电铃声', category: 'phone' },
  se_phone_vibrate: { descriptionCn: '手机震动声', category: 'phone' },
  se_mail_receive: { descriptionCn: '收到消息提示音', category: 'phone' },
  se_camera_shutter: { descriptionCn: '相机快门声', category: 'phone' },
  se_applause: { descriptionCn: '观众掌声', category: 'crowd' },
  se_audience_sml: { descriptionCn: '小规模观众哗然/骚动', category: 'crowd' },
  se_audience_big: { descriptionCn: '大规模观众欢呼声', category: 'crowd' },
  se_cheer: { descriptionCn: '人群欢呼声', category: 'crowd' },
  se_cheer_big: { descriptionCn: '热烈欢呼声', category: 'crowd' },
  se_rain: { descriptionCn: '持续雨声', category: 'ambient' },
  se_wind: { descriptionCn: '微风环境音', category: 'ambient' },
  se_guitar_hit: { descriptionCn: '吉他拨弦声', category: 'instrument' },
  se_guitar_chord: { descriptionCn: '吉他和弦扫弦', category: 'instrument' },
  se_drum_count: { descriptionCn: '鼓棒打拍子', category: 'instrument' },
  se_reminiscence: { descriptionCn: '回忆闪回音效', category: 'ui' },
  se_body_fall_01: { descriptionCn: '摔倒/撞倒声', category: 'footsteps' },
};

/**
 * Load mined semantic dictionaries from `src/host/assets/semantics/` (when
 * present) and merge with curated core GBP dictionaries.
 */
export async function loadDefaultCatalogSemantics(
  semanticsDir = path.resolve(process.cwd(), 'src', 'host', 'assets', 'semantics'),
): Promise<CatalogSemantics> {
  const [minedBg, minedBgm, minedSe] = await Promise.all([
    readJsonFile<Record<string, BackgroundSemanticMeta>>(
      path.join(semanticsDir, 'mined-backgrounds.json'),
    ).catch(() => null),
    readJsonFile<Record<string, BgmSemanticMeta>>(path.join(semanticsDir, 'mined-bgm.json')).catch(
      () => null,
    ),
    readJsonFile<Record<string, SeSemanticMeta>>(path.join(semanticsDir, 'mined-se.json')).catch(
      () => null,
    ),
  ]);

  const bgm: Record<string, BgmSemanticMeta> = {};
  for (const [k, v] of Object.entries(minedBgm ?? {})) {
    const inferredExact = v.exactFileName ?? (/[A-Z]/.test(k) ? `${k}.mp3` : undefined);
    const enriched: BgmSemanticMeta =
      inferredExact !== undefined ? { ...v, exactFileName: inferredExact } : v;
    bgm[k] = enriched;
    bgm[k.toLowerCase()] = { ...(bgm[k.toLowerCase()] ?? {}), ...enriched };
  }
  for (const [k, v] of Object.entries(CORE_BGM_SEMANTICS)) {
    const prev = bgm[k] ?? bgm[k.toLowerCase()];
    bgm[k] = {
      ...prev,
      ...v,
      exactFileName: prev?.exactFileName ?? v.exactFileName,
      moodTags: v.moodTags ?? prev?.moodTags,
      labelCn: v.labelCn ?? prev?.labelCn,
    };
  }

  const se: Record<string, SeSemanticMeta> = { ...COMMON_SE_SEMANTICS };
  for (const [k, v] of Object.entries(minedSe ?? {})) {
    const sePart = k.includes(':') ? k.split(':').slice(1).join(':') : k;
    const base = COMMON_SE_SEMANTICS[sePart.toLowerCase()];
    se[k] = {
      ...base,
      ...v,
      descriptionCn: v.descriptionCn ?? base?.descriptionCn,
      category: v.category ?? base?.category,
    };
  }

  const backgrounds: Record<string, BackgroundSemanticMeta> = { ...(minedBg ?? {}) };
  for (const [k, v] of Object.entries(CORE_BACKGROUND_SEMANTICS)) {
    backgrounds[k] = { ...(backgrounds[k] ?? {}), ...v };
  }

  return {
    backgrounds,
    bgm,
    se,
  };
}
