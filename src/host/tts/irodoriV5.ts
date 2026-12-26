/**
 * Irodori-TTS v5 (`v5-mf` MeanFlow / `v5-rf` standard RF) text, tag, and caption helpers.
 *
 * v5 uses English `style_caption` (plus `voice_caption` on `v5-rf` only, never with
 * reference audio) and inline English `[...]` delivery/sound tags plus balanced safe
 * scoped tags (`<soft>…</soft>`, etc.). MeanFlow (`v5-mf`) always runs 4 steps and takes
 * no CFG scales; `v5-rf` defaults to 40 steps (24 for `t_schedule_mode: nonuniform`).
 *
 * Kept dependency-free so transport and AI translation layers can both import it.
 */

export const IRODORI_V5_VARIANTS = ['v5-mf', 'v5_mf', 'v5-small-mf'] as const;
export const IRODORI_V5_RF_VARIANTS = ['v5', 'v5-rf', 'v5_rf', 'v5-small'] as const;

/** Canonical variant key (`'v4'`, `'v5-mf'`, `'v5-rf'`, or trimmed lowercase unknown). */
export function normalizeTtsVariant(variant?: string): string {
  const normalized = (variant ?? '').trim().toLowerCase();
  if ((IRODORI_V5_VARIANTS as readonly string[]).includes(normalized)) return 'v5-mf';
  if ((IRODORI_V5_RF_VARIANTS as readonly string[]).includes(normalized)) return 'v5-rf';
  return normalized;
}

/** Returns `true` for any supported v5-Small-MF variant alias (case-insensitive). */
export function isIrodoriV5Mf(variant?: string): boolean {
  return normalizeTtsVariant(variant) === 'v5-mf';
}

/** Returns `true` for the non-MeanFlow v5-Small-RF variant or any of its aliases. */
export function isIrodoriV5Rf(variant?: string): boolean {
  return normalizeTtsVariant(variant) === 'v5-rf';
}

/** Returns `true` for either v5-Small variant (MeanFlow or RF). */
export function isIrodoriV5(variant?: string): boolean {
  return isIrodoriV5Mf(variant) || isIrodoriV5Rf(variant);
}

/** Canonical emotion bucket key -> tier-1 English delivery tag. */
const CANONICAL_V5_EMOTION_TAGS: Readonly<Record<string, string>> = {
  平静: '[calm, composed]',
  开心: '[cheerful, energetic]',
  生气: '[indignant, exasperated]',
  伤心: '[dejected, breathy]',
  害羞: '[shy, hesitant]',
  惊讶: '[startled, breathy]',
  温柔: '[soft, gentle]',
  紧张: '[tense, nervous]',
  焦虑: '[tense, worried]',
  害怕: '[fearful, hesitant]',
  恐惧: '[fearful, trembling]',
  担忧: '[worried, soft]',
  担心: '[worried, soft]',
  得意: '[confident, smug]',
  骄傲: '[confident, smug]',
  疲惫: '[weary, breathy]',
  累: '[weary, breathy]',
  激动: '[excited, energetic]',
  兴奋: '[excited, energetic]',
  认真: '[serious, earnest]',
  严肃: '[serious, composed]',
  调侃: '[playful, teasing]',
  戏谑: '[playful, teasing]',
  失落: '[dejected, weary]',
  低落: '[dejected, weary]',
  困惑: '[hesitant, curious]',
  疑惑: '[hesitant, curious]',
  委屈: '[tearful, breathy]',
};

/** English aliases paired with their canonical Chinese bucket. */
const EMOTION_ALIASES: Readonly<Record<string, string>> = {
  calm: '平静',
  composed: '平静',
  natural: '平静',
  happy: '开心',
  cheerful: '开心',
  angry: '生气',
  irritated: '生气',
  indignant: '生气',
  sad: '伤心',
  tearful: '伤心',
  shy: '害羞',
  surprised: '惊讶',
  startled: '惊讶',
  gentle: '温柔',
  tender: '温柔',
  soft: '温柔',
  warm: '温柔',
  nervous: '紧张',
  tense: '紧张',
  anxious: '焦虑',
  worried: '担忧',
  concerned: '担忧',
  scared: '害怕',
  afraid: '害怕',
  fearful: '恐惧',
  proud: '得意',
  confident: '得意',
  smug: '得意',
  tired: '疲惫',
  weary: '疲惫',
  exhausted: '疲惫',
  excited: '兴奋',
  serious: '认真',
  focused: '认真',
  earnest: '认真',
  playful: '调侃',
  teasing: '调侃',
  downcast: '失落',
  dejected: '失落',
  disappointed: '失落',
  confused: '困惑',
  curious: '困惑',
  puzzled: '疑惑',
  hurt: '委屈',
};

export const DEFAULT_EMOTION_V5_TAGS: Readonly<Record<string, string>> = Object.freeze({
  ...CANONICAL_V5_EMOTION_TAGS,
  ...Object.fromEntries(
    Object.entries(EMOTION_ALIASES).map(([en, cn]) => [en, CANONICAL_V5_EMOTION_TAGS[cn]!]),
  ),
});

const CANONICAL_V5_STYLE_PHRASES: Readonly<Record<string, string>> = {
  平静: 'calm, composed delivery',
  开心: 'cheerful, energetic delivery',
  生气: 'angry, forceful delivery',
  伤心: 'gentle, sorrowful delivery',
  害羞: 'shy, hesitant delivery',
  惊讶: 'surprised, animated delivery',
  温柔: 'gentle, warm delivery',
  紧张: 'tense, measured delivery',
  焦虑: 'tense, uneasy delivery',
  害怕: 'fearful, hesitant delivery',
  恐惧: 'fearful, trembling delivery',
  担忧: 'worried, gentle delivery',
  担心: 'worried, gentle delivery',
  得意: 'confident, smug delivery',
  骄傲: 'confident, smug delivery',
  疲惫: 'weary, slow delivery',
  累: 'weary, slow delivery',
  激动: 'excited, energetic delivery',
  兴奋: 'excited, energetic delivery',
  认真: 'serious, earnest delivery',
  严肃: 'serious, composed delivery',
  调侃: 'playful, teasing delivery',
  戏谑: 'playful, teasing delivery',
  失落: 'dejected, subdued delivery',
  低落: 'dejected, subdued delivery',
  困惑: 'hesitant, curious delivery',
  疑惑: 'hesitant, curious delivery',
  委屈: 'tearful, quiet delivery',
};

function resolveCanonicalV5EmotionKey(emotion?: string): string | undefined {
  const raw = emotion?.trim() ?? '';
  if (raw === '') return undefined;
  const key = raw.toLowerCase();

  // Negation MUST run before substring matching ("不开心" contains "开心").
  if (/不(?:开心|高兴)|not\s+(?:happy|cheerful)/i.test(key)) return '伤心';
  if (/不(?:生气|害羞)|not\s+(?:angry|shy)/i.test(key)) return '平静';

  if (CANONICAL_V5_EMOTION_TAGS[key] !== undefined) return key;
  const alias = EMOTION_ALIASES[key];
  if (alias !== undefined) return alias;

  const candidates = [
    ...Object.keys(CANONICAL_V5_EMOTION_TAGS),
    ...Object.keys(EMOTION_ALIASES),
  ].sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    if (key.includes(candidate.toLowerCase())) {
      return EMOTION_ALIASES[candidate.toLowerCase()] ?? candidate;
    }
  }
  return undefined;
}

/** Default leading delivery tag for an emotion label; always tier-1 and never bare `[sad]`. */
export function defaultV5TagForEmotion(emotion?: string): string {
  const key = resolveCanonicalV5EmotionKey(emotion) ?? '平静';
  return CANONICAL_V5_EMOTION_TAGS[key] ?? '[calm, composed]';
}

/** Short English emotion-derived `style_caption` phrase (`''` when emotion is unknown). */
export function v5StylePhraseForEmotion(emotion?: string): string {
  const key = resolveCanonicalV5EmotionKey(emotion);
  return key !== undefined ? (CANONICAL_V5_STYLE_PHRASES[key] ?? '') : '';
}

/** Scoped XML tags supported by v5 (`<tag>spoken text</tag>`). */
export const SAFE_SCOPED_V5_TAGS = [
  'soft',
  'whisper',
  'emphasis',
  'stress',
  'slow',
  'fast',
  'forceful',
] as const;

const SAFE_SCOPED_SET: ReadonlySet<string> = new Set<string>(SAFE_SCOPED_V5_TAGS);

/** Blocks ASMR / NSFW / suggestive delivery keywords inside tags. */
export const UNSAFE_V5_TAG_RE =
  /\b(?:nsfw|asmr|erotic|sexual|sensual|seductive|aroused|orgasm|climax(?:es|ing)?|moan(?:s|ing)?|groan(?:s|ing)?|pant(?:s|ing)?|kiss(?:es|ing)?|lick(?:s|ing)?|slurp(?:s|ing)?|saliva|wet|mouth sound|lip smack|suck(?:s|ing)?|ear clean(?:ing)?|ear teasing|ear blowing|nibble(?:s|ing)?|coaxing|intimate|overwhelmed|pleading|fetish)\b/i;

/**
 * Explicit event/sound tags (produce a sound at a point, do NOT color following
 * delivery). `[laughing through speech]` is intentionally NOT here: it is delivery.
 */
const EVENT_V5_TAGS: ReadonlySet<string> = new Set([
  'pause',
  'brief pause',
  'long pause',
  'short pause',
  'tense pause',
  'soft inhalation',
  'soft inhale',
  'soft exhale',
  'soft breathy exhale',
  'soft breathy exhalation',
  'soft breathy sigh',
  'soft sigh',
  'soft breath',
  'soft breath intake',
  'soft breathy chuckle',
  'soft breathy giggle',
  'sharp gasp',
  'gasp',
  'quick gasp',
  'shaky gasp',
  'breathy gasp',
  'sharp inhale',
  'quick inhale',
  'shaky inhale',
  'audible inhalation',
  'audible breath',
  'breathy sigh',
  'breathy sigh and inhalation',
  'long breathy sigh',
  'long shaky exhalation',
  'trailing breathy sigh',
  'weak breathy sigh',
  'weak breathy exhale',
  'chuckle',
  'breathy chuckle',
  'light breathy chuckle',
  'light chuckle',
  'laughing',
  'breathy laugh',
  'soft nasal hum',
  'drawn-out contemplative hum',
  'brief hesitation',
  'brief vocalized hesitation',
  'coughing',
  'yawning',
  'long breathy yawn',
  'throat clear',
  'audible gulp',
  'sniffle',
  'sniff',
  'choked sob',
  'high-pitched squeal',
]);

function normalizeTagInnerLoose(tagOrInner: string): string {
  const trimmed = tagOrInner
    .trim()
    .replace(/^\[|\]$/g, '')
    .trim()
    .toLowerCase();
  return trimmed.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ');
}

/** `true` when tag is an event/sound tag (`[pause]`, `[soft inhalation]`, …). */
export function isV5EventTag(tagOrInner: string): boolean {
  return EVENT_V5_TAGS.has(normalizeTagInnerLoose(tagOrInner));
}

const SAFE_SQUARE_INNER_RE = /^[a-z][a-z0-9 ,'-]*$/;

/** `true` when tag is a delivery tag (not an event/sound tag and safe English). */
export function isV5DeliveryTag(tagOrInner: string): boolean {
  const inner = normalizeTagInnerLoose(tagOrInner);
  if (inner === '' || !SAFE_SQUARE_INNER_RE.test(inner)) return false;
  if (EVENT_V5_TAGS.has(inner)) return false;
  if (UNSAFE_V5_TAG_RE.test(inner) || UNSAFE_V5_TAG_RE.test(inner.replace(/[-_]/g, ' '))) {
    return false;
  }
  return true;
}

/** Strip ALL emoji, VS16, ZWJ, skin tones, regional indicators, tag chars, keycaps, and music notes. */
const V5_EMOJI_REGEXES: readonly RegExp[] = [
  /\p{Extended_Pictographic}/gu,
  /\p{Emoji_Presentation}/gu,
  /[\u{1F1E6}-\u{1F1FF}]/gu,
  /[\u{1F3FB}-\u{1F3FF}]/gu,
  new RegExp('[\\u{E0020}-\\u{E007F}]', 'gu'),
  /\uFE0F/g,
  /\u20E3/g,
  /\u200D/g,
  /♩|♪|♫|♬/g,
];

export function stripEmojiFromV5Text(text: string): string {
  let out = text;
  for (const re of V5_EMOJI_REGEXES) out = out.replace(re, '');
  return out;
}

/** Spoken text outside `[...]` / `<...>` tags, stripped of emoji and stray brackets. */
export function extractSpeakableV5Text(text: string): string {
  return stripEmojiFromV5Text(text)
    .replace(/\[[^\]]*\]/g, '')
    .replace(/<\/?[^>]*>/g, '')
    .replace(/[<>[\]]/g, '')
    .trim();
}

/** Normalize a `[...]` inner string into a canonical lowercase bracket tag or `''`. */
function normalizeSquareTag(innerRaw: string): string {
  const base = innerRaw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim();
  if (base === '' || base.length > 80) return '';
  if (!SAFE_SQUARE_INNER_RE.test(base)) return '';
  if (/^\d+$/.test(base)) return '';
  const keywordProbe = base.replace(/[-_]/g, ' ');
  if (UNSAFE_V5_TAG_RE.test(base) || UNSAFE_V5_TAG_RE.test(keywordProbe)) return '';

  if (base === 'sad') return '[dejected, breathy]';

  const mapped = base
    .replace(/\blow[- ]energy\b/g, 'weary')
    .replace(/\bnatural\b/g, 'composed')
    .replace(/\bscared\b/g, 'fearful')
    .replace(/\bdowncast\b/g, 'dejected')
    .replace(/\btired\b/g, 'weary')
    .replace(/\bsad\b/g, 'dejected');

  const seen = new Set<string>();
  const parts: string[] = [];
  for (const rawPart of mapped.split(',')) {
    const part = rawPart.replace(/\s+/g, ' ').trim();
    if (part === '' || seen.has(part)) continue;
    seen.add(part);
    parts.push(part);
  }
  if (parts.length === 0) return '';
  return `[${parts.join(', ')}]`;
}

type V5Token =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'sq'; readonly value: string }
  | { readonly kind: 'open'; readonly name: string }
  | { readonly kind: 'close'; readonly name: string };

const COMPLETE_XML_TAG_AT_RE = /<\s*(\/?)\s*([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?>/y;
const UNCLOSED_XML_HEAD_AT_RE =
  /[ \t]*<\/?\s*([A-Za-z][A-Za-z0-9-]*)((?:[ \t]+[A-Za-z0-9_="'-]+)*[ \t]*)/y;

function cleanTextSegment(raw: string): string {
  return raw
    .replace(/[<>[\]]/g, '')
    .replace(/[【】]/g, '')
    .replace(/[ \t]+/g, ' ');
}

function pushTextToken(tokens: V5Token[], raw: string): void {
  const value = cleanTextSegment(raw);
  if (value === '') return;
  tokens.push({ kind: 'text', value });
}

function tokenizeV5CleanedSource(src: string): V5Token[] {
  const tokens: V5Token[] = [];
  let textStart = 0;
  let pos = 0;

  while (pos < src.length) {
    const relIdx = src.slice(pos).search(/[<[]/);
    if (relIdx === -1) break;
    const idx = pos + relIdx;

    if (src[idx] === '<') {
      COMPLETE_XML_TAG_AT_RE.lastIndex = idx;
      const m = COMPLETE_XML_TAG_AT_RE.exec(src);
      if (m !== null) {
        pushTextToken(tokens, src.slice(textStart, idx));
        const name = m[2]!.toLowerCase();
        if (SAFE_SCOPED_SET.has(name)) {
          tokens.push(m[1] === '/' ? { kind: 'close', name } : { kind: 'open', name });
        }
        pos = COMPLETE_XML_TAG_AT_RE.lastIndex;
        textStart = pos;
        continue;
      }

      // Unclosed `<soft ...` missing `>`: strip tag name + ASCII attributes only, never Japanese text.
      pushTextToken(tokens, src.slice(textStart, idx));
      UNCLOSED_XML_HEAD_AT_RE.lastIndex = idx;
      const u = UNCLOSED_XML_HEAD_AT_RE.exec(src);
      if (u !== null) {
        pos = UNCLOSED_XML_HEAD_AT_RE.lastIndex;
      } else {
        // Stray `<` — drop the angle bracket itself and keep surrounding text.
        pos = idx + 1;
      }
      textStart = pos;
      continue;
    }

    // Square bracket candidate: non-nested `[...]` up to next `]` before next `[`.
    const closeIdx = src.indexOf(']', idx + 1);
    const nextOpenIdx = src.indexOf('[', idx + 1);
    if (closeIdx !== -1 && (nextOpenIdx === -1 || closeIdx < nextOpenIdx)) {
      pushTextToken(tokens, src.slice(textStart, idx));
      const tag = normalizeSquareTag(src.slice(idx + 1, closeIdx));
      if (tag !== '') tokens.push({ kind: 'sq', value: tag });
      pos = closeIdx + 1;
      textStart = pos;
      continue;
    }

    // Unmatched `[` — drop bracket char, keep following text.
    pushTextToken(tokens, src.slice(textStart, idx));
    pos = idx + 1;
    textStart = pos;
  }

  pushTextToken(tokens, src.slice(textStart));
  return tokens;
}

/** Single-stack well-nested filter: keeps ONLY matched pairs, never flattens valid nested inner tags. */
function keepWellNestedScopedTokens(tokens: V5Token[]): V5Token[] {
  // Cap square tags after dropping invalid tags so rejected tags never consume budget.
  let sqCount = 0;
  const capped = tokens.filter((tok) => {
    if (tok.kind !== 'sq') return true;
    sqCount += 1;
    return sqCount <= MAX_V5_SQUARE_TAGS;
  });

  const keep = new Uint8Array(capped.length);
  const stack: number[] = [];
  for (let i = 0; i < capped.length; i += 1) {
    const tok = capped[i]!;
    if (tok.kind === 'open') {
      stack.push(i);
    } else if (tok.kind === 'close') {
      const topIdx = stack[stack.length - 1];
      if (topIdx !== undefined && capped[topIdx]!.kind === 'open') {
        const openTok = capped[topIdx] as Extract<V5Token, { kind: 'open' }>;
        if (openTok.name === tok.name) {
          stack.pop();
          keep[topIdx] = 1;
          keep[i] = 1;
        }
      }
    } else {
      keep[i] = 1;
    }
  }
  return capped.filter((_tok, i) => keep[i] === 1);
}

function removeEmptyScopedPairs(s: string): string {
  let cur = s;
  // Empty-pair removal preserves well-nesting because matched pair tags are adjacent (modulo spaces).
  for (let i = 0; i < 32; i += 1) {
    // Only remove matching-name empty pairs: run name-specific loop safely.
    const next = cur.replace(/<([a-z]+)>\s*<\/([a-z]+)>/g, (full, open: string, close: string) =>
      open === close && SAFE_SCOPED_SET.has(open) ? '' : full,
    );
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const SQ_BRACKET_AT_START_RE = /^\[([^\]]*)\]/;

function takeLeadingSquareTags(str: string): { tags: string[]; rest: string } {
  const tags: string[] = [];
  let rest = str.replace(/^\s+/, '');
  for (;;) {
    const m = SQ_BRACKET_AT_START_RE.exec(rest);
    if (m === null) break;
    tags.push(m[0]);
    rest = rest.slice(m[0].length).replace(/^\s+/, '');
  }
  return { tags, rest };
}

function isEventBracket(tag: string): boolean {
  return isV5EventTag(tag);
}

/**
 * One idempotent pass of leading tag-order normalization on a well-nested canonical string:
 * - event tags inside leading `<soft>`/`<whisper>` move outside; delivery tags just before
 *   `<soft>`/`<whisper>` move inside
 * - delivery tags just inside leading `<slow>`/`<fast>`/`<forceful>`/… move before that open tag.
 */
function normalizeLeadingOrderOnce(input: string): string {
  const lead = takeLeadingSquareTags(input);
  const body = lead.rest;

  const chainMatch = /^((?:<(?:soft|whisper)>)+)/.exec(body);
  if (chainMatch !== null) {
    const afterChain = body.slice(chainMatch[1]!.length);
    const inner = takeLeadingSquareTags(afterChain);
    const innerSounds = inner.tags.filter(isEventBracket);
    const innerOthers = inner.tags.filter((t) => !isEventBracket(t));
    const leadSounds = lead.tags.filter(isEventBracket);
    const leadDeliv = lead.tags.filter((t) => !isEventBracket(t));
    return `${[...leadSounds, ...innerSounds].join('')}${chainMatch[1]!}${[...leadDeliv, ...innerOthers].join('')}${inner.rest}`;
  }

  const scoped = /^<(slow|fast|forceful|emphasis|stress)>/.exec(body);
  if (scoped !== null) {
    const afterOpen = body.slice(scoped[0].length);
    const inner = takeLeadingSquareTags(afterOpen);
    const deliveries = inner.tags.filter((t) => !isEventBracket(t));
    const sounds = inner.tags.filter(isEventBracket);
    if (deliveries.length > 0) {
      return `${lead.tags.join('')}${deliveries.join('')}<${scoped[1]!}>${sounds.join('')}${inner.rest}`;
    }
  }

  return input;
}

function normalizeLeadingOrder(input: string): string {
  let cur = input;
  for (let i = 0; i < 10; i += 1) {
    const next = normalizeLeadingOrderOnce(cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
}

function hasLeadingDeliveryTag(s: string): boolean {
  let rest = s;
  // Skip leading event/sound tags (they stay outside `<soft>`/`<whisper>` or before delivery).
  for (;;) {
    const m = SQ_BRACKET_AT_START_RE.exec(rest);
    if (m === null || !isV5EventTag(m[1]!)) break;
    rest = rest.slice(m[0].length);
  }

  // Next token is a delivery `[...]` tag outside `<soft>`/`<whisper>` -> satisfied.
  const sq = SQ_BRACKET_AT_START_RE.exec(rest);
  if (sq !== null) return isV5DeliveryTag(sq[1]!);

  // Or `<soft>`/`<whisper>` chain CONTAINING a delivery tag right after open tags.
  const chain = /^((?:<(?:soft|whisper)>)+)/.exec(rest);
  if (chain !== null) {
    const afterChain = rest.slice(chain[1]!.length);
    const innerSq = SQ_BRACKET_AT_START_RE.exec(afterChain);
    return innerSq !== null && isV5DeliveryTag(innerSq[1]!);
  }
  return false;
}

function findFallbackInsertIndex(s: string): number {
  let idx = 0;
  // After leading sound/event tags.
  for (;;) {
    const m = SQ_BRACKET_AT_START_RE.exec(s.slice(idx));
    if (m === null || !isV5EventTag(m[1]!)) break;
    idx += m[0].length;
  }
  // Inside leading `<soft>`/`<whisper>` open tag(s).
  for (;;) {
    const m = /^<(?:soft|whisper)>/.exec(s.slice(idx));
    if (m === null) break;
    idx += m[0].length;
    for (;;) {
      const sq = SQ_BRACKET_AT_START_RE.exec(s.slice(idx));
      if (sq === null || !isV5EventTag(sq[1]!)) break;
      idx += sq[0].length;
    }
  }
  return idx;
}

function countSquareTagsIn(s: string): number {
  return s.match(/\[[^\]]*\]/g)?.length ?? 0;
}

function removeLastSquareTag(s: string): string {
  const re = /\[[^\]]*\]/g;
  let last: RegExpExecArray | null = null;
  for (const m of s.matchAll(re)) {
    last = m as RegExpExecArray;
  }
  if (last === null || last.index === undefined) return s;
  return s.slice(0, last.index) + s.slice(last.index + last[0].length);
}

const MAX_V5_SQUARE_TAGS = 4;

/**
 * Sanitize Japanese v5 speech text:
 * - strip ALL emoji / music notes / VS16 / ZWJ / modifiers / regional / tag chars
 * - keep up to 4 lowercase safe English `[...]` tags, replacing non-tier-1 legacy words
 *   (`natural`→`composed`, `scared`→`fearful`, `downcast`→`dejected`, `tired`/`low-energy`→`weary`)
 *   and avoiding bare `[sad]` (`[dejected, breathy]`); strip `[2026]` numeric tags
 * - keep ONLY single-stack well-nested `<soft>…</soft>`-style scoped tags (preserving valid
 *   inner nesting like `<soft>…<slow>…</slow></soft>`); drop unclosed/unbalanced tags while
 *   keeping inner spoken text; normalize `< Soft >` → `<soft>`; strip unclosed `<soft ...` markup
 * - normalize leading tag order and ensure a leading DELIVERY tag when `ensureLeadingTag`
 *   (unless continuation mode), never prepending fallback onto empty spoken text.
 */
export function sanitizeV5TaggedText(
  text: string,
  opts?: { emotion?: string; ensureLeadingTag?: boolean; continuation?: boolean },
): string {
  const stripped = stripEmojiFromV5Text(text)
    .replace(/\r\n?/g, '\n')
    .replace(/【[^】]*】/g, '')
    .replace(/（[^（）]*）/g, '')
    .replace(/\([^()]*\p{Script=Han}[^()]*\)/gu, '')
    .replace(/【[^】]*$/g, '')
    .replace(/（[^（）]*$/g, '')
    .replace(/\([^()]*\p{Script=Han}[^()]*$/gu, '');

  let working = tokenizeV5CleanedSource(stripped);
  working = keepWellNestedScopedTokens(working);

  let s = working
    .map((tok) => {
      if (tok.kind === 'open') return `<${tok.name}>`;
      if (tok.kind === 'close') return `</${tok.name}>`;
      return tok.value;
    })
    .join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/\] +/g, ']')
    .replace(/ +(?=\[[a-z])/g, '')
    .replace(/(<(?:soft|whisper|emphasis|stress|slow|fast|forceful)>)\s+/g, '$1')
    .replace(/\s+(<\/(?:soft|whisper|emphasis|stress|slow|fast|forceful)>)/g, '$1')
    .trim();

  s = removeEmptyScopedPairs(s).trim();
  if (extractSpeakableV5Text(s) === '') return '';

  s = normalizeLeadingOrder(s);
  if (extractSpeakableV5Text(s) === '') return '';

  const continuation = opts?.continuation === true;
  const ensureLeading = continuation
    ? false
    : (opts?.ensureLeadingTag ?? opts?.emotion !== undefined);

  if (ensureLeading && !hasLeadingDeliveryTag(s)) {
    const fallback = defaultV5TagForEmotion(opts?.emotion);
    const idx = findFallbackInsertIndex(s);
    let head = s.slice(0, idx);
    let tail = s.slice(idx);
    while (countSquareTagsIn(head) + countSquareTagsIn(tail) + 1 > MAX_V5_SQUARE_TAGS) {
      if (countSquareTagsIn(tail) > 0) tail = removeLastSquareTag(tail);
      else if (countSquareTagsIn(head) > 0) head = removeLastSquareTag(head);
      else break;
    }
    s = `${head}${fallback}${tail}`.trim();
  }

  return extractSpeakableV5Text(s) === '' ? '' : s;
}

// ---------------------------------------------------------------------------
// v5 captions (Style caption vs Voice caption) — 256 token / 1000 char limits
// ---------------------------------------------------------------------------

export const DEFAULT_V5_CLARITY_STYLE_CAPTION =
  'steady, even delivery at a moderate pace, clear articulation';
export const V5_SOFT_CLARITY_STYLE_CAPTION = 'clear articulation, natural phrasing';
export const V5_HIGH_ENERGY_CLARITY_STYLE_CAPTION = 'clear articulation, intelligible diction';

export const V5_CAPTION_MAX_TOKENS = 256;
export const V5_CAPTION_MAX_CHARS = 1000;

const V5_CJK_CHAR_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u;
const V5_CJK_GLOBAL_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/gu;
const V5_KANA_RE = /[ぁ-んァ-ヶ]/u;
const V5_HAN_RE = /\p{Script=Han}/u;

/** Conservative v5 caption token estimate: CJK=1 token; ASCII max(words*1.3, chars/3.5). */
export function estimateV5CaptionTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    if (V5_CJK_CHAR_RE.test(ch)) cjk += 1;
  }
  const nonCjk = text.replace(V5_CJK_GLOBAL_RE, ' ');
  const words = (nonCjk.match(/[A-Za-z0-9']+/g) ?? []).length;
  const nonSpaceChars = nonCjk.replace(/\s/g, '').length;
  return cjk + Math.max(words * 1.3, nonSpaceChars / 3.5);
}

function withinCaptionBudget(text: string, maxTokens: number, maxChars: number): boolean {
  return text.length <= maxChars && estimateV5CaptionTokens(text) <= maxTokens;
}

function capSingleClauseWords(text: string, maxTokens: number, maxChars: number): string {
  const words = text.split(/\s+/).filter(Boolean);
  let out = '';
  for (const word of words) {
    const next = out === '' ? word : `${out} ${word}`;
    if (withinCaptionBudget(next, maxTokens, maxChars)) {
      out = next;
    } else {
      break;
    }
  }
  if (out !== '') return out;
  // Unbreakable single token longer than budget: only then slice hard to char budget.
  return text.slice(0, maxChars).trim();
}

/**
 * Cap caption text to ≤ 256 tokens and ≤ 1000 chars on clause or word boundaries
 * (never mid-word when words exist, and never touching `...`).
 */
export function capV5CaptionText(
  text: string,
  maxTokens: number = V5_CAPTION_MAX_TOKENS,
  maxChars: number = V5_CAPTION_MAX_CHARS,
): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean === '') return '';
  if (withinCaptionBudget(clean, maxTokens, maxChars)) return clean;

  const clauses = clean
    .split(/\s*(?:,|、|;|；)\s*/)
    .map((c) => c.trim())
    .filter((c) => c !== '');
  let out = '';
  for (const clause of clauses) {
    const candidate = out === '' ? clause : `${out}, ${clause}`;
    if (withinCaptionBudget(candidate, maxTokens, maxChars)) {
      out = candidate;
    } else {
      if (out === '') out = capSingleClauseWords(clause, maxTokens, maxChars);
      break;
    }
  }
  return out;
}

const CAPTION_IDENTITY_WORDS_EN_RE = /\b(?:male|female|boy|girl|man|woman|child|elderly|young)\b/gi;
const CAPTION_IDENTITY_WORDS_JP_RE =
  /(?:男性|女性|少年|少女|老人|子供|高校生|大学生|男の子|女の子|お姉さん|お兄さん)/g;

function cleanCaptionClauses(s: string): string {
  return s
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^[,;]+|[,;]+$/g, '')
        .trim(),
    )
    .filter((part) => part !== '')
    .join(', ');
}

/**
 * v5 English `style_caption` sanitizer:
 * - strips age/gender/voice-identity words that fight speaker conditioning
 * - NEVER fills a Japanese template, NEVER converts `...` to `。`, and returns `''`
 *   for Japanese/Chinese captions (so JP registry/default captions never leak into v5)
 * - word/clause-boundary cap consistent with 256 tokens / 1000 chars (no 120-char mid-word cut).
 */
export function sanitizeV5StyleCaption(caption: string | undefined): string {
  if (caption === undefined) return '';
  const single = caption.replace(/\s+/g, ' ').trim();
  if (single === '') return '';
  const withoutIdentity = single
    .replace(CAPTION_IDENTITY_WORDS_EN_RE, ' ')
    .replace(CAPTION_IDENTITY_WORDS_JP_RE, '');
  if (V5_KANA_RE.test(withoutIdentity) || V5_HAN_RE.test(withoutIdentity)) return '';
  const cleaned = cleanCaptionClauses(withoutIdentity).replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '';
  return capV5CaptionText(cleaned);
}

/**
 * v5 `voice_caption` sanitizer (v5-rf only, never sent with reference audio):
 * Voice caption DESCRIBES who speaks (pitch, resonance, texture, age/gender impression),
 * so timbre words are KEPT here (unlike `style_caption`). Word/clause-boundary capped.
 */
export function sanitizeV5VoiceCaption(caption: string | undefined): string {
  if (caption === undefined) return '';
  const single = caption.replace(/\s+/g, ' ').trim();
  if (single === '') return '';
  const cleaned = cleanCaptionClauses(single);
  if (cleaned === '') return '';
  return capV5CaptionText(cleaned);
}

type V5CaptionBucket = 'high' | 'soft' | 'calm';

const HIGH_ENERGY_BUCKET_RE =
  /(?:生气|愤怒|激动|兴奋|恐惧|害怕|紧张|焦虑|\bangry\b|\banger\b|\bfurious\b|\bindignant\b|\bexasperated\b|\bexcited\b|\bfearful\b|\bafraid\b|\bscared\b|\bpanic(?:ked)?\b|\btense\b|\banxious\b|\bnervous\b|\burgent\b|\bshouting\b)/i;
const SOFT_BUCKET_RE =
  /(?:伤心|悲伤|疲惫|累|温柔|害羞|\bsad\b|\bsorrow\b|\btearful\b|\bdejected\b|\bweary\b|\btired\b|\bexhausted\b|\bsoft\b|\bwhisper\b|\bhushed\b|\bgentle\b|\btender\b|\bshy\b)/i;
const HIGH_ENERGY_CONFLICT_CLAUSE_RE =
  /\b(?:moderate|steady|even delivery|gentle natural tone|natural tone|slow pace)\b|温和|平稳|匀速|缓慢/i;

function resolveCaptionBucket(base: string, emotion: string): V5CaptionBucket {
  const probe = `${emotion} ${base}`;
  if (HIGH_ENERGY_BUCKET_RE.test(probe)) return 'high';
  if (SOFT_BUCKET_RE.test(probe)) return 'soft';
  return 'calm';
}

/**
 * Resolve v5 `style_caption` with clarity delivery profile:
 * - when `clarityEnabled`, merges clarity into `baseCaption` for BOTH English and
 *   Japanese bases, deduping comma clauses case-insensitively so `clear articulation`
 *   appears at most once
 * - high-energy bucket appends ONLY `clear articulation, intelligible diction` (no
 *   `moderate pace`, `steady, even delivery`, or `gentle natural tone`), filtering
 *   conflicting clauses out of `defaultStyleCaption`
 * - calm/neutral uses steady moderate pace + clear articulation; sad/weary/soft/whisper
 *   uses `clear articulation, natural phrasing`
 * - capped to ≤ 256 tokens and ≤ 1000 chars on clause/word boundaries (`...` untouched).
 */
export function resolveV5StyleCaption(
  baseCaption: string,
  opts: { clarityEnabled?: boolean; defaultStyleCaption?: string; emotion?: string },
): string {
  const base = baseCaption.replace(/\s+/g, ' ').trim();
  const customDefault = (opts.defaultStyleCaption ?? '').replace(/\s+/g, ' ').trim();

  if (opts.clarityEnabled !== true) {
    return capV5CaptionText(base !== '' ? base : customDefault);
  }

  const bucket = resolveCaptionBucket(base, opts.emotion ?? '');
  let clarity = '';
  if (customDefault !== '') {
    if (bucket === 'high') {
      const kept = customDefault
        .split(',')
        .map((c) => c.trim())
        .filter(
          (c) =>
            c !== '' &&
            !HIGH_ENERGY_CONFLICT_CLAUSE_RE.test(c) &&
            !/^(?:gentle|calm|soft)$/i.test(c),
        );
      const joinedProbe = kept.join(', ').toLowerCase();
      if (!joinedProbe.includes('clear articulation')) kept.push('clear articulation');
      if (!joinedProbe.includes('intelligible diction')) kept.push('intelligible diction');
      clarity = kept.join(', ');
    } else {
      clarity = customDefault;
    }
  } else {
    clarity =
      bucket === 'high'
        ? V5_HIGH_ENERGY_CLARITY_STYLE_CAPTION
        : bucket === 'soft'
          ? V5_SOFT_CLARITY_STYLE_CAPTION
          : DEFAULT_V5_CLARITY_STYLE_CAPTION;
  }

  const seen = new Set<string>();
  const mergedParts: string[] = [];
  for (const source of [base, clarity]) {
    for (const rawPart of source.split(/[,、]/)) {
      const part = rawPart.replace(/\s+/g, ' ').trim();
      if (part === '') continue;
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      mergedParts.push(part);
    }
  }
  return capV5CaptionText(mergedParts.join(', '));
}

// ---------------------------------------------------------------------------
// Prompt rule blocks — MF and RF strictly separated (no wrong cross-variant hints)
// ---------------------------------------------------------------------------

const V5_SHARED_TAG_RULES: readonly string[] = [
  '- Inline `[...]` tags MUST be lower case English: comma-separated tier-1 descriptors (joined with commas, or `and` between two) such as `[calm, composed]`, `[cheerful, energetic]`, `[furious, shouting]`, `[tearful, trembling]`, `[shy, hesitant]`, `[gentle, reassuring]`. Prefer multi-descriptor wordings such as `[dejected, breathy]` or `[tearful, trembling]` rather than a bare sad label.',
  '- Put ONE leading delivery tag per line where the delivery starts (at most 4 inline `[...]` tags per line, prefer 1–3). Delivery tags describe how words are spoken and stay in effect until the next delivery tag.',
  '- Scoped delivery tags for part of a line ONLY from these ALL 7 tags: `<soft>…</soft>`, `<whisper>…</whisper>`, `<emphasis>…</emphasis>`, `<stress>…</stress>`, `<slow>…</slow>`, `<fast>…</fast>`, `<forceful>…</forceful>` — always close every opened tag, never invent other scoped tags, and always use angle brackets (`<soft>`) rather than square brackets.',
  '- Tag order at the start: leading sound/event tags go OUTSIDE `<soft>`/`<whisper>` (`[soft breathy exhale]<soft>[teasing, breathy]…</soft>`); the delivery tag goes INSIDE `<soft>`/`<whisper>` (`<soft>[gentle, breathy]…</soft>`) and BEFORE `<forceful>`/`<fast>`/`<slow>` (`[furious, shouting]<forceful>…</forceful>`, never the reverse).',
  '- English sound/event tags at exact sound positions (start, end, or after `、` `…` `。` `！` `？`) you MAY use sparingly: `[pause]`, `[brief pause]`, `[soft inhalation]`, `[soft exhale]`, `[soft breathy sigh]`, `[soft breathy chuckle]`, `[soft breathy giggle]`, `[sharp gasp]`, `[gasp]`, `[laughing]`, `[chuckle]`. `[laughing through speech]` is a delivery tag, whereas `[laughing]` is a sound tag (pair with kana laughter like `あははは`). Stick to these listed sound wordings rather than inventing tag nouns.',
  '- NEVER output mood emoji, music-note symbols, or any other emoji/SSML/markup, and NEVER output Chinese/Japanese stage directions such as `【笑って】`, `（小声で）`, or square-bracketed Japanese labels, numeric-only tags like `[2026]`, or ASMR, NSFW, kissing, breathing-fetish, or moaning tags.',
  '- Clarity rules: write concise natural Japanese sentences, convert tricky or rare kanji readings to kana, convert the `×` symbol to `かける`, and write acronyms and numbers in Japanese kana (never Latin acronyms or bare digits in spoken text).',
];

/** v5-mf (MeanFlow, 4 steps, no CFG / no voice_caption) inline tag & style rules. */
export const V5_MF_TRANSLATE_RULES = [
  'Irodori-TTS v5-mf (MeanFlow, fixed 4 steps) inline tag & style rules (override JP caption style):',
  '- Model facts: this variant is a MeanFlow distilled model that always generates in 4 steps per line. Focus on Japanese spoken text, English inline tags, reference audio voice, and English `style_caption`; voice-identity captions and runtime guidance tuning do not apply here.',
  ...V5_SHARED_TAG_RULES,
  '- `ttsCaption` is sent as `style_caption`: write 1–3 short English style_caption delivery phrases (e.g. `warm, gentle tone, clear articulation` or `tense, hurried delivery, crisp consonants`), never Japanese prosody sentences and never age, gender, or voice identity.',
].join('\n');

/** v5-rf (standard RF, default 40 steps, optional voice_caption & CFG) inline tag & style rules. */
export const V5_RF_TRANSLATE_RULES = [
  'Irodori-TTS v5-rf (standard RF, default 40 steps) inline tag & style rules (override JP caption style):',
  '- Model facts: this variant is the standard RF model with default 40 steps (24 only when t_schedule_mode is nonuniform). It supports optional `voice_caption` (who speaks: pitch, resonance, texture; NEVER combined with reference audio `ref_wav`/`ref_wavs` — omit when reference audio is used) and `cfg_scale_*` guidance scales (`cfg_scale_text`, `cfg_scale_speaker`, `cfg_scale_voice`, `cfg_scale_style`, `cfg_scale_tag`); `style_caption` describes delivery and works with tags or reference audio.',
  ...V5_SHARED_TAG_RULES,
  '- `ttsCaption` is sent as `style_caption`: write 1–3 short English style_caption delivery phrases (e.g. `calm, measured delivery, clear articulation` or `bright, cheerful delivery`), never Japanese prosody sentences and never age, gender, or voice identity.',
].join('\n');

/** Select MF vs RF translate rules block for a v5 variant. */
export function v5TranslateRulesForVariant(variant?: string): string {
  return isIrodoriV5Mf(variant) ? V5_MF_TRANSLATE_RULES : V5_RF_TRANSLATE_RULES;
}

export const V5_MF_VOICE_DIRECTION_RULES = [
  'Irodori-TTS v5-mf (MeanFlow, fixed 4 steps) voice direction rules (override JP-only caption rules):',
  '- Write `ttsCaption` as concise English `style_caption` delivery phrases (1–3 short comma-separated phrases), never Japanese prosody sentences.',
  '- Include clear articulation / intelligible diction when appropriate, plus the specific mood or pacing (e.g. `warm, gentle tone, clear articulation` or `quiet, restrained delivery, crisp consonants`).',
  '- Describe delivery only; never mention age, gender, or voice identity, and never use ASMR/NSFW tags or emoji.',
].join('\n');

export const V5_RF_VOICE_DIRECTION_RULES = [
  'Irodori-TTS v5-rf (standard RF, default 40 steps) voice direction rules (override JP-only caption rules):',
  '- Write `ttsCaption` as concise English `style_caption` delivery phrases (1–3 short comma-separated phrases) describing how the line is spoken, never Japanese prosody sentences.',
  '- Include clear articulation when appropriate plus specific mood/pacing (e.g. `angry, forceful delivery, clear articulation` for angry lines or `soft, tender delivery, natural phrasing` for quiet lines); do not add slow/moderate-pace wording to high-energy lines.',
  '- Describe delivery only in `ttsCaption` (`style_caption`); voice_caption timbre descriptions and cfg_scale_* tuning belong to request settings, never age, gender, or voice identity inside `ttsCaption`, and never ASMR/NSFW tags.',
].join('\n');

/** Select MF vs RF voice-direction rules block for a v5 variant. */
export function v5VoiceDirectionRulesForVariant(variant?: string): string {
  return isIrodoriV5Mf(variant) ? V5_MF_VOICE_DIRECTION_RULES : V5_RF_VOICE_DIRECTION_RULES;
}
