/**
 * Irodori-TTS v5-Small-MF (4-step MeanFlow, no CFG, no LoRA) tag helpers.
 *
 * v5 replaces Japanese `caption` prosody with `style_caption` and uses inline
 * English `[...]` mood tags plus balanced safe scoped XML tags (`<soft>…</soft>`).
 * Kept dependency-free so transport and AI translation layers can both import it.
 */

export const IRODORI_V5_VARIANTS = ['v5-mf', 'v5_mf', 'v5-small-mf'] as const;
export const IRODORI_V5_RF_VARIANTS = ['v5', 'v5-rf', 'v5_rf', 'v5-small'] as const;

/** Returns `true` for any supported v5-Small-MF variant alias. */
export function isIrodoriV5Mf(variant?: string): boolean {
  return (
    variant !== undefined && (IRODORI_V5_VARIANTS as readonly string[]).includes(variant.trim())
  );
}

/** Returns `true` for the non-MeanFlow v5-Small-RF variant or any of its aliases. */
export function isIrodoriV5Rf(variant?: string): boolean {
  return (
    variant !== undefined && (IRODORI_V5_RF_VARIANTS as readonly string[]).includes(variant.trim())
  );
}

/** Returns `true` for either v5-Small variant (MeanFlow or RF). */
export function isIrodoriV5(variant?: string): boolean {
  return isIrodoriV5Mf(variant) || isIrodoriV5Rf(variant);
}

export const DEFAULT_EMOTION_V5_TAGS: Readonly<Record<string, string>> = {
  平静: '[calm, natural]',
  开心: '[cheerful, energetic]',
  生气: '[irritated, firm]',
  伤心: '[sad, soft]',
  害羞: '[shy, hesitant]',
  惊讶: '[startled, breathy]',
  温柔: '[soft, gentle]',
  紧张: '[tense, nervous]',
  焦虑: '[anxious, uneasy]',
  害怕: '[scared, hesitant]',
  恐惧: '[fearful, trembling]',
  担忧: '[worried, soft]',
  担心: '[worried, soft]',
  得意: '[proud, confident]',
  骄傲: '[proud, confident]',
  疲惫: '[tired, low-energy]',
  累: '[tired, low-energy]',
  激动: '[excited, energetic]',
  兴奋: '[excited, energetic]',
  认真: '[serious, focused]',
  严肃: '[serious, firm]',
  调侃: '[playful, teasing]',
  戏谑: '[playful, teasing]',
  失落: '[downcast, soft]',
  低落: '[downcast, soft]',
  困惑: '[confused, hesitant]',
  疑惑: '[puzzled, hesitant]',
  委屈: '[hurt, soft]',
  calm: '[calm, natural]',
  natural: '[calm, natural]',
  happy: '[cheerful, energetic]',
  cheerful: '[cheerful, energetic]',
  angry: '[irritated, firm]',
  irritated: '[irritated, firm]',
  sad: '[sad, soft]',
  shy: '[shy, hesitant]',
  surprised: '[startled, breathy]',
  startled: '[startled, breathy]',
  gentle: '[soft, gentle]',
  tender: '[soft, gentle]',
  soft: '[soft, gentle]',
  nervous: '[tense, nervous]',
  tense: '[tense, nervous]',
  anxious: '[anxious, uneasy]',
  scared: '[scared, hesitant]',
  afraid: '[scared, hesitant]',
  fearful: '[fearful, trembling]',
  worried: '[worried, soft]',
  proud: '[proud, confident]',
  confident: '[proud, confident]',
  tired: '[tired, low-energy]',
  weary: '[tired, low-energy]',
  exhausted: '[tired, low-energy]',
  excited: '[excited, energetic]',
  serious: '[serious, focused]',
  focused: '[serious, focused]',
  playful: '[playful, teasing]',
  teasing: '[playful, teasing]',
  downcast: '[downcast, soft]',
  disappointed: '[downcast, soft]',
  confused: '[confused, hesitant]',
  puzzled: '[puzzled, hesitant]',
  hurt: '[hurt, soft]',
};

/** English aliases paired with their canonical Chinese bucket. */
const EMOTION_ALIASES: Readonly<Record<string, string>> = {
  calm: '平静',
  natural: '平静',
  happy: '开心',
  cheerful: '开心',
  angry: '生气',
  irritated: '生气',
  sad: '伤心',
  shy: '害羞',
  surprised: '惊讶',
  startled: '惊讶',
  gentle: '温柔',
  tender: '温柔',
  soft: '温柔',
  nervous: '紧张',
  tense: '紧张',
  anxious: '焦虑',
  scared: '害怕',
  afraid: '害怕',
  fearful: '恐惧',
  worried: '担忧',
  proud: '得意',
  confident: '得意',
  tired: '疲惫',
  weary: '疲惫',
  exhausted: '疲惫',
  excited: '兴奋',
  serious: '认真',
  focused: '认真',
  playful: '调侃',
  teasing: '调侃',
  downcast: '失落',
  disappointed: '失落',
  confused: '困惑',
  puzzled: '疑惑',
  hurt: '委屈',
};

/** Scoped XML tags supported by v5-Small-MF (`<tag>spoken text</tag>`). */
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
const SCOPED_TAG_NAME_PATTERN = SAFE_SCOPED_V5_TAGS.join('|');
const LEADING_SCOPED_TAG_RE = new RegExp(`^<(?:${SCOPED_TAG_NAME_PATTERN})>`);

/** Blocks ASMR / NSFW / suggestive delivery keywords inside tags. */
export const UNSAFE_V5_TAG_RE =
  /\b(?:nsfw|asmr|erotic|sexual|sensual|seductive|aroused|orgasm|climax(?:es|ing)?|moan(?:s|ing)?|groan(?:s|ing)?|pant(?:s|ing)?|kiss(?:es|ing)?|lick(?:s|ing)?|slurp(?:s|ing)?|saliva|wet|mouth sound|lip smack|suck(?:s|ing)?|ear clean(?:ing)?|ear teasing|ear blowing|nibble(?:s|ing)?|coaxing|intimate|overwhelmed|pleading|fetish)\b/i;

const SAFE_SQUARE_TAG_RE = /^[A-Za-z][A-Za-z0-9 ,'-]*$/;
const NON_ASCII_RE = /[^\x20-\x7e]/;
const MAX_V5_SQUARE_TAGS = 4;

function hasLeadingV5Tag(text: string): boolean {
  return text.startsWith('[') || LEADING_SCOPED_TAG_RE.test(text);
}

export function defaultV5TagForEmotion(emotion?: string): string {
  const raw = emotion?.trim() ?? '';
  if (raw === '') return DEFAULT_EMOTION_V5_TAGS['平静']!;
  const key = raw.toLowerCase();

  // Negation MUST run before substring matching ("不开心" contains "开心").
  if (/不(?:开心|高兴)|not\s+(?:happy|cheerful)/i.test(key)) {
    return DEFAULT_EMOTION_V5_TAGS['伤心']!;
  }
  if (/不(?:生气|害羞)|not\s+(?:angry|shy)/i.test(key)) {
    return DEFAULT_EMOTION_V5_TAGS['平静']!;
  }

  if (DEFAULT_EMOTION_V5_TAGS[key] !== undefined) {
    return DEFAULT_EMOTION_V5_TAGS[key];
  }
  const alias = EMOTION_ALIASES[key];
  if (alias !== undefined) return DEFAULT_EMOTION_V5_TAGS[alias]!;

  const candidates = [
    ...Object.keys(DEFAULT_EMOTION_V5_TAGS),
    ...Object.keys(EMOTION_ALIASES),
  ].sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    if (key.includes(candidate)) {
      const mapped = EMOTION_ALIASES[candidate] ?? candidate;
      return DEFAULT_EMOTION_V5_TAGS[mapped] ?? DEFAULT_EMOTION_V5_TAGS['平静']!;
    }
  }
  return DEFAULT_EMOTION_V5_TAGS['平静']!;
}

function normalizeSquareTag(inner: string): string {
  const normalized = inner.trim().replace(/\s+/g, ' ');
  if (normalized === '' || normalized.length > 80) return '';
  if (NON_ASCII_RE.test(normalized)) return '';
  if (!SAFE_SQUARE_TAG_RE.test(normalized)) return '';
  const keywordProbe = normalized.replace(/[-_]/g, ' ');
  if (UNSAFE_V5_TAG_RE.test(keywordProbe)) return '';
  return `[${normalized}]`;
}

/**
 * Sanitize Japanese v5 text:
 * - keep up to 4 safe English `[...]` inline tags
 * - keep balanced `<soft>…</soft>`-style safe scoped tags (inner text sanitized)
 * - strip Chinese stage directions (`【…】`, `（…）`, Han-only `(…)`), ASMR/unsafe
 *   tags, unknown/unclosed XML tags, and stray brackets
 * - optionally prepend `defaultV5TagForEmotion(emotion)` when no leading tag exists
 */
export function sanitizeV5TaggedText(
  text: string,
  opts?: { emotion?: string; ensureLeadingTag?: boolean },
): string {
  const squareStore: string[] = [];
  const scopedStore: string[] = [];

  const cleanFragment = (fragment: string): string => {
    let s = fragment
      .replace(/【[^】]*】/g, '')
      .replace(/（[^（）]*）/g, '')
      .replace(/\([^()]*\p{Script=Han}[^()]*\)/gu, '');

    s = s.replace(/\[([^[\]]*)\]/g, (_match, inner: string) => {
      const tag = normalizeSquareTag(inner);
      if (tag === '' || squareStore.length >= MAX_V5_SQUARE_TAGS) return '';
      const idx = squareStore.length;
      squareStore.push(tag);
      return `\uE000Q${idx}\uE001`;
    });

    // Strip any unknown / unclosed XML tag markup and stray angle/square brackets.
    s = s.replace(/<\/?[A-Za-z][^>]*>/g, '').replace(/[<>[\]]/g, '');
    return s.replace(/[ \t]+/g, ' ').trim();
  };

  // Protect balanced safe scoped tags before generic XML stripping.
  const scopedRe = new RegExp(`<(${SCOPED_TAG_NAME_PATTERN})>([\\s\\S]*?)<\\/\\1>`, 'g');
  let working = text.replace(scopedRe, (_match, tag: string, inner: string) => {
    if (!SAFE_SCOPED_SET.has(tag)) return inner;
    const cleanedInner = cleanFragment(inner);
    if (cleanedInner === '') return '';
    const idx = scopedStore.length;
    scopedStore.push(`<${tag}>${cleanedInner}</${tag}>`);
    return `\uE002S${idx}\uE003`;
  });

  working = cleanFragment(working);
  // Tidy spaces between adjacent tags / before Japanese text left by stripping.
  working = working
    .replace(/\uE001\s+/g, '\uE001')
    .replace(/\s+\uE000/g, '\uE000')
    .trim();

  const startsWithTag =
    working.startsWith('\uE000Q0\uE001') || working.startsWith('\uE002S0\uE003');
  const ensureLeading = opts?.ensureLeadingTag ?? opts?.emotion !== undefined;
  if (ensureLeading && !startsWithTag && squareStore.length > MAX_V5_SQUARE_TAGS - 1) {
    // Reserve one slot for the fallback tag so the final tag count stays <= 4.
    for (let idx = MAX_V5_SQUARE_TAGS - 1; idx < squareStore.length; idx += 1) {
      working = working.replace(`\uE000Q${idx}\uE001`, '');
    }
    squareStore.length = MAX_V5_SQUARE_TAGS - 1;
  }

  let out = working
    .replace(/\uE002S(\d+)\uE003/g, (_m, i: string) => scopedStore[Number(i)] ?? '')
    .replace(/\uE000Q(\d+)\uE001/g, (_m, i: string) => squareStore[Number(i)] ?? '');

  if (ensureLeading && !hasLeadingV5Tag(out)) {
    out = `${defaultV5TagForEmotion(opts?.emotion)}${out}`;
  }
  return out;
}

export const DEFAULT_V5_CLARITY_STYLE_CAPTION =
  'steady, even delivery at a moderate pace, clear articulation, gentle natural tone';

/** Resolve v5 `style_caption`, optionally appending the clarity delivery profile. */
export function resolveV5StyleCaption(
  baseCaption: string,
  opts: { clarityEnabled?: boolean; defaultStyleCaption?: string },
): string {
  const base = baseCaption.trim();
  if (opts.clarityEnabled !== true) return base;
  const clarity = (opts.defaultStyleCaption ?? '').trim() || DEFAULT_V5_CLARITY_STYLE_CAPTION;
  if (base === '') return clarity;
  return base.includes(clarity) ? base : `${base}, ${clarity}`;
}

export const V5_MF_TRANSLATE_RULES = [
  'Irodori-TTS v5-Small-MF inline tag rules (override caption/emoji tag style):',
  '- Prefix `jpText` with ONE short English mood tag in square brackets, e.g. `[calm, natural]`, `[cheerful, energetic]`, `[irritated, firm]`, `[sad, soft]`, `[shy, hesitant]`, `[startled, breathy]`.',
  '- Inline tags MUST be English only inside `[...]` (comma-separated adjectives or short English vocal/delivery phrases); use AT MOST 4 inline `[...]` tags per line (prefer 1–3 tags/line).',
  '- Optional scoped delivery tags for part of a line ONLY from these ALL 7 tags: `<soft>…</soft>`, `<whisper>…</whisper>`, `<emphasis>…</emphasis>`, `<stress>…</stress>`, `<slow>…</slow>`, `<fast>…</fast>`, `<forceful>…</forceful>` — always close every opened tag.',
  '- Tier-1 English event/delivery tags you MAY use sparingly: `[pause]`, `[brief pause]`, `[soft inhalation]`, `[soft exhale]`, `[soft breathy chuckle]`, `[soft breathy giggle]`, `[sharp gasp]`, `[soft breathy sigh]`, `[gentle, reassuring]`, `[calm narrative tone]`.',
  '- NEVER output mood emoji, Chinese/Japanese stage directions such as `【笑って】`, `（小声で）`, or `[笑顔]`, and NEVER use ASMR, NSFW, kissing, breathing-fetish, or moaning tags.',
  '- Clarity rules: write concise natural Japanese sentences, convert tricky or rare kanji readings to kana, convert the `×` symbol to `かける`, and write acronyms and numbers in Japanese kana (never Latin acronyms or bare digits in spoken text).',
  '- Do NOT rely on mood emoji for delivery; keep `ttsCaption` as a short English style caption with clear articulation (sent as `style_caption`).',
].join('\n');

export const V5_MF_VOICE_DIRECTION_RULES = [
  'Irodori-TTS v5-Small-MF voice direction rules (override JP-only caption rules):',
  '- Write `ttsCaption` as concise English `style_caption` delivery phrases (1–3 short comma-separated phrases), never Japanese prosody sentences.',
  '- Include clear articulation / even intelligible delivery when appropriate, plus the specific mood or pacing (e.g. `warm, gentle tone, clear articulation` or `quiet, restrained delivery, crisp consonants`).',
  '- Describe delivery only; never mention age, gender, or voice identity, and never use ASMR/NSFW tags.',
].join('\n');
