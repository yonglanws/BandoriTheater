/**
 * Two-tier asset grounding & semantic shortlist selection for BandoriTheater.
 *
 * Adapted from the proven SekaiTheater / NotesTheater pattern:
 * 1. Never dump 200+ backgrounds or 2,000+ costumes into an LLM prompt.
 *    Build a compact, query-ranked, category-balanced shortlist (CJK bigrams +
 *    synonym expansion + 60% relevance / 40% category diversity floors).
 * 2. Canonicalize every returned id against the FULL catalog, using
 *    unambiguous Levenshtein `nearest` repair (`distance <= max(2, len/3)`).
 * 3. Annotate opaque GBP Live2D motion/expression names (`nf01..05`, `nnf01..05`,
 *    `kime01`, `shame01`, `cry01`...) with concise Chinese semantic cues and
 *    caution flags (e.g. closed-eye poses).
 */
import type {
  BackgroundCatalogEntry,
  BgmCatalogEntry,
  OutfitCatalogEntry,
  SeCatalogEntry,
} from '../../common/assetSchema.js';

// ---------------------------------------------------------------------------
// Semantic notes for GBP Live2D motions & expressions
// ---------------------------------------------------------------------------

export interface MotionSemanticNote {
  readonly label: string;
  readonly category: 'neutral' | 'positive' | 'negative' | 'tense' | 'surprise' | 'action' | 'idle';
  readonly caution?: string;
}

export const MOTION_SEMANTIC_NOTES: Readonly<Record<string, MotionSemanticNote>> = {
  idle: { label: '待机呼吸', category: 'idle' },
  idle01: { label: '待机呼吸', category: 'idle' },
  nf01: { label: '自然平静（闭眼偏柔）', category: 'neutral', caution: '部分模型会短暂闭眼' },
  nf02: { label: '自然轻点头', category: 'neutral' },
  nf03: { label: '自然微偏头/倾听', category: 'neutral' },
  nf04: { label: '自然摊手/解释', category: 'neutral' },
  nf05: { label: '自然思考/沉吟', category: 'neutral' },
  nf_left01: { label: '自然向左侧视', category: 'neutral' },
  nf_right01: { label: '自然向右侧视', category: 'neutral' },
  nnf01: { label: '克制平静（现代S3/MyGO常用）', category: 'neutral' },
  nnf02: { label: '克制轻颔首', category: 'neutral' },
  nnf03: { label: '克制轻偏头/垂眸', category: 'neutral' },
  nnf04: { label: '克制解释/低声诉说', category: 'neutral' },
  nnf05: { label: '克制沉思/欲言又止', category: 'neutral' },
  smile01: { label: '轻微笑/温和', category: 'positive' },
  smile02: { label: '开心笑容', category: 'positive' },
  smile03: { label: '灿烂大笑', category: 'positive' },
  smile04: { label: '得意/狡黠笑', category: 'positive' },
  smile05: { label: '温柔含笑', category: 'positive' },
  sad01: { label: '低落/忧伤', category: 'negative' },
  sad02: { label: '委屈/垂头', category: 'negative' },
  sad03: { label: '深沉悲伤', category: 'negative' },
  cry01: { label: '闭眼忍泪/抽泣', category: 'negative', caution: '闭眼强情绪，仅高潮使用' },
  cry02: { label: '含泪诉说', category: 'negative', caution: '强情绪，勿在日常使用' },
  cry03: { label: '崩溃痛哭', category: 'negative', caution: '极强情绪' },
  angry01: { label: '轻微不满/蹙眉', category: 'tense' },
  angry02: { label: '生气/指责', category: 'tense' },
  angry03: { label: '怒火中烧/激动', category: 'tense' },
  serious01: { label: '认真/严肃', category: 'tense' },
  serious02: { label: '坚定/郑重声明', category: 'tense' },
  surprised01: { label: '惊讶/一愣', category: 'surprise' },
  surprised02: { label: '大吃一惊', category: 'surprise' },
  shame01: { label: '害羞/脸红别头', category: 'positive' },
  shame02: { label: '尴尬/局促', category: 'neutral' },
  thinking01: { label: '思考/托腮', category: 'neutral' },
  kime01: { label: '帅气定格/挥手自信', category: 'action' },
  kime02: { label: '活力举手/号召', category: 'action' },
  bye01: { label: '挥手道别', category: 'action' },
  eeto01: { label: '那个…犹豫挠头', category: 'neutral' },
  odori01: { label: '雀跃/小幅度起舞', category: 'positive' },
  niyaniya01: { label: '坏笑/调侃', category: 'positive' },
  stare01: { label: '凝视/盯人', category: 'tense' },
  pui01: { label: '扭头赌气', category: 'tense' },
  chuni01: { label: '中二姿态', category: 'action' },
  sneeze01: { label: '打喷嚏', category: 'action' },
  sleep01: { label: '犯困/闭眼', category: 'neutral', caution: '闭眼状态' },
  sigh01: { label: '叹气', category: 'negative' },
  nod01: { label: '点头赞同', category: 'neutral' },
};

export const EXPRESSION_SEMANTIC_NOTES: Readonly<Record<string, string>> = {
  default: '默认表情（交由动作本身控制）',
  idle: '待机平静',
  idle01: '待机平静',
  smile01: '微笑',
  smile02: '开心笑容',
  smile03: '灿烂大笑',
  sad01: '忧伤/垂眼',
  sad02: '委屈',
  angry01: '不满/蹙眉',
  angry02: '生气',
  serious01: '认真严肃',
  surprised01: '惊讶睁眼',
  shame01: '害羞微红',
  cry01: '含泪（强情绪）',
  nf01: '柔和闭眼（慎用！会持续闭眼）',
  nnf01: '克制平静',
  kime01: '自信定格',
};

/** Annotate a motion list for LLM prompts (never drops valid clips, caps to `maxItems`). */
export function formatAnnotatedMotions(
  motions: readonly string[],
  era: string,
  maxItems = 30,
): string {
  const isModern = era !== 'classic';
  const scored = motions.map((name) => {
    let score = 1;
    if (/^nnf/i.test(name)) score += isModern ? 20 : 1;
    else if (/^nf/i.test(name)) score += isModern ? 8 : 16;
    if (
      /^(smile0[12]|sad01|serious01|surprised01|shame01|thinking01|angry01|kime01|bye01|eeto01|sigh01)/i.test(
        name,
      )
    ) {
      score += 12;
    }
    if (name in MOTION_SEMANTIC_NOTES) score += 6;
    if (/^(idle|idle01)$/i.test(name)) score += 10;
    return { name, score };
  });
  const picked = scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxItems)
    .map(({ name }) => {
      const note = MOTION_SEMANTIC_NOTES[name.toLowerCase()];
      if (!note) return name;
      return note.caution ? `${name}(${note.label}; ${note.caution})` : `${name}(${note.label})`;
    });
  return picked.join(', ') || 'idle01(待机呼吸)';
}

/** Annotate an expression list for LLM prompts. */
export function formatAnnotatedExpressions(expressions: readonly string[], maxItems = 18): string {
  const list = expressions.includes('default') ? expressions : ['default', ...expressions];
  return list
    .slice(0, maxItems)
    .map((name) => {
      const note = EXPRESSION_SEMANTIC_NOTES[name.toLowerCase()];
      return note ? `${name}(${note})` : name;
    })
    .join(', ');
}

// ---------------------------------------------------------------------------
// CJK bigram + synonym expansion scoring
// ---------------------------------------------------------------------------

const SEMANTIC_EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  咖啡: ['cafe', 'coffee', '羽泽', '羽沢', '店', 'commercial'],
  学校: ['school', '教室', '走廊', '校舍', '花咲川', '羽丘', '月之森', '天台'],
  教室: ['classroom', 'school', '课桌'],
  天台: ['rooftop', 'school', '屋顶', '黄昏'],
  练习: ['studio', 'rehearsal', 'ring', 'circle', 'livehouse', '录音'],
  排练: ['studio', 'rehearsal', 'ring', 'circle', 'livehouse'],
  录音: ['studio', 'ring', 'circle', 'livehouse'],
  演出: ['live', 'stage', 'concert', '舞台', 'energetic'],
  舞台: ['live', 'stage', 'concert', 'energetic'],
  live: ['livehouse', 'ring', 'circle', 'stage', 'concert'],
  ring: ['livehouse', 'studio', '练习室', '咖啡'],
  circle: ['livehouse', 'studio', '练习室'],
  雨: ['rain', 'night', 'melancholy', 'sad', 'calm', '静'],
  夜: ['night', 'evening', 'calm', '星空', '月'],
  晚: ['night', 'evening', '黄昏', '傍晚'],
  夕阳: ['evening', 'sunset', 'warm', '黄昏', '傍晚'],
  黄昏: ['evening', 'sunset', 'warm', '夕阳'],
  争吵: ['tense', 'sirious', 'serious', 'angry', 'conflict', '05_sirious'],
  吵架: ['tense', 'sirious', 'serious', 'angry', 'conflict'],
  悲伤: ['sad', 'melancholy', 'lonely', '08_sad'],
  哭: ['sad', 'cry', 'melancholy', '08_sad'],
  搞笑: ['comedy', 'dotabata', 'cheerful', '06_comedy_dotabata', '07_comedy'],
  日常: ['daily', 'normal', 'nobiri', 'calm', '03_normal', '04_nobiri'],
  悠闲: ['nobiri', 'calm', 'warm', '04_nobiri'],
  安静: ['calm', 'quiet', '00_muon', 'night'],
  严肃: ['sirious', 'serious', 'tense', '05_sirious'],
  紧张: ['tense', 'sirious', 'serious', 'intense'],
  家: ['home', 'room', '客厅', '卧室', '公寓', '宅'],
  房间: ['home', 'room', '卧室'],
  街: ['street', 'outdoor', '商店街', '车站', '城市'],
  公园: ['park', 'outdoor', 'garden'],
  海: ['beach', 'sea', 'waterside', '沙滩', '港'],
  门: ['door', 'knock', 'open', 'close', '敲门'],
  走: ['walk', 'foot', 'step', '脚步'],
  跑: ['run', 'dash', 'foot'],
  手机: ['phone', 'call', 'message', 'mail', 'sns'],
  铃: ['bell', 'chime', 'school'],
  吉他: ['guitar', 'instrument', 'amp'],
  鼓: ['drum', 'instrument'],
  钢琴: ['piano', 'instrument'],
  掌声: ['applause', 'crowd', 'cheer'],
};

/** Extract ASCII words, CJK bigrams, and synonym expansions for ranking. */
export function extractQueryTokens(rawQuery: string): string[] {
  const lower = rawQuery.toLowerCase();
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) {
    tokens.add(m[0]);
  }
  for (const run of lower.matchAll(/[\u4e00-\u9fff\u3040-\u30ff]{2,}/g)) {
    const s = run[0];
    if (s.length <= 4) tokens.add(s);
    for (let i = 0; i < s.length - 1; i += 1) {
      tokens.add(s.slice(i, i + 2));
    }
  }
  for (const [trigger, extras] of Object.entries(SEMANTIC_EXPANSIONS)) {
    if (lower.includes(trigger)) {
      tokens.add(trigger);
      for (const extra of extras) tokens.add(extra.toLowerCase());
    }
  }
  return [...tokens];
}

function matchScore(haystack: string, tokens: readonly string[]): number {
  const lower = haystack.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (!lower.includes(token)) continue;
    score += token.length >= 3 ? 4 : 2;
  }
  return score;
}

// ---------------------------------------------------------------------------
// Levenshtein nearest canonicalizer
// ---------------------------------------------------------------------------

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i += 1) {
    const cur = [i + 1];
    for (let j = 0; j < b.length; j += 1) {
      const cost = a[i] === b[j] ? 0 : 1;
      cur[j + 1] = Math.min((cur[j] ?? 0) + 1, (prev[j + 1] ?? 0) + 1, (prev[j] ?? 0) + cost);
    }
    prev = cur;
  }
  return prev[b.length] ?? Math.max(a.length, b.length);
}

/**
 * Unambiguous fuzzy canonicalizer against a full candidate set.
 * Returns `null` when no unique candidate is within `max(2, len/3)`.
 */
export function nearestCanonical(raw: string, candidates: readonly string[]): string | null {
  const needle = raw.trim();
  if (needle === '' || candidates.length === 0) return null;
  if (candidates.includes(needle)) return needle;
  const lower = needle.toLowerCase();
  const ciExact = candidates.filter((c) => c.toLowerCase() === lower);
  if (ciExact.length === 1) return ciExact[0]!;
  const compact = lower.replace(/[\s_-]+/g, '');
  const compactMatches = candidates.filter(
    (c) => c.toLowerCase().replace(/[\s_-]+/g, '') === compact,
  );
  if (compactMatches.length === 1) return compactMatches[0]!;

  const maxDist = Math.max(2, Math.floor(needle.length / 3));
  let bestDist = maxDist + 1;
  let bestMatches: string[] = [];
  for (const candidate of candidates) {
    const d = levenshtein(lower, candidate.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      bestMatches = [candidate];
    } else if (d === bestDist) {
      bestMatches.push(candidate);
    }
  }
  return bestMatches.length === 1 && bestDist <= maxDist ? bestMatches[0]! : null;
}

// ---------------------------------------------------------------------------
// Category-balanced shortlist selectors (60% relevance / 40% diversity)
// ---------------------------------------------------------------------------

function selectBalanced<T>(
  items: readonly T[],
  limit: number,
  getScore: (item: T) => number,
  getCategory: (item: T) => string,
  getKey: (item: T) => string,
): T[] {
  const scored = items.map((item) => ({
    item,
    score: getScore(item),
    cat: getCategory(item),
    key: getKey(item),
  }));
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  if (items.length <= limit) return scored.map((entry) => entry.item);

  const relevanceQuota = Math.ceil(limit * 0.6);
  const chosen: T[] = [];
  const chosenKeys = new Set<string>();

  for (const entry of scored) {
    if (chosen.length >= relevanceQuota) break;
    if (entry.score <= 0 && chosen.length > 0) break;
    chosen.push(entry.item);
    chosenKeys.add(entry.key);
  }

  // Round-robin category diversity fill for remaining slots.
  const buckets = new Map<string, typeof scored>();
  for (const entry of scored) {
    if (chosenKeys.has(entry.key)) continue;
    const list = buckets.get(entry.cat) ?? [];
    list.push(entry);
    buckets.set(entry.cat, list);
  }
  const catNames = [...buckets.keys()].sort();
  let round = 0;
  while (chosen.length < limit && catNames.length > 0) {
    let added = false;
    for (const cat of catNames) {
      if (chosen.length >= limit) break;
      const list = buckets.get(cat);
      const entry = list?.[round];
      if (!entry) continue;
      chosen.push(entry.item);
      chosenKeys.add(entry.key);
      added = true;
    }
    if (!added) break;
    round += 1;
  }
  return chosen;
}

/** Rank and diversify backgrounds for LLM selection. */
export function selectPromptBackgrounds(
  backgrounds: readonly BackgroundCatalogEntry[],
  query: string,
  limit = 42,
): BackgroundCatalogEntry[] {
  const tokens = extractQueryTokens(query);
  // Exclude blank/black transition backdrops unless the query explicitly asks for them.
  const wantsBlack = /黑屏|纯黑|转场/.test(query);
  const pool = wantsBlack
    ? backgrounds
    : backgrounds.filter((bg) => bg.locationGroup !== 'transition' && bg.bgId !== 'bg00064');
  return selectBalanced(
    pool.length > 0 ? pool : backgrounds,
    limit,
    (bg) => {
      const hasRealLabel = !bg.labelCn.startsWith('背景 ');
      // Strongly prefer verified, CN-labeled GBP locations over opaque IDs.
      const base = hasRealLabel ? 14 : 0;
      const hay = `${bg.bgId} ${bg.labelCn} ${bg.locationGroup} ${bg.timeOfDay} ${bg.moodTags.join(' ')}`;
      return base + matchScore(hay, tokens);
    },
    (bg) => bg.locationGroup || 'other',
    (bg) => bg.bgId,
  );
}

/** Rank and diversify BGM tracks (always keeps `00_muon` silence sentinel + core numeric BGMs). */
export function selectPromptBgm(
  bgm: readonly BgmCatalogEntry[],
  query: string,
  limit = 34,
): BgmCatalogEntry[] {
  const tokens = extractQueryTokens(query);
  const scenarioOnly = bgm.filter((entry) => entry.kind === 'scenario');
  const pool = scenarioOnly.length >= 8 ? scenarioOnly : bgm;
  return selectBalanced(
    pool,
    limit,
    (entry) => {
      let score = 0;
      if (entry.isSilenceSentinel) score += 50;
      if (/^\d\d_/.test(entry.id)) score += 6;
      if (entry.title.cn) score += 4;
      const hay = `${entry.id} ${entry.title.cn ?? ''} ${entry.title.jp} ${entry.moodTags.join(' ')}`;
      return score + matchScore(hay, tokens);
    },
    (entry) => entry.moodTags[0] ?? (entry.kind === 'song' ? 'song' : 'other'),
    (entry) => entry.id,
  );
}

/** Rank and diversify SE entries for storyboard selection. */
export function selectPromptSe(
  se: readonly SeCatalogEntry[],
  query: string,
  limit = 32,
): SeCatalogEntry[] {
  const tokens = extractQueryTokens(query);
  return selectBalanced(
    se,
    limit,
    (entry) => {
      const score = entry.descriptionCn ? 4 : 0;
      const hay = `${entry.id} ${entry.seName} ${entry.seBundleName} ${entry.category} ${entry.descriptionCn}`;
      return score + matchScore(hay, tokens);
    },
    (entry) => entry.category,
    (entry) => entry.id,
  );
}

/** Rank readable costumes per character (prefers seasonal casual/school + live/event). */
export function selectPromptOutfits(
  outfits: readonly OutfitCatalogEntry[],
  characterId: number,
  preferredClass?: string,
  limit = 6,
): OutfitCatalogEntry[] {
  const mine = outfits.filter((o) => o.characterId === characterId);
  const priority = (o: OutfitCatalogEntry): number => {
    const k = o.bundleKey.toLowerCase();
    let score = 0;
    if (preferredClass && k.includes(preferredClass.toLowerCase())) score += 40;
    if (k.includes('casual-2023') || k === `${String(characterId).padStart(3, '0')}_casual`)
      score += 30;
    if (k.includes('school_winter-2023') || k.includes('school_summer-2023')) score += 24;
    if (o.category === 'casual') score += 18;
    if (o.category === 'school_winter' || o.category === 'school_summer') score += 16;
    if (o.category === 'live') score += 12;
    if (o.category === 'event') score += 10;
    if (k.includes('2023')) score += 6;
    if (k.includes('af') || k.includes('dog') || k.includes('birthday')) score -= 6;
    return score;
  };
  return [...mine]
    .sort((a, b) => priority(b) - priority(a) || a.bundleKey.localeCompare(b.bundleKey))
    .slice(0, limit);
}

/** Group backgrounds cleanly under Chinese category headings for prompts. */
export function formatCategorizedBackgrounds(
  backgrounds: readonly BackgroundCatalogEntry[],
): string {
  const byGroup = new Map<string, BackgroundCatalogEntry[]>();
  for (const bg of backgrounds) {
    const group = bg.locationGroup || 'other';
    (byGroup.get(group) ?? byGroup.set(group, []).get(group)!).push(bg);
  }
  const lines: string[] = [];
  for (const [group, list] of [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`### ${group}`);
    for (const bg of list) {
      const tags = [bg.timeOfDay, bg.indoor ? 'indoor' : 'outdoor', ...bg.moodTags].join('/');
      lines.push(`- ${bg.bgId}: ${bg.labelCn} [${tags}]`);
    }
  }
  return lines.join('\n');
}

/** Format BGM candidates with mood & intensity badges. */
export function formatBgmMenu(bgm: readonly BgmCatalogEntry[]): string {
  return bgm
    .map((entry) => {
      const title = entry.title.cn ? `${entry.title.cn}` : entry.id;
      const badge = entry.isSilenceSentinel
        ? '静音/留白'
        : `${entry.moodTags.join('/') || 'daily'}·I${entry.intensity}`;
      return `- ${entry.id}: ${title} [${badge}]`;
    })
    .join('\n');
}

/** Format SE candidates with FULL `bundle:SE_NAME` IDs, category & CN description. */
export function formatSeMenu(se: readonly SeCatalogEntry[]): string {
  return se
    .map(
      (entry) =>
        `- "${entry.id}" [${entry.category}]${entry.descriptionCn ? ` ${entry.descriptionCn}` : ''}`,
    )
    .join('\n');
}
