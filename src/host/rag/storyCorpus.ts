/**
 * Bandori cross-lingual entity lexicon & multi-source corpus chunkers.
 *
 * Strictly Bandori-domain (`'BDTH'`, never PJSK / OurNotes foreign data):
 * - Cross-lingual CN / JP / EN / nickname entity bridge for all 9 bands and
 *   45 canonical characters + Bandori locations/topics (`CiRCLE`, `RiNG`, …)
 * - Persona markdown (`personas/bandori/**\/*.md`) → `worldview_lore`
 * - Moegirl wiki text (`萌百/*.txt`, incl. `_乐队.txt`) → `worldview_lore`
 * - Official CN dialogue archive (`剧情/*.txt`) → `dialogue_voice`
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BAND_PROFILES, getBandProfile } from '../../common/bandori/bands.js';
import { CHARACTER_PROFILES, getCharacterProfile } from '../../common/bandori/characters.js';
import {
  isExcludedPersonaPath,
  parseMarkdownSections,
  stripPersonaBoilerplateForLore,
} from '../ai/personas.js';
import type { VectorChunk } from './vectorIndex.js';

export type RagSourceKind =
  'canon_story' | 'dialogue_voice' | 'worldview_lore' | 'directing_precedent';

export const RAG_SOURCE_KINDS: readonly RagSourceKind[] = [
  'canon_story',
  'dialogue_voice',
  'worldview_lore',
  'directing_precedent',
];

export function computeChunkHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Cross-lingual entity lexicon (all 9 bands + 45 characters + locations)
// ---------------------------------------------------------------------------

interface CharEntity {
  readonly id: number;
  readonly bandId: number;
  readonly token: string;
  readonly aliases: readonly string[];
  readonly jpBridge: readonly string[];
}

const EXTRA_CHAR_ALIASES: Readonly<Record<number, readonly string[]>> = {
  1: ['ksm', '香澄', 'かすみ'],
  2: ['おたえ', '多惠', 'たえ'],
  3: ['りみりん', '里美', 'りみ'],
  4: ['沙绫', '沙綾'],
  5: ['有咲', 'あーりさ', 'ありさ'],
  6: ['美竹兰', '美竹蘭'],
  7: ['摩卡', 'モカ'],
  8: ['绯玛丽', 'ひまり', 'ひーちゃん'],
  9: ['宇田川巴'],
  10: ['羽泽鸫', '羽沢つぐみ', 'つぐみ'],
  11: ['弦卷心', 'こころ', 'こころん'],
  12: ['濑田薰', '瀬田薫', 'かーくん'],
  13: ['北泽育美', '北沢はぐみ', 'はぐみ'],
  14: ['松原花音', 'かのん'],
  15: ['奥泽美咲', '奥沢美咲', '美咲', '米歇尔', 'ミッシェル'],
  16: ['丸山彩'],
  17: ['冰川日菜', '日菜'],
  18: ['白鹭千圣', '千圣', '千聖'],
  19: ['大和麻弥', '麻弥'],
  20: ['若宫伊芙', '伊芙', 'イヴ'],
  21: ['凑友希那', '友希那', 'ゆきな'],
  22: ['冰川纱夜', '纱夜', '紗夜'],
  23: ['今井莉莎', '莉莎', 'リサ'],
  24: ['宇田川亚子', '亚子', 'あこ'],
  25: ['白金燐子', '白金磷子', '燐子', 'りんこ'],
  26: ['仓田真白', '真白', 'ましろ'],
  27: ['桐谷透子', '透子', 'とうこ'],
  28: ['广町七深', '七深', 'ななみ'],
  29: ['二叶筑紫', '筑紫', 'つくし'],
  30: ['八潮瑠唯', '瑠唯', 'るい'],
  31: ['layer', 'レイヤ', '和奏瑞依', '瑞依'],
  32: ['lock', 'ロック', '朝日六花', '六花'],
  33: ['masking', 'マスキング', '佐藤益木', '益木'],
  34: ['pareo', 'パレオ', '鳰原令王那', '令王那'],
  35: ['chu²', 'chu2', 'チュチュ', '珠手知由', '知由'],
  36: ['高松灯', '高松燈', '小灯', 'ともり', 'ともりん', 'tomori'],
  37: ['千早爱音', '千早愛音', '爱音', '愛音', 'あのん', 'anon'],
  38: ['要乐奈', '要楽奈', '乐奈', '楽奈', 'らーな', 'rana'],
  39: ['长崎素世', '长崎爽世', '長崎そよ', '素世', '爽世', 'そよ', 'soyo'],
  40: ['椎名立希', '立希', 'りっきー', 'たき', 'taki'],
  337: ['三角初华', '三角初華', '三角初音', '初华', '初華', '初音', 'ういか', 'uika', 'doloris'],
  338: ['若叶睦', '若葉睦', '小睦', '睦头人', '墨提斯', 'モーティス', 'mortis', 'mutsumi'],
  339: ['八幡海铃', '八幡海鈴', '海铃', '海鈴', 'うみり', 'umiri', 'timoris'],
  340: ['祐天寺若麦', '若麦', '喵梦', 'にゃむち', 'にゃむ', 'nyamu', 'amoris'],
  341: ['丰川祥子', '豊川祥子', '祥子', '小祥', '白祥', '黑祥', 'さきこ', 'sakiko', 'oblivionis'],
};

const CHAR_ENTITIES: readonly CharEntity[] = CHARACTER_PROFILES.map((p) => {
  const cnNoSpace = p.name.cn.replace(/\s+/g, '');
  const jpNoSpace = p.name.jp.replace(/\s+/g, '');
  const aliases = new Set<string>([
    cnNoSpace.toLowerCase(),
    jpNoSpace.toLowerCase(),
    p.name.en.toLowerCase(),
    ...(EXTRA_CHAR_ALIASES[p.id] ?? []).map((a) => a.toLowerCase()),
  ]);
  const jpGiven = p.name.jp.trim().split(/\s+/).pop() ?? jpNoSpace;
  return {
    id: p.id,
    bandId: p.bandId,
    token: `char:${p.id}`,
    aliases: [...aliases].filter((a) => a.length >= 2),
    jpBridge: [jpNoSpace, jpGiven],
  };
});

interface BandEntity {
  readonly id: number;
  readonly token: string;
  readonly aliases: readonly string[];
  readonly jpBridge: string;
}

const EXTRA_BAND_ALIASES: Readonly<Record<number, readonly string[]>> = {
  1: ['popipa', 'ppp', "poppin'party", 'poppinparty', 'ポピパ'],
  2: ['afterglow', 'ag', 'アフグロ'],
  3: ['hhw', 'hello happy world', 'hellohappyworld', 'hello_happy_world', 'ハロハピ'],
  4: [
    'pasupare',
    'pastel palettes',
    'pastel*palettes',
    'pastel_palettes',
    'pastelpalettes',
    'パスパレ',
  ],
  5: ['roselia', 'r组', 'ロゼリア'],
  21: ['morfonica', 'm团', '蝶团', 'モニカ'],
  18: ['ras', 'raise a suilen', 'raise_a_suilen', 'raiseasuilen', 'ラス'],
  45: ['mygo', 'mygo!!!!!', '迷子', 'mygo_avemujica'],
  46: ['ave mujica', 'avemujica', '母鸡卡', 'mujica', 'crychic', 'mygo_avemujica'],
};

const BAND_ENTITIES: readonly BandEntity[] = BAND_PROFILES.map((b) => ({
  id: b.bandId,
  token: `band:${b.bandId}`,
  aliases: [
    ...new Set([
      b.name.en.toLowerCase(),
      b.name.cn.toLowerCase(),
      b.name.jp.toLowerCase(),
      ...(EXTRA_BAND_ALIASES[b.bandId] ?? []),
    ]),
  ],
  jpBridge: b.name.jp,
}));

const TOPIC_ENTITIES: readonly {
  readonly token: string;
  readonly aliases: readonly string[];
  readonly jpBridge: string;
}[] = [
  { token: 'loc:ring', aliases: ['ring', 'livehouse ring'], jpBridge: 'RiNG ライブハウス' },
  { token: 'loc:circle', aliases: ['circle', 'livehouse circle'], jpBridge: 'CiRCLE' },
  { token: 'loc:space', aliases: ['space', 'galaxy'], jpBridge: 'SPACE' },
  { token: 'loc:hazawa', aliases: ['羽泽咖啡店', '羽沢珈琲店', '咖啡店'], jpBridge: '羽沢珈琲店' },
  { token: 'loc:hanasakigawa', aliases: ['花咲川', '花咲川女子'], jpBridge: '花咲川女子学園' },
  { token: 'loc:haneoka', aliases: ['羽丘', '羽丘女子'], jpBridge: '羽丘女子学園' },
  { token: 'loc:tsukinomori', aliases: ['月之森', '月ノ森'], jpBridge: '月ノ森' },
  { token: 'loc:ryuseido', aliases: ['流星堂', '仓库', '地下室'], jpBridge: '流星堂' },
  {
    token: 'loc:yamabuki',
    aliases: ['山吹面包房', '面包房', 'やまぶきベーカリー'],
    jpBridge: 'やまぶきベーカリー',
  },
  {
    token: 'kw:rehearsal',
    aliases: ['排练', '合奏', '练习', '練習', 'スタジオ', 'リハ'],
    jpBridge: '練習 スタジオ',
  },
  {
    token: 'kw:live',
    aliases: ['演唱会', '演出', 'live', 'ライブ', '舞台', 'ステージ'],
    jpBridge: 'ライブ ステージ',
  },
  {
    token: 'kw:compose',
    aliases: ['作曲', '编曲', '写词', '作词', '歌词', '歌詞'],
    jpBridge: '作曲 歌詞',
  },
];

export interface CanonicalEntityMatch {
  readonly tokens: string[];
  readonly characterIds: number[];
  readonly bandIds: number[];
  readonly bridgeTerms: string[];
}

const ASCII_ALIAS_REGEX_CACHE = new Map<string, RegExp>();

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** CJK aliases use substring match; ASCII stage names/aliases require token boundaries. */
function containsAlias(lowerText: string, alias: string): boolean {
  if (alias === '') return false;
  if (!/^[ -~]+$/.test(alias)) return lowerText.includes(alias);
  let re = ASCII_ALIAS_REGEX_CACHE.get(alias);
  if (re === undefined) {
    const start = /^[a-z0-9]/.test(alias) ? '(?<![a-z0-9])' : '';
    const end = /[a-z0-9]$/.test(alias) ? '(?![a-z0-9])' : '';
    re = new RegExp(`${start}${escapeRegExp(alias)}${end}`);
    ASCII_ALIAS_REGEX_CACHE.set(alias, re);
  }
  return re.test(lowerText);
}

export function resolveCharacterIdsFromHint(hint: string): number[] {
  const lower = hint.toLowerCase();
  if (lower.trim() === '') return [];
  const ids: number[] = [];
  for (const ent of CHAR_ENTITIES) {
    if (ent.aliases.some((alias) => containsAlias(lower, alias))) ids.push(ent.id);
  }
  return ids;
}

export function resolveBandIdsFromHint(hint: string): number[] {
  const lower = hint.toLowerCase();
  if (lower.trim() === '') return [];
  const ids: number[] = [];
  for (const ent of BAND_ENTITIES) {
    if (ent.aliases.some((alias) => alias.length >= 2 && containsAlias(lower, alias)))
      ids.push(ent.id);
  }
  return ids;
}

export function extractCanonicalEntityTokens(text: string): CanonicalEntityMatch {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  const characterIds = new Set<number>();
  const bandIds = new Set<number>();
  const bridgeTerms = new Set<string>();

  for (const ent of CHAR_ENTITIES) {
    if (ent.aliases.some((alias) => containsAlias(lower, alias))) {
      tokens.add(ent.token);
      characterIds.add(ent.id);
      bandIds.add(ent.bandId);
      for (const term of ent.jpBridge) bridgeTerms.add(term);
    }
  }
  for (const band of BAND_ENTITIES) {
    if (band.aliases.some((alias) => alias.length >= 2 && containsAlias(lower, alias))) {
      tokens.add(band.token);
      bandIds.add(band.id);
      bridgeTerms.add(band.jpBridge);
    }
  }
  for (const topic of TOPIC_ENTITIES) {
    if (topic.aliases.some((alias) => containsAlias(lower, alias))) {
      tokens.add(topic.token);
      for (const part of topic.jpBridge.split(/\s+/)) {
        if (part !== '') bridgeTerms.add(part);
      }
    }
  }

  return {
    tokens: [...tokens],
    characterIds: [...characterIds],
    bandIds: [...bandIds],
    bridgeTerms: [...bridgeTerms],
  };
}

// ---------------------------------------------------------------------------
// Path inference (handles 邦邦/, personas/bandori/, 鸡狗/)
// ---------------------------------------------------------------------------

const FOLDER_TO_BAND_ID: Readonly<Record<string, number>> = {
  "poppin'party": 1,
  poppinparty: 1,
  afterglow: 2,
  hello_happy_world: 3,
  hellohappyworld: 3,
  pastel_palettes: 4,
  pastelpalettes: 4,
  roselia: 5,
  raise_a_suilen: 18,
  raiseasuilen: 18,
  morfonica: 21,
};

export function inferBandAndCharacterFromPath(filePath: string): {
  characterId?: number;
  bandId?: number;
  label: string;
} {
  const stem = path.basename(filePath, path.extname(filePath));
  const parts = filePath.split(/[\\/]+/).map((p) => p.toLowerCase());
  let bandId: number | undefined;
  for (const seg of parts) {
    const hit = FOLDER_TO_BAND_ID[seg];
    if (hit !== undefined) {
      bandId = hit;
      break;
    }
  }

  if (stem === '_乐队' || stem.startsWith('_')) {
    const bandLabel = bandId !== undefined ? (getBandProfile(bandId)?.name.en ?? stem) : stem;
    return { ...(bandId === undefined ? {} : { bandId }), label: bandLabel };
  }

  const charIds = resolveCharacterIdsFromHint(stem);
  const characterId = charIds[0];
  if (characterId !== undefined && bandId === undefined) {
    bandId = getCharacterProfile(characterId)?.bandId;
  }
  return {
    ...(characterId === undefined ? {} : { characterId }),
    ...(bandId === undefined ? {} : { bandId }),
    label: stem,
  };
}

// ---------------------------------------------------------------------------
// Shared text chunking helper
// ---------------------------------------------------------------------------

function splitLongText(text: string, maxChars: number, overlapChars = 80): string[] {
  const clean = text.trim();
  if (clean === '') return [];
  if (clean.length <= maxChars) return [clean];

  const blocks = clean.split(/\n{2,}|\n(?=[#■◆])/);
  const out: string[] = [];
  let buf = '';

  const flush = (): void => {
    const trimmed = buf.trim();
    if (trimmed !== '') out.push(trimmed);
    buf = '';
  };

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (block === '') continue;
    if (buf.length > 0 && buf.length + block.length + 1 <= maxChars) {
      buf = `${buf}\n${block}`;
      continue;
    }
    if (buf.length > 0) flush();
    if (block.length <= maxChars) {
      buf = block;
      continue;
    }
    // Hard slice by line or character boundary with small overlap
    let start = 0;
    while (start < block.length) {
      let end = Math.min(block.length, start + maxChars);
      if (end < block.length) {
        const breakAt = Math.max(
          block.lastIndexOf('\n', end),
          block.lastIndexOf('。', end),
          block.lastIndexOf('；', end),
        );
        if (breakAt > start + maxChars * 0.5) end = breakAt + 1;
      }
      out.push(block.slice(start, end).trim());
      if (end >= block.length) break;
      start = Math.max(start + 1, end - overlapChars);
    }
  }
  flush();
  return out.filter((c) => c.length >= 16);
}

// ---------------------------------------------------------------------------
// 1. Persona markdown -> `worldview_lore`
// ---------------------------------------------------------------------------

export interface LoreChunkOptions {
  readonly sourceFile: string;
  readonly characterId?: number;
  readonly bandId?: number;
  readonly label?: string;
  readonly maxChars?: number;
}

export function chunkPersonaMarkdown(markdown: string, options: LoreChunkOptions): VectorChunk[] {
  if (isExcludedPersonaPath(options.sourceFile)) return [];
  const inferred = inferBandAndCharacterFromPath(options.sourceFile);
  const characterId = options.characterId ?? inferred.characterId;
  const bandId =
    options.bandId ??
    inferred.bandId ??
    (characterId !== undefined ? getCharacterProfile(characterId)?.bandId : undefined);
  const label = options.label ?? inferred.label;
  const maxChars = Math.max(300, options.maxChars ?? 1050);

  const cleanedDoc = stripPersonaBoilerplateForLore(markdown);
  const { sections } = parseMarkdownSections(cleanedDoc);
  const bandName = bandId !== undefined ? (getBandProfile(bandId)?.name.en ?? '') : '';
  const header = [
    bandName !== '' ? `[band:${bandName}]` : '',
    `[lore:persona]`,
    label !== '' ? `[chars:${label}]` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const out: VectorChunk[] = [];
  let seq = 0;
  for (const section of sections) {
    if (section.body === '') continue;
    const pieces = splitLongText(`${section.title}\n${section.body}`, maxChars, 60);
    for (const piece of pieces) {
      const text = `${header}\n${piece}`;
      const chunkHash = computeChunkHash(text);
      out.push({
        id: `persona:${label}:${seq}`,
        text,
        metadata: {
          sourceKind: 'worldview_lore' satisfies RagSourceKind,
          kind: 'persona',
          loreSource: 'persona',
          scenarioId: `persona:${label}`,
          storyType: 'lore',
          region: 'cn',
          bandIds: bandId !== undefined ? [bandId] : [],
          characterIds: characterId !== undefined ? [characterId] : [],
          charLabels: label,
          section: section.title,
          sourceFile: options.sourceFile,
          chunkHash,
        },
      });
      seq += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Moegirl wiki text (`萌百/*.txt`) -> `worldview_lore`
// ---------------------------------------------------------------------------

const MOEGIRL_STOP_LINE_RE =
  /^(?:参考资料|注释与外部链接|外部链接|注释|查·论·编|\[?导航模板|相关条目|BanG Dream!企划)/;
const MOEGIRL_NAVBOX_LINE_RE = /(?:^|\s)\|\s*-\s+/;

export function chunkMoegirlLoreText(text: string, options: LoreChunkOptions): VectorChunk[] {
  if (isExcludedPersonaPath(options.sourceFile)) return [];
  const inferred = inferBandAndCharacterFromPath(options.sourceFile);
  const characterId = options.characterId ?? inferred.characterId;
  const bandId =
    options.bandId ??
    inferred.bandId ??
    (characterId !== undefined ? getCharacterProfile(characterId)?.bandId : undefined);
  const label = options.label ?? inferred.label;
  const maxChars = Math.max(300, options.maxChars ?? 1000);

  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const sepIdx = normalized.indexOf('========================================');
  const bodyStart = sepIdx >= 0 ? normalized.indexOf('\n', sepIdx) + 1 : 0;
  const bodyLines: string[] = [];
  for (const rawLine of normalized.slice(bodyStart).split('\n')) {
    const trimmed = rawLine.trim();
    if (MOEGIRL_STOP_LINE_RE.test(trimmed)) break;
    // Drop Moegirl navbox rows (lines ending with `| -`, inline `| - `, or doubled band headers).
    if (
      /\|\s*-\s*$/.test(trimmed) ||
      (trimmed.match(/\|\s*-\s+/g)?.length ?? 0) >= 2 ||
      (MOEGIRL_NAVBOX_LINE_RE.test(trimmed) && trimmed.length > 80) ||
      /^((?:Poppin'Party|Afterglow|Pastel\*Palettes|Roselia|Hello,?\s*Happy World!?|Morfonica|RAISE A SUILEN|MyGO!{0,5}|Ave Mujica))\1$/i.test(
        trimmed,
      )
    ) {
      continue;
    }
    if (trimmed === '') {
      if (bodyLines[bodyLines.length - 1] !== '') bodyLines.push('');
      continue;
    }
    bodyLines.push(trimmed);
  }
  const cleanBody = bodyLines.join('\n').trim();
  if (cleanBody.length < 40) return [];

  const bandName = bandId !== undefined ? (getBandProfile(bandId)?.name.en ?? '') : '';
  const header = [
    bandName !== '' ? `[band:${bandName}]` : '',
    '[lore:moegirl]',
    label !== '' ? `[subject:${label}]` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const pieces = splitLongText(cleanBody, maxChars, 100);
  return pieces.map((piece, idx) => {
    const fullText = `${header}\n${piece}`;
    return {
      id: `moegirl:${bandId ?? 0}:${label}:${idx}`,
      text: fullText,
      metadata: {
        sourceKind: 'worldview_lore' satisfies RagSourceKind,
        kind: 'lore',
        loreSource: 'moegirl',
        scenarioId: `moegirl:${bandId ?? 0}:${label}`,
        storyType: 'lore',
        region: 'cn',
        bandIds: bandId !== undefined ? [bandId] : [],
        characterIds: characterId !== undefined ? [characterId] : [],
        charLabels: characterId !== undefined ? label : '',
        sourceFile: options.sourceFile,
        chunkHash: computeChunkHash(fullText),
      },
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Character CN dialogue archive (`剧情/*.txt`) -> `dialogue_voice`
// ---------------------------------------------------------------------------

export interface DialogueArchiveChunkOptions extends LoreChunkOptions {
  readonly windowSize?: number;
  readonly stride?: number;
  readonly minChars?: number;
  readonly maxChunks?: number;
}

const ARCHIVE_CATEGORY_MAP: Readonly<Record<string, string>> = {
  主线剧情: 'main',
  乐队剧情: 'band',
  活动剧情: 'event',
  卡面剧情: 'card',
  区域对话: 'area',
  演出后对话: 'afterlive',
};

export function chunkDialogueArchiveText(
  text: string,
  options: DialogueArchiveChunkOptions,
): VectorChunk[] {
  if (isExcludedPersonaPath(options.sourceFile)) return [];
  const inferred = inferBandAndCharacterFromPath(options.sourceFile);
  const characterId = options.characterId ?? inferred.characterId;
  const bandId =
    options.bandId ??
    inferred.bandId ??
    (characterId !== undefined ? getCharacterProfile(characterId)?.bandId : undefined);
  const label = options.label ?? inferred.label;
  const windowSize = Math.max(3, Math.min(12, Math.round(options.windowSize ?? 7)));
  const stride = Math.max(1, Math.min(windowSize, Math.round(options.stride ?? windowSize)));
  const minChars = options.minChars ?? 18;
  const maxChunks = options.maxChunks ?? 1500;

  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const sepIdx = normalized.indexOf('=====');
  const content = sepIdx >= 0 ? normalized.slice(normalized.indexOf('\n', sepIdx) + 1) : normalized;

  const bandName = bandId !== undefined ? (getBandProfile(bandId)?.name.en ?? '') : '';
  const out: VectorChunk[] = [];

  let storyType = 'other';
  let scenarioTitle = '';
  let location = '';
  let buffer: string[] = [];

  const flushBuffer = (): void => {
    if (buffer.length === 0 || out.length >= maxChunks) {
      buffer = [];
      return;
    }
    const scenarioId = `archive:${characterId ?? 0}:${scenarioTitle || storyType}`;
    for (let start = 0; start < buffer.length && out.length < maxChunks; start += stride) {
      const slice = buffer.slice(start, start + windowSize);
      const joined = slice.join('\n').trim();
      if (joined.length < minChars) {
        if (start + windowSize >= buffer.length) break;
        continue;
      }
      const header = [
        bandName !== '' ? `[band:${bandName}]` : '',
        location !== '' ? `[loc:${location}]` : '',
        label !== '' ? `[chars:${label}]` : '',
        `[type:${storyType}]`,
        scenarioTitle !== '' ? `[ep:${scenarioTitle}]` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const fullText = `${header}\n${joined}`;
      out.push({
        id: `archive:${characterId ?? 0}:${out.length}`,
        text: fullText,
        metadata: {
          sourceKind: 'dialogue_voice' satisfies RagSourceKind,
          kind: 'dialogue_archive',
          scenarioId,
          storyType,
          region: 'cn',
          bandIds: bandId !== undefined ? [bandId] : [],
          characterIds: characterId !== undefined ? [characterId] : [],
          location,
          charLabels: label,
          sourceFile: options.sourceFile,
          lineCount: slice.length,
          chunkHash: computeChunkHash(fullText),
        },
      });
      if (start + windowSize >= buffer.length) break;
    }
    buffer = [];
  };

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    const cat = ARCHIVE_CATEGORY_MAP[line];
    if (cat !== undefined) {
      flushBuffer();
      storyType = cat;
      scenarioTitle = '';
      location = '';
      continue;
    }
    if (line.startsWith('■')) {
      flushBuffer();
      scenarioTitle = line.slice(1).trim().slice(0, 60);
      location = '';
      continue;
    }
    if (line.startsWith('◆')) {
      flushBuffer();
      scenarioTitle = line.slice(1).trim().slice(0, 60);
      continue;
    }
    if (/^【[^】]{1,40}】$/.test(line)) {
      const nextLoc = line.slice(1, -1).trim();
      if (!/^(?:乐队|活动|卡面|区域|演出)$/.test(nextLoc)) {
        location = nextLoc;
      }
      continue;
    }
    const cleaned = line
      .replace(/\{\{userName\}\}/g, '你')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (cleaned !== '') buffer.push(`${label}: ${cleaned}`);
  }
  flushBuffer();
  return out;
}
