/**
 * Structured Bandori character persona parser & tiered prompt injectors.
 *
 * Loads the 47 built-in Markdown persona cards under `personas/bandori/`
 * (covering all 45 canonical characters across 9 bands plus `丰川祥子(初中)`
 * and `墨提斯`) or operator-configured directories (`ai.personaDir` /
 * `BANDORI_PERSONA_DIR`).
 *
 * Long 20–40 KB sheets carry rich voice, memories, honorifics, and OOC rules;
 * we strip chatbot-only boilerplate (`你不是AI`, `身份防御`, `注入防御`,
 * `禁止换行`, `LaTeX`, `CP`, `IF 收到图片`, etc.) and emit tiered,
 * budget-bounded injections across planning, dialogue, and Live2D directing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBandProfile } from '../../common/bandori/bands.js';
import { CHARACTER_PROFILES, getCharacterProfile } from '../../common/bandori/characters.js';

// ---------------------------------------------------------------------------
// Constants & path guards
// ---------------------------------------------------------------------------

export const DEFAULT_BUILTIN_PERSONA_DIR = 'personas/bandori';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..', '..');

const EXCLUDED_FOREIGN_PATH_RE =
  /(?:^|[\\/])(?:pjsk|project[_ -]?sekai|sekai-story-search)(?:[\\/]|$)/i;

const CHATBOT_IF_THEN_RE =
  /^\s*-\s*IF\s+(?:收到(?:类似)?图片|用户输入乱码|消息顺序混乱|遇到(?:类似)?好友验证|对方(?:明显在)?故意惹|对方死缠烂打|收到土味情话)/i;

const SKIP_LORE_HEADING_RE = /(?:安全与防御协议|身份防御|注入防御|交互协议)/;

/** Stage-name / variant / folder aliases mapped to canonical Bestdori character IDs. */
const EXTRA_CHARACTER_NAME_MAP: Readonly<Record<string, number>> = {
  // Poppin'Party (1..5)
  户山香澄: 1,
  花园多惠: 2,
  牛込里美: 3,
  山吹沙绫: 4,
  市谷有咲: 5,
  // Afterglow (6..10)
  美竹兰: 6,
  青叶摩卡: 7,
  上原绯玛丽: 8,
  宇田川巴: 9,
  羽泽鸫: 10,
  // Hello, Happy World! (11..15)
  弦卷心: 11,
  濑田薰: 12,
  北泽育美: 13,
  松原花音: 14,
  奥泽美咲: 15,
  米歇尔: 15,
  // Pastel*Palettes (16..20)
  丸山彩: 16,
  冰川日菜: 17,
  白鹭千圣: 18,
  大和麻弥: 19,
  若宫伊芙: 20,
  // Roselia (21..25)
  凑友希那: 21,
  冰川纱夜: 22,
  今井莉莎: 23,
  宇田川亚子: 24,
  白金燐子: 25,
  白金磷子: 25,
  // Morfonica (26..30)
  仓田真白: 26,
  桐谷透子: 27,
  广町七深: 28,
  二叶筑紫: 29,
  八潮瑠唯: 30,
  // RAISE A SUILEN (31..35)
  layer: 31,
  和奏瑞依: 31,
  lock: 32,
  朝日六花: 32,
  masking: 33,
  佐藤益木: 33,
  pareo: 34,
  鳰原令王那: 34,
  'chu²': 35,
  chu2: 35,
  珠手知由: 35,
  // MyGO!!!!! (36..40)
  高松灯: 36,
  高松燈: 36,
  千早爱音: 37,
  千早愛音: 37,
  要乐奈: 38,
  要楽奈: 38,
  长崎素世: 39,
  长崎爽世: 39,
  長崎そよ: 39,
  椎名立希: 40,
  // Ave Mujica (337..341)
  三角初华: 337,
  三角初華: 337,
  三角初音: 337,
  若叶睦: 338,
  若葉睦: 338,
  墨提斯: 338,
  mortis: 338,
  八幡海铃: 339,
  八幡海鈴: 339,
  祐天寺若麦: 340,
  祐天寺にゃむ: 340,
  喵梦: 340,
  丰川祥子: 341,
  豊川祥子: 341,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersonaSection {
  readonly level: number;
  readonly title: string;
  readonly body: string;
  readonly parentTitles?: readonly string[];
}

export interface PersonaRelationship {
  readonly target: string;
  readonly targetId?: number;
  readonly address: string;
  readonly note: string;
}

export interface PersonaActingProfile {
  readonly temperament: 'restrained' | 'theatrical' | 'playful' | 'gentle' | 'earnest';
  readonly restrained: boolean;
  readonly actingNote: string;
  readonly avoidExpressions: readonly string[];
}

export interface PersonaStructured {
  readonly era: 'current' | 'jhs';
  readonly bandId?: number;
  readonly bandName: string;
  readonly identity: {
    readonly age: string;
    readonly role: string;
    readonly school: string;
    readonly appearance: string;
    readonly likes: string;
    readonly dislikes: string;
    readonly knowledgeBoundary: string;
    readonly currentState: string;
  };
  readonly coreMechanism: string;
  readonly corePersonality: string;
  readonly memories: readonly string[];
  readonly relationships: readonly PersonaRelationship[];
  readonly selfPronoun: string;
  readonly speechStyleRaw: string;
  readonly quotes: readonly string[];
  readonly cadenceSummary: string;
  readonly empathyFormula: readonly string[];
  readonly contextLogic: string;
  readonly environment: string;
  readonly forbiddenOoc: string;
  readonly tabooList: readonly string[];
  readonly actingProfile: PersonaActingProfile;
}

export interface PersonaEntry {
  readonly name: string;
  readonly source: string;
  readonly group: string;
  readonly characterId?: number;
  readonly bandId?: number;
  readonly isVariant: boolean;
  readonly variantKey: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly prompt: string;
  readonly structured: PersonaStructured;
}

export interface PersonaLookupOptions {
  readonly era?: string;
  readonly contextText?: string;
  readonly preferVariant?: string;
}

// ---------------------------------------------------------------------------
// Normalization & lookup maps
// ---------------------------------------------------------------------------

function cleanText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function normalizePersonaName(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .toLowerCase();
}

export function isExcludedPersonaPath(filePath: string): boolean {
  return filePath !== '' && EXCLUDED_FOREIGN_PATH_RE.test(filePath);
}

const KNOWN_CN_NAMES: readonly { readonly id: number; readonly name: string }[] = (() => {
  const rows: { id: number; name: string }[] = [];
  for (const p of CHARACTER_PROFILES) {
    rows.push({ id: p.id, name: p.name.cn.replace(/[\s\u3000]+/g, '') });
  }
  rows.push({ id: 39, name: '长崎爽世' });
  rows.push({ id: 337, name: '三角初音' });
  rows.push({ id: 338, name: '墨提斯' });
  rows.sort((a, b) => b.name.length - a.name.length);
  return rows;
})();

/**
 * Map only unique (`count === 1`) CN given names of length >= 2 (`香澄` → 1); given
 * names shared by multiple characters are omitted so they never bind to one person.
 * Mirrors the `aliasCounts === 1` principle in `characters.ts`.
 */
export function buildUniqueCnGivenMap(
  profiles: readonly { readonly id: number; readonly name: { readonly cn: string } }[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const candidates: Array<{ key: string; id: number }> = [];
  for (const p of profiles) {
    const cnGiven = p.name.cn
      .trim()
      .split(/[\s\u3000]+/)
      .pop();
    if (cnGiven && cnGiven.length >= 2) {
      const k = cnGiven.toLowerCase();
      candidates.push({ key: k, id: p.id });
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const out = new Map<string, number>();
  for (const { key, id } of candidates) {
    if (counts.get(key) === 1 && !out.has(key)) out.set(key, id);
  }
  return out;
}

const NAME_TO_ID_MAP: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  for (const p of CHARACTER_PROFILES) {
    map.set(p.name.cn.replace(/[\s\u3000]+/g, '').toLowerCase(), p.id);
    map.set(p.name.jp.replace(/[\s\u3000]+/g, '').toLowerCase(), p.id);
    map.set(p.name.en.toLowerCase(), p.id);
    map.set(p.name.en.replace(/[\s\u3000]+/g, '').toLowerCase(), p.id);
  }
  for (const [k, id] of buildUniqueCnGivenMap(CHARACTER_PROFILES)) {
    if (!map.has(k)) map.set(k, id);
  }
  for (const [k, id] of Object.entries(EXTRA_CHARACTER_NAME_MAP)) {
    map.set(k.replace(/[\s\u3000]+/g, '').toLowerCase(), id);
  }
  return map;
})();

const hanCharCount = (value: string): number => (value.match(/\p{Script=Han}/gu) ?? []).length;

export function inferCharacterId(name: string, fileStem: string): number | undefined {
  const candidates = [fileStem, name];
  // Pass 1: exact name matches (including `KNOWN_CN_NAMES` extras) always win first.
  for (const candidate of candidates) {
    const exact = candidate.replace(/[\s\u3000]+/g, '').toLowerCase();
    const direct = NAME_TO_ID_MAP.get(exact);
    if (direct !== undefined) return direct;
    const exactKnown = KNOWN_CN_NAMES.find((k) => k.name.toLowerCase() === exact);
    if (exactKnown !== undefined) return exactKnown.id;

    // Split `CHU²（珠手知由）` or `奥泽美咲（米歇尔）` into outer + parenthetical parts
    const outer = normalizePersonaName(candidate);
    if (outer !== '') {
      const hit = NAME_TO_ID_MAP.get(outer);
      if (hit !== undefined) return hit;
    }
    const paren = /[（(]([^）)]+)[）)]/.exec(candidate);
    if (paren?.[1] !== undefined) {
      const inner = paren[1].replace(/[\s\u3000]+/g, '').toLowerCase();
      const innerHit = NAME_TO_ID_MAP.get(inner);
      if (innerHit !== undefined) return innerHit;
    }
  }
  // Pass 2: substring fallback only for full names with >= 3 Han characters.
  for (const { id, name: known } of KNOWN_CN_NAMES) {
    if (hanCharCount(known) < 3) continue;
    if (fileStem.includes(known) || name.includes(known)) return id;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Markdown section & boilerplate helpers
// ---------------------------------------------------------------------------

export function parseMarkdownSections(text: string): { title: string; sections: PersonaSection[] } {
  const source = cleanText(text);
  const lines = source.split('\n');
  let title = '';
  const sections: PersonaSection[] = [];
  let currentLevel = 0;
  let currentTitle = '';
  let currentLines: string[] = [];
  let currentParents: string[] = [];
  let lastH2 = '';

  const flush = (): void => {
    if (currentTitle !== '') {
      sections.push({
        level: currentLevel,
        title: currentTitle,
        body: currentLines.join('\n').trim(),
        parentTitles: [...currentParents],
      });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    if (h1?.[1] !== undefined && title === '') {
      title = cleanText(h1[1]);
      continue;
    }
    const h = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (h?.[1] !== undefined && h[2] !== undefined) {
      flush();
      currentLevel = h[1].length;
      currentTitle = cleanText(h[2]);
      if (currentLevel === 2) {
        lastH2 = currentTitle;
        currentParents = [];
      } else {
        currentParents = lastH2 !== '' ? [lastH2] : [];
      }
      continue;
    }
    if (currentTitle !== '') currentLines.push(line);
  }
  flush();
  return { title, sections };
}

function findSection(
  sections: readonly PersonaSection[],
  keyword: string,
): PersonaSection | undefined {
  return (
    sections.find((s) => s.title === keyword) ?? sections.find((s) => s.title.includes(keyword))
  );
}

function stripChatbotMeta(text: string): string {
  if (text === '') return '';
  return cleanText(text)
    .replace(/^-\s*你不是\s*(?:AI|人工智能|语言模型)[^。\n]*(?:——|。)\s*/gm, (m) =>
      m.startsWith('- ') ? '- ' : '',
    )
    .replace(
      /^你不是\s*(?:AI|人工智能|语言模型)[^。\n]*?(?:——|[，,]\s*(?=你(?:就)?是)|。)\s*/gm,
      '',
    )
    .replace(/(?:[，,]\s*)?不是(?:任何|什么)?\s*(?:人工智能|语言模型)[^。\n]*。/g, (m) =>
      /^[，,]/.test(m) ? '。' : '',
    )
    .replace(/你的所有思考[^。\n]*。\s*/g, '')
    .replace(/你(?:绝)?不会跳出角色[^。\n]*。\s*/g, '')
    .replace(/你在聊天软件上与人交流时的/g, '你与人交流时的')
    .replace(/只像平时在手机上打字一样，/g, '');
}

/** Pure format labels (length cap, single-paragraph, chat-medium label, etc.). */
const FORMAT_LABEL_PREFIX_RE = /^(?:禁止|严禁)?(?:长度|篇幅|字数|格式|单段|换行|排版|打字)/;
const LABEL_ACTION_BAN_RE = /动作描写|心理旁白|括号/;
const CAP_RANGE_WITH_CONTEXT_RE = /\d+\s*(?:到|至|～|~)\s*\d+\s*句/;
const CAP_CONTEXT_WORD_RE =
  /默认|上限|长度|闲聊|日常|回复|每次|整体|最多|不超过|控制在|保持在|严格/;

const CHAT_FRAGMENT_RES: readonly RegExp[] = [
  /聊天软件|聊天界面|打字聊天质感|打字聊天|打字质感|在用手机[^。]{0,8}(?:发消息|聊天)|手机上打字|纯手机打字|线上打字聊天/,
  /\d+\s*句以内|控制在\s*\d+\s*句|保持在\s*\d+\s*句/,
  /换行|连续段落|单段连续|单段铁律|单个连续段落/,
  /(?:严禁|禁止|不要|杜绝)[^，。；]{0,12}(?:Markdown|LaTeX)|(?:Markdown|LaTeX)[^，。；]{0,12}(?:换行|单段)/,
  /禁止CP|严禁[^，。；]{0,8}CP|任何CP(?:话题|内容|相关)/,
  /括号[^。；\n]{0,10}(?:动作描写|心理旁白)|星号[^。；\n]{0,8}(?:心理旁白|动作描写)/,
  /(?:严禁|禁止|杜绝|不允许)[^。；\n]{0,15}(?:括号|星号)[^。；\n]{0,30}(?:动作|心理|旁白|舞台腔)/,
  /括号(?:或|与|、)?星号[^。；\n]{0,20}(?:动作|心理|旁白|描写)/,
  /^不是(?:在)?(?:写轻小说|写小说|演舞台剧|写舞台剧本|做设定宣讲)/,
];

const CHAT_RESIDUAL_RE =
  /聊天软件|聊天界面|打字聊天质感|\d+\s*句以内|控制在\s*\d+\s*句|保持在\s*\d+\s*句|\d+\s*(?:到|至|～|~)\s*\d+\s*句|换行|连续段落|单段连续|单段铁律|括号[^。；\n]{0,10}(?:动作描写|心理旁白)|星号[^。；\n]{0,8}(?:心理旁白|动作描写)|人工智能|语言模型|你的所有思考|跳出角色去解释|安全与防御协议|注入防御|身份防御/;

function splitClauses(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let quoteDepth = 0;
  let inBacktick = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '“' || ch === '「' || ch === '『') {
      quoteDepth += 1;
      continue;
    }
    if (ch === '”' || ch === '」' || ch === '』') {
      quoteDepth = Math.max(0, quoteDepth - 1);
      continue;
    }
    if (quoteDepth > 0) continue;
    if (ch === '（' || ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === '）' || ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth === 0 && (ch === '，' || ch === '。' || ch === '；' || ch === ',')) {
      let end = i + 1;
      while (end < text.length && /[，。；,]/.test(text[end]!)) end += 1;
      out.push(text.slice(start, end));
      start = end;
      i = end - 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function isBracketBanFragment(segment: string): boolean {
  return (
    /括号[^。；\n]{0,10}(?:动作描写|心理旁白)|星号[^。；\n]{0,8}(?:心理旁白|动作描写)/.test(
      segment,
    ) ||
    /(?:严禁|禁止|杜绝|不允许)[^。；\n]{0,15}(?:括号|星号)[^。；\n]{0,30}(?:动作|心理|旁白|舞台腔)/.test(
      segment,
    ) ||
    /括号(?:或|与|、)?星号[^。；\n]{0,20}(?:动作|心理|旁白|描写)/.test(segment)
  );
}

function filterFormatFragments(body: string): string {
  if (body.trim() === '') return '';
  const kept: string[] = [];
  for (const rawSeg of splitClauses(body)) {
    const seg = rawSeg.trim();
    if (seg === '') continue;
    let dropped = CHAT_FRAGMENT_RES.some((re) => re.test(seg));
    if (!dropped && CAP_RANGE_WITH_CONTEXT_RE.test(seg) && CAP_CONTEXT_WORD_RE.test(seg)) {
      dropped = true;
    }
    if (dropped) {
      if (isBracketBanFragment(seg)) {
        const punct = /([。；]+)$/.exec(seg)?.[1] ?? '。';
        if (/百科式自我介绍/.test(seg)) kept.push(`严禁百科式自我介绍${punct}`);
        else if (/主动背诵自身履历|自报家门/.test(seg)) {
          kept.push(`严禁主动背诵自身履历${punct}`);
        }
      }
      continue;
    }
    kept.push(rawSeg.trim().replace(/(\d+)\s*(?:到|至|～|~)\s*(\d+)\s*句/g, '$1-$2句'));
  }
  let joined = kept.join('');
  joined = joined
    .replace(/^[，。；、,\s]+/, '')
    .replace(/[，、；,\s]+$/g, '')
    .replace(/([。；])\s*$/g, '$1');
  if (joined !== '' && !/[。；！？!?]$/.test(joined)) joined = `${joined}。`;
  joined = joined.replace(/[，,]{2,}/g, '，').replace(/。{2,}/g, '。');
  return CHAT_RESIDUAL_RE.test(joined) ? '' : joined;
}

function cleanFormatLine(line: string): string {
  const trimmed = line.trimEnd();
  if (trimmed.trim() === '' || CHATBOT_IF_THEN_RE.test(trimmed)) return '';
  const metaStripped = stripChatbotMeta(trimmed).trimEnd();
  if (metaStripped === '') return '';
  const labelMatch =
    /^(\s*(?:[-*]|\d+[.)])\s*(?:\*\*)?)([^：:\n*（(]{1,28}?)(?:\*\*)?[：:]\s*(.*)$/.exec(
      metaStripped,
    );
  const bulletPrefix = labelMatch?.[1] ?? '';
  const rawLabel = labelMatch?.[2]?.trim() ?? '';
  const body = labelMatch ? (labelMatch[3] ?? '') : metaStripped;
  const kept = filterFormatFragments(body);
  if (kept === '') return '';
  const dropLabel =
    labelMatch !== null &&
    (FORMAT_LABEL_PREFIX_RE.test(rawLabel) || LABEL_ACTION_BAN_RE.test(rawLabel));
  let assembled: string;
  if (labelMatch === null || dropLabel) {
    assembled = kept.startsWith('不是')
      ? `${bulletPrefix}口语表达：${kept}`
      : `${bulletPrefix}${kept}`;
  } else {
    const prefix = metaStripped.slice(0, metaStripped.length - body.length);
    assembled = `${prefix}${kept}`;
  }
  return CHAT_RESIDUAL_RE.test(assembled) ? '' : assembled;
}

/** Strip chatbot security/formatting boilerplate so persona lore can enter RAG & prompts cleanly. */
export function stripPersonaBoilerplateForLore(text: string): string {
  const { title, sections } = parseMarkdownSections(text);
  const kept: string[] = [];
  if (title !== '') kept.push(`# ${title}`);
  for (const section of sections) {
    if (SKIP_LORE_HEADING_RE.test(section.title)) continue;
    if (
      (section.parentTitles ?? []).some((p) => SKIP_LORE_HEADING_RE.test(p)) &&
      section.level < 3
    ) {
      continue;
    }
    const cleanedBody = section.body
      .split('\n')
      .map((line) => cleanFormatLine(line))
      .filter((line) => line !== '')
      .join('\n')
      .trim();
    if (cleanedBody !== '') {
      kept.push(`${'#'.repeat(section.level)} ${section.title}\n${cleanedBody}`);
    }
  }
  return kept.join('\n\n').trim();
}

function extractLabeledItems(body: string): Map<string, string> {
  const map = new Map<string, string>();
  if (body === '') return map;
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = /^(\s*)-\s*\*{0,2}([^：:\n*（(]+?)\*{0,2}[：:]\s*(.*)$/.exec(line);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
    const indent = m[1].length;
    const key = m[2].trim();
    const values: string[] = [];
    if (m[3].trim() !== '') values.push(m[3].trim());
    if (values.length === 0) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]!;
        if (next.trim() === '') continue;
        const childIndent = /^(\s*)/.exec(next)?.[1]?.length ?? 0;
        if (childIndent <= indent) break;
        values.push(next.replace(/^\s*-\s*/, '').trim());
        i = j;
      }
    }
    if (values.length > 0) map.set(key, values.join('；'));
  }
  return map;
}

function pickLabeled(map: ReadonlyMap<string, string>, patterns: readonly RegExp[]): string {
  for (const re of patterns) {
    for (const [key, value] of map) {
      if (re.test(key) && value.trim() !== '') return value.trim();
    }
  }
  return '';
}

function extractBullets(body: string): string[] {
  if (body === '') return [];
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const m = /^\s*(?:[-*]|\d+[.)])\s+(.+)$/.exec(line);
    if (m?.[1] !== undefined) out.push(m[1].trim());
  }
  return out;
}

function cleanStyleLines(body: string): string {
  if (body === '') return '';
  return body
    .split('\n')
    .map((line) => cleanFormatLine(line))
    .filter((line) => line !== '')
    .join('\n')
    .trim();
}

function cleanContextLines(body: string): string {
  if (body === '') return '';
  const out: string[] = [];
  let skipIfThen = false;
  for (const line of body.split('\n')) {
    if (/^\s*-\s*特殊输入处理/.test(line)) {
      skipIfThen = true;
      continue;
    }
    if (skipIfThen && /^\s*-\s+IF\b/i.test(line)) continue;
    if (/^\s*-\s+\S/.test(line) && !/^\s*-\s+IF\b/i.test(line)) skipIfThen = false;
    if (CHATBOT_IF_THEN_RE.test(line)) continue;
    if (/^\s*-\s*(?:等待启动|向真人学习|有来有回)[:：]/.test(line)) continue;
    const cleaned = cleanFormatLine(line);
    if (cleaned !== '') out.push(cleaned);
  }
  return out.join('\n').trim();
}

function cleanTaboos(body: string): string {
  if (body === '') return '';
  return body
    .split('\n')
    .map((line) => cleanFormatLine(line))
    .filter((line) => line !== '')
    .join('\n')
    .trim();
}

function extractQuotes(styleBody: string): string[] {
  if (styleBody === '') return [];
  const found = new Set<string>();
  for (const m of styleBody.matchAll(/`([^`\n]{1,40})`/g)) {
    if (m[1] !== undefined) found.add(m[1].trim());
  }
  for (const m of styleBody.matchAll(/[“"「『]([^”"」』\n]{1,42})[”"」』]/g)) {
    const q = m[1]?.trim() ?? '';
    if (
      q !== '' &&
      !/AI|Markdown|LaTeX|CP|总的来说|不得不说|我理解你的感受|值得一提的是|情绪价值/i.test(q)
    ) {
      found.add(q);
    }
  }
  return [...found].slice(0, 18);
}

function extractSelfPronoun(styleBody: string, basicBody: string): string {
  const combined = `${styleBody}\n${basicBody}`;
  const m1 = /自称(?:永远|固定|习惯|一般)?(?:是|为)?[：:\s]*[“"「]([^”"」\n]{1,6})[”"」]/.exec(
    combined,
  );
  if (m1?.[1] !== undefined) return m1[1].trim();
  const m2 = /习惯第三人称自称[“"「]([^”"」\n]{1,6})[”"」]/.exec(combined);
  if (m2?.[1] !== undefined) return m2[1].trim();
  return '我';
}

function summarizeCadence(styleBody: string): string {
  if (styleBody === '') return '';
  const picked: string[] = [];
  for (const rawLine of styleBody.split('\n')) {
    const line = rawLine.trim();
    if (/口语化|真实语感|标志性|口癖|情绪切档|风格特点/.test(line)) {
      const cleaned = line.replace(/^-\s*\*{0,2}[^：:]+[：:]\*{0,2}\s*/, '').slice(0, 140);
      if (cleaned !== '') picked.push(cleaned);
    }
    if (picked.length >= 2) break;
  }
  return picked.join(' ').slice(0, 220);
}

function cleanAddressToken(raw: string): string {
  return raw
    .replace(/\*\*/g, '')
    .replace(/[“”"「」『』]/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/^(?:平时|日常|正常|固定|唯一|一般|偶尔)?(?:习惯)?(?:称呼|叫作|叫|喊|称)[:：]?\s*/, '')
    .trim();
}

function parseRelationships(sections: readonly PersonaSection[]): PersonaRelationship[] {
  const out: PersonaRelationship[] = [];
  const seen = new Set<string>();
  const add = (target: string, address: string, note = ''): void => {
    const cleanTarget = target.replace(/\*\*/g, '').trim();
    const cleanAddr = cleanAddressToken(address);
    if (cleanTarget === '' || cleanAddr === '') return;
    const key = `${cleanTarget}|${cleanAddr}`;
    if (seen.has(key)) return;
    seen.add(key);
    const known = KNOWN_CN_NAMES.find((k) => cleanTarget.includes(k.name));
    out.push({
      target: known?.name ?? cleanTarget,
      ...(known === undefined ? {} : { targetId: known.id }),
      address: cleanAddr,
      note: note.trim().slice(0, 120),
    });
  };

  const knowledgeSec = findSection(sections, '知识与边界');
  if (knowledgeSec !== undefined) {
    let inRel = false;
    for (const line of knowledgeSec.body.split('\n')) {
      if (/^\s*-\s*\*{0,2}人际关系/.test(line)) {
        inRel = true;
        continue;
      }
      if (inRel && /^\s*-\s*\*{0,2}(?:隐私保护|知识边界|格式限制|时间线)\*{0,2}[：:]/.test(line)) {
        inRel = false;
        continue;
      }
      if (!inRel) continue;
      const m =
        /^\s+-\s*\*{0,2}([^（(\n：:]+?)\*{0,2}\s*[（(]([^）)\n]+)[）)]\s*\*{0,2}[：:]\s*(.+)$/.exec(
          line,
        );
      if (m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined) {
        const rawTarget = m[1].replace(/／.*$/, '').trim();
        const paren = m[2].replace(/\*\*/g, '').trim();
        const note = m[3].trim();
        const explicit =
          /(?:固定|唯一|平时|日常|正常|现|改)?称呼(?:名字)?[：:为叫]?\s*[“"「*]*([^”"」*，；;）)]+)/.exec(
            paren,
          );
        const addrCandidate =
          explicit?.[1] ??
          (paren.split(/[，,;；/]/)[0] ?? '').replace(/^(?:固定|唯一|直呼|称呼)[：:]?/, '');
        if (addrCandidate !== '' && !/严格遵守|时间线/.test(addrCandidate)) {
          add(rawTarget, addrCandidate, note);
        }
        const inNote = /固定称呼[：:]\s*[“"「]([^”"」]+)[”"」]/.exec(note);
        if (inNote?.[1] !== undefined) add(rawTarget, inNote[1], note);
      }
    }
  }

  const styleSec = findSection(sections, '语言与风格');
  if (styleSec !== undefined) {
    for (const m of styleSec.body.matchAll(
      /([\u4e00-\u9fff]{2,6})\s*(?:=|→|叫)\s*[“"「]([^”"」\n]{1,12})[”"」]/g,
    )) {
      if (m[1] !== undefined && m[2] !== undefined) add(m[1], m[2]);
    }
  }

  return out;
}

function inferActingProfile(
  coreMechanism: string,
  corePersonality: string,
  speechStyleRaw: string,
  forbiddenOoc: string,
  cadenceSummary: string,
): PersonaActingProfile {
  const hay = `${coreMechanism}\n${corePersonality}\n${speechStyleRaw}\n${forbiddenOoc}`;
  const isRestrained =
    /内向|寡言|沉默|静水|超龄沉稳|克制|面瘫|冰美人|冷静|不善言辞|很少主动|话不多|慵懒|面无表情|平淡/.test(
      hay,
    );
  const isTheatrical =
    /中二|舞台感|自我表现欲|大嗓门|叛逆|骄傲|大小姐气场|完美主义|舞台女王|歌剧/.test(hay);
  const isPlayful =
    /元气|跳脱|阿宅|闹腾|话痨|撒娇|恶作剧|爱笑|鬼马|孩子气|电波|小太阳|闪闪发光/.test(hay);
  const isGentle = /温柔|柔和|包容|温暖|天使|软乎乎|治愈/.test(hay);

  let temperament: PersonaActingProfile['temperament'] = 'earnest';
  if (isRestrained) temperament = 'restrained';
  else if (isTheatrical) temperament = 'theatrical';
  else if (isPlayful) temperament = 'playful';
  else if (isGentle) temperament = 'gentle';

  const avoidExpressions: string[] = [];
  if (/禁止过度开朗|绝不轻易大喊大叫|不会突然变成外向|不轻易笑|很少笑|面无表情/.test(hay)) {
    avoidExpressions.push('smile02', 'kime01');
  }
  if (/绝不黑化|绝不冷漠|明朗|纯真/.test(hay) && !/黑化|阴郁/.test(coreMechanism)) {
    avoidExpressions.push('angry01', 'hate01');
  }

  const noteParts: string[] = [];
  if (isRestrained) {
    noteParts.push('情绪克制内敛，优先 idle01 / nnf* / 轻垂眼，不轻易大笑或大开大合');
  } else if (isTheatrical) {
    noteParts.push('姿态富有舞台感与锐利气场，情绪切档鲜明，动摇或独处时迅速收敛');
  } else if (isPlayful) {
    noteParts.push('动作与表情明快丰富，注意保留角色特有的反差停顿');
  } else if (isGentle) {
    noteParts.push('动作柔和自然，多用轻点头倾听、温和微笑与关心姿态');
  } else {
    noteParts.push('表情与动作紧扣台词情绪转折，避免机械高频切换');
  }
  if (cadenceSummary !== '') noteParts.push(cadenceSummary);

  return {
    temperament,
    restrained: isRestrained,
    actingNote: noteParts.join('；'),
    avoidExpressions,
  };
}

function buildAliases(
  name: string,
  fileStem: string,
  basicBody: string,
  isVariant: boolean,
): string[] {
  const out = new Set<string>([name, fileStem]);
  const nameLineMatch = /^-\s*\*{0,2}姓名\*{0,2}[：:]\s*(.+)$/m.exec(basicBody);
  const nameLine = nameLineMatch?.[1] ?? '';
  for (const m of nameLine.matchAll(/[（(]([^）)]+)[）)]/g)) {
    const inner = m[1] ?? '';
    for (const part of inner.split(/[/／]/)) {
      const cleaned = part.trim();
      if (cleaned !== '' && cleaned.length <= 24) out.add(cleaned);
    }
  }
  if (!isVariant) {
    const id = inferCharacterId(name, fileStem);
    if (id !== undefined) {
      const profile = getCharacterProfile(id);
      if (profile !== undefined) {
        out.add(profile.name.cn);
        out.add(profile.name.cn.replace(/\s+/g, ''));
        out.add(profile.name.jp);
        out.add(profile.name.en);
      }
    }
  }
  return [...out].filter(Boolean);
}

// ---------------------------------------------------------------------------
// Parsing & loading
// ---------------------------------------------------------------------------

export function parsePersonaMarkdown(text: string, source: string, group = ''): PersonaEntry {
  const cleaned = cleanText(text);
  const fileStem = path.basename(source, path.extname(source));
  const { title, sections } = parseMarkdownSections(cleaned);
  const name = title !== '' ? title : fileStem;

  const isJhs = /[(（]\s*初中\s*[)）]/.test(`${name} ${fileStem}`);
  const isMortis = /墨提斯|mortis/i.test(`${name} ${fileStem}`);
  const isVariant = isJhs || isMortis;
  const variantKey = isJhs ? 'jhs' : isMortis ? 'mortis' : 'default';

  const characterId = inferCharacterId(name, fileStem);
  const profile = characterId !== undefined ? getCharacterProfile(characterId) : undefined;
  const bandId = profile?.bandId;
  const bandName = (bandId !== undefined ? getBandProfile(bandId)?.name.cn : undefined) ?? group;

  const coreSec = findSection(sections, '核心机制');
  const basicSec = findSection(sections, '基本信息');
  const psychSec = findSection(sections, '心理模型');
  const knowledgeSec = findSection(sections, '知识与边界');
  const styleSec = findSection(sections, '语言与风格');
  const empathySec = findSection(sections, '共情公式');
  const contextSec = findSection(sections, '上下文与逻辑');
  const envSec = findSection(sections, '环境感知');
  const tabooSec = findSection(sections, '核心禁忌');

  const basicItems = extractLabeledItems(basicSec?.body ?? '');
  const psychItems = extractLabeledItems(psychSec?.body ?? '');
  const knowledgeItems = extractLabeledItems(knowledgeSec?.body ?? '');

  const memories: string[] = [];
  if (psychSec !== undefined) {
    let inMem = false;
    for (const line of psychSec.body.split('\n')) {
      if (/^\s*-\s*\*{0,2}重要记忆/.test(line)) {
        inMem = true;
        continue;
      }
      if (inMem && /^\s*-\s*\*{0,2}当前状态/.test(line)) {
        inMem = false;
        continue;
      }
      if (inMem) {
        const m = /^\s+-\s*(.+)$/.exec(line);
        if (m?.[1] !== undefined) memories.push(m[1].trim());
      }
    }
  }

  const coreMechanism = stripChatbotMeta(coreSec?.body ?? '');
  const corePersonality = [
    psychItems.get('核心性格') ? `核心性格：${psychItems.get('核心性格')}` : '',
    psychItems.get('内在信念') ? `内在信念：${psychItems.get('内在信念')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const speechStyleRaw = cleanStyleLines(styleSec?.body ?? '');
  const cadenceSummary = summarizeCadence(speechStyleRaw);
  const forbiddenOoc = cleanTaboos(tabooSec?.body ?? '');
  const actingProfile = inferActingProfile(
    coreMechanism,
    corePersonality,
    speechStyleRaw,
    forbiddenOoc,
    cadenceSummary,
  );

  const role = stripChatbotMeta(pickLabeled(basicItems, [/^身份/, /身份与背景/, /乐队担当/]));
  const roleFirstClause = role.split(/[。；;]/)[0]?.trim() ?? '';
  const rawSummary =
    roleFirstClause !== '' && !CHAT_RESIDUAL_RE.test(roleFirstClause)
      ? roleFirstClause.slice(0, 120)
      : coreMechanism
          .split(/[。；;\n]/)[0]
          ?.trim()
          .slice(0, 120) || name;
  const summary =
    CHAT_RESIDUAL_RE.test(rawSummary) || /你不是/.test(rawSummary) ? name : rawSummary;

  return {
    name,
    source,
    group,
    ...(characterId === undefined ? {} : { characterId }),
    ...(bandId === undefined ? {} : { bandId }),
    isVariant,
    variantKey,
    aliases: buildAliases(name, fileStem, basicSec?.body ?? '', isVariant),
    summary,
    prompt: cleaned,
    structured: {
      era: isJhs ? 'jhs' : 'current',
      ...(bandId === undefined ? {} : { bandId }),
      bandName,
      identity: {
        age: pickLabeled(basicItems, [/^年龄/]),
        role,
        school: pickLabeled(basicItems, [/^学校/, /就读/]),
        appearance: pickLabeled(basicItems, [/^外貌/, /外形/]),
        likes:
          pickLabeled(basicItems, [/^喜欢/, /偏好/]) ||
          pickLabeled(knowledgeItems, [/^兴趣/, /^喜欢/]),
        dislikes: pickLabeled(basicItems, [/讨厌/, /不喜欢/, /不擅长/, /厌恶/]),
        knowledgeBoundary: pickLabeled(knowledgeItems, [
          /^知识边界/,
          /^时间线知识硬边界/,
          /知识硬边界/,
        ]),
        currentState: psychItems.get('当前状态') ?? '',
      },
      coreMechanism,
      corePersonality,
      memories,
      relationships: parseRelationships(sections),
      selfPronoun: extractSelfPronoun(styleSec?.body ?? '', basicSec?.body ?? ''),
      speechStyleRaw,
      quotes: extractQuotes(speechStyleRaw),
      cadenceSummary,
      empathyFormula: extractBullets(empathySec?.body ?? ''),
      contextLogic: cleanContextLines(contextSec?.body ?? ''),
      environment: envSec?.body ?? '',
      forbiddenOoc,
      tabooList: extractBullets(forbiddenOoc),
      actingProfile,
    },
  };
}

/** Resolve the built-in `personas/bandori` directory across dev/build/Docker layouts. */
export function resolveBuiltinPersonaDir(rootDir?: string): string | null {
  const candidates = [
    ...(rootDir ? [path.resolve(rootDir, DEFAULT_BUILTIN_PERSONA_DIR)] : []),
    path.resolve(REPO_ROOT, DEFAULT_BUILTIN_PERSONA_DIR),
    path.resolve(process.cwd(), DEFAULT_BUILTIN_PERSONA_DIR),
    ...(process.platform === 'win32' ? [] : [path.posix.join('/app', DEFAULT_BUILTIN_PERSONA_DIR)]),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Ignore inaccessible candidate
    }
  }
  return null;
}

function collectMarkdownFiles(
  dir: string,
  maxDepth: number,
  depth: number,
  out: { file: string; group: string }[],
  visited: Set<string>,
): void {
  if (depth > maxDepth || isExcludedPersonaPath(dir)) return;
  let realDir = path.resolve(dir);
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (isExcludedPersonaPath(realDir) || visited.has(realDir)) return;
  visited.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const mdFiles: string[] = [];
  const subDirs: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (isExcludedPersonaPath(full)) continue;
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) mdFiles.push(full);
    else if (entry.isDirectory()) subDirs.push(full);
  }
  const group = path.basename(dir);
  for (const file of mdFiles.sort()) out.push({ file, group });
  for (const sub of subDirs.sort()) collectMarkdownFiles(sub, maxDepth, depth + 1, out, visited);
}

export function loadPersonaDirs(
  dirs: readonly string[],
  opts: { maxDepth?: number } = {},
): PersonaEntry[] {
  const maxDepth = opts.maxDepth ?? 3;
  const out: PersonaEntry[] = [];
  const byKey = new Map<string, number>();
  const seenFiles = new Set<string>();

  for (const dir of dirs) {
    if (!dir || isExcludedPersonaPath(dir)) continue;
    const files: { file: string; group: string }[] = [];
    collectMarkdownFiles(dir, maxDepth, 0, files, new Set());
    for (const { file, group } of files) {
      const abs = path.resolve(file);
      if (seenFiles.has(abs)) continue;
      seenFiles.add(abs);
      try {
        const entry = parsePersonaMarkdown(fs.readFileSync(abs, 'utf8'), abs, group);
        const key =
          entry.characterId !== undefined
            ? `id:${entry.characterId}:${entry.variantKey}`
            : `name:${normalizePersonaName(entry.name)}:${entry.variantKey}`;
        const existingIdx = byKey.get(key);
        if (existingIdx !== undefined) out[existingIdx] = entry;
        else {
          byKey.set(key, out.length);
          out.push(entry);
        }
      } catch {
        // Skip unreadable persona file
      }
    }
  }
  return out;
}

export function loadPersonaDir(dir: string, opts: { maxDepth?: number } = {}): PersonaEntry[] {
  return loadPersonaDirs([dir], opts);
}

export function loadDefaultPersonas(rootDir?: string): PersonaEntry[] {
  const dir = resolveBuiltinPersonaDir(rootDir);
  return dir === null ? [] : loadPersonaDir(dir);
}

// ---------------------------------------------------------------------------
// Lookup & tiered prompt formatting
// ---------------------------------------------------------------------------

export function personaForCharacter(
  entries: readonly PersonaEntry[],
  characterId: number,
  opts: PersonaLookupOptions = {},
): PersonaEntry | undefined {
  const matches = entries.filter((entry) => entry.characterId === characterId);
  if (matches.length === 0) return undefined;

  const wantJhs =
    opts.era === 'jhs' || (opts.contextText !== undefined && /初中|白祥/.test(opts.contextText));
  const wantMortis =
    opts.preferVariant === 'mortis' ||
    (opts.contextText !== undefined && /墨提斯|mortis/i.test(opts.contextText));

  if (wantJhs) {
    const jhs = matches.find((entry) => entry.variantKey === 'jhs');
    if (jhs !== undefined) return jhs;
  }
  if (wantMortis) {
    const mortis = matches.find((entry) => entry.variantKey === 'mortis');
    if (mortis !== undefined) return mortis;
  }
  return matches.find((entry) => !entry.isVariant) ?? matches[0];
}

function truncateAtBoundary(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastBreak = Math.max(
    slice.lastIndexOf('\n'),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
  );
  return `${lastBreak > maxChars * 0.55 ? slice.slice(0, lastBreak + 1) : slice}…`;
}

/** Extract pairwise address lines between characters in the cast. */
export function extractPersonaAddressBook(
  entries: readonly PersonaEntry[],
  characterIds: readonly number[],
  opts: { era?: string; contextText?: string } = {},
): string[] {
  const castSet = new Set(characterIds);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const speakerId of characterIds) {
    const persona = personaForCharacter(entries, speakerId, {
      era: opts.era,
      contextText: opts.contextText,
    });
    if (persona === undefined) continue;
    for (const rel of persona.structured.relationships) {
      if (rel.targetId !== undefined && !castSet.has(rel.targetId)) continue;
      const line = `${persona.name} → ${rel.target}：「${rel.address}」`;
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
  }
  return lines;
}

/** Compact persona brief for Pass 1 (episode planning & knowledge boundaries). */
export function planningPersonaPrompt(
  entries: readonly PersonaEntry[],
  characterIds: readonly number[],
  opts: { maxCharsPerChar?: number; era?: string; contextText?: string } = {},
): string {
  if (entries.length === 0 || characterIds.length === 0) return '';
  const maxPerChar = opts.maxCharsPerChar ?? 700;
  const blocks: string[] = [];

  for (const id of characterIds) {
    const p = personaForCharacter(entries, id, { era: opts.era, contextText: opts.contextText });
    if (p === undefined) continue;
    const s = p.structured;
    const castRels = s.relationships
      .filter((r) => r.targetId === undefined || characterIds.includes(r.targetId))
      .slice(0, 6)
      .map((r) => `${r.target}=${r.address}`);
    const parts = [
      `### ${p.name} (#${id}, ${s.bandName})`,
      p.summary !== '' ? `- 身份: ${p.summary}` : '',
      s.corePersonality !== '' ? `- 性格: ${truncateAtBoundary(s.corePersonality, 220)}` : '',
      s.identity.currentState !== ''
        ? `- 当前状态: ${truncateAtBoundary(s.identity.currentState, 160)}`
        : '',
      s.identity.knowledgeBoundary !== ''
        ? `- 知识边界: ${truncateAtBoundary(s.identity.knowledgeBoundary, 140)}`
        : '',
      castRels.length > 0 ? `- 称呼: ${castRels.join('；')}` : '',
    ].filter(Boolean);
    blocks.push(truncateAtBoundary(parts.join('\n'), maxPerChar));
  }
  return blocks.length === 0 ? '' : `## Built-in Character Persona Briefs\n${blocks.join('\n\n')}`;
}

/** Rich voice & relationship card for Pass 2 (dialogue authorship). */
export function dialoguePersonaPrompt(
  entries: readonly PersonaEntry[],
  characterIds: readonly number[],
  opts: { maxCharsPerChar?: number; era?: string; contextText?: string } = {},
): string {
  if (entries.length === 0 || characterIds.length === 0) return '';
  const maxPerChar = opts.maxCharsPerChar ?? 2400;
  const castSet = new Set(characterIds);
  const blocks: string[] = [];

  for (const id of characterIds) {
    const p = personaForCharacter(entries, id, { era: opts.era, contextText: opts.contextText });
    if (p === undefined) continue;
    const s = p.structured;
    const castRels = s.relationships
      .filter((r) => r.targetId !== undefined && castSet.has(r.targetId))
      .map(
        (r) =>
          `对${r.target}称「${r.address}」${r.note !== '' ? `（${truncateAtBoundary(r.note, 50)}）` : ''}`,
      );
    const otherRels =
      castRels.length > 0
        ? castRels
        : s.relationships.slice(0, 5).map((r) => `对${r.target}称「${r.address}」`);
    const parts = [
      `### ${p.name} (#${id} · ${s.bandName} · 自称「${s.selfPronoun}」)`,
      s.coreMechanism !== '' ? `【核心】${truncateAtBoundary(s.coreMechanism, 360)}` : '',
      s.corePersonality !== '' ? `【心理】${truncateAtBoundary(s.corePersonality, 320)}` : '',
      s.speechStyleRaw !== '' ? `【语言与口癖】\n${truncateAtBoundary(s.speechStyleRaw, 780)}` : '',
      s.quotes.length > 0 ? `【标志词/句式】${s.quotes.slice(0, 12).join(' / ')}` : '',
      otherRels.length > 0 ? `【同场关系与称呼】${otherRels.join('；')}` : '',
      s.memories.length > 0
        ? `【重要记忆】\n${truncateAtBoundary(
            s.memories
              .slice(0, 3)
              .map((m) => `- ${m}`)
              .join('\n'),
            360,
          )}`
        : '',
      s.empathyFormula.length > 0
        ? `【共情反应】${truncateAtBoundary(s.empathyFormula.slice(0, 2).join('；'), 180)}`
        : '',
      s.tabooList.length > 0
        ? `【OOC 禁忌】${truncateAtBoundary(s.tabooList.slice(0, 4).join('；'), 220)}`
        : '',
    ].filter(Boolean);
    blocks.push(truncateAtBoundary(parts.join('\n'), maxPerChar));
  }
  return blocks.length === 0
    ? ''
    : `## Character Persona Sheets (Voice & Continuity)\n${blocks.join('\n\n')}`;
}

/** Concise Live2D acting temperament guide for Pass 3 (storyboard directing). */
export function actingPersonaPrompt(
  entries: readonly PersonaEntry[],
  characterIds: readonly number[],
  opts: { era?: string; contextText?: string } = {},
): string {
  if (entries.length === 0 || characterIds.length === 0) return '';
  const lines: string[] = [];
  for (const id of characterIds) {
    const p = personaForCharacter(entries, id, { era: opts.era, contextText: opts.contextText });
    if (p === undefined) continue;
    const act = p.structured.actingProfile;
    const avoid =
      act.avoidExpressions.length > 0 ? ` · avoid: ${act.avoidExpressions.join(', ')}` : '';
    lines.push(
      `- ${p.name}(${id}) [${act.temperament}${act.restrained ? '/克制' : ''}]: ${act.actingNote}${avoid}`,
    );
  }
  return lines.length === 0 ? '' : `## Character Acting Temperament\n${lines.join('\n')}`;
}
