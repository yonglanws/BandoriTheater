/**
 * 3-stage isolated Bandori AI harness (doc 05 §5.1).
 *
 * ```
 * Stage 1  Planner / outline (LLM) — isolated from raw asset lists
 * Stage 2  Deterministic asset resolver (NO LLM-hallucinated ids)
 *          · extractPromptMentionedModels + absentRanges masking
 *          · EXPLICIT_OUTFIT_RULES outfit locks
 *          · NO_BGM_REQUEST_RE silence lock
 *          · per-character motion / expression allow-lists
 * Stage 3  Directed script writer (LLM) with RAG exemplars
 * Stage 4  BandoriOfficialLinter + bounded self-repair loop
 * ```
 *
 * Every stage hands the next one a *locked* structure: the planner never sees
 * an asset id, the writer never invents one, and the linter's deterministic
 * repairs run before the LLM is asked to fix anything.
 */
import {
  EMOTION_ICONS,
  STORY_SCRIPT_FORMAT,
  TELOP_DEFAULT_SEC,
  StoryBeatSchema,
  parseStoryScript,
  type AppearCharacter,
  type StageSlot,
  type StoryBeat,
  type StoryScript,
} from '../../common/storySchema.js';
import { getCharacterProfile } from '../../common/bandori/characters.js';
import { CHARACTER_PROFILES } from '../../common/bandori/characters.js';
import {
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
import type { LlmClient, LlmMessage } from './llmClient.js';
import {
  DEFAULT_MAX_ON_STAGE,
  OFFICIAL_PACING,
  buildPlannerMessages,
  buildRepairMessages,
  buildScriptMessages,
  buildVoiceBible,
  estimateLineCountForDuration,
  type StoryLanguage,
} from './prompts.js';
import { dialoguePersonaPrompt, type PersonaEntry } from './personas.js';
import type { BandoriRagRetriever } from '../rag/retriever.js';
import type { ChunkMetadata, VectorFilter, VectorSearchHit } from '../rag/vectorIndex.js';

// ---------------------------------------------------------------------------
// Plan / asset types
// ---------------------------------------------------------------------------

export type OutfitClass = 'live' | 'school' | 'practice' | 'casual';

export interface PlanLock {
  readonly kind: 'no_bgm' | 'outfit' | 'cast' | 'absent' | 'max_on_stage' | 'era' | 'language';
  readonly detail: string;
}

export interface StagedPlanCastMember {
  readonly characterId: number;
  readonly displayName: string;
  readonly costumeType: string;
  /** Primary stage slot (3 left / 4 center / 7 right). */
  readonly slot: number;
  readonly bandId?: number;
}

export interface StagedPlanScene {
  readonly id: string;
  readonly title: string;
  readonly mood: string;
  readonly bgId: string;
  readonly bgBundle: string;
  readonly telop?: string;
  /** `null` means silence (`00_Muon`). */
  readonly bgm: string | null;
  readonly characterIds: readonly number[];
  readonly beats: readonly string[];
  readonly lineBudget: number;
}

export interface StagedPlan {
  readonly title: string;
  readonly logline?: string;
  readonly language: StoryLanguage;
  readonly era: string;
  readonly bandIds: readonly number[];
  readonly cast: readonly StagedPlanCastMember[];
  readonly scenes: readonly StagedPlanScene[];
  readonly targetLineCount: number;
  readonly allowEnsembleWide: boolean;
  readonly noBgm: boolean;
  readonly locks: readonly PlanLock[];
}

export interface RagExemplar {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly kind: string;
  readonly scenarioId: string;
  readonly metadata: ChunkMetadata;
}

export interface BackgroundChoice {
  readonly bgId: string;
  readonly bundleKey: string;
  readonly label?: string;
  readonly moodTags?: readonly string[];
}

export interface BgmChoice {
  readonly id: string;
  readonly title?: string;
  readonly moodTags?: readonly string[];
}

export interface ModelAssetChoice {
  readonly motions: readonly string[];
  readonly expressions: readonly string[];
  readonly idleExpressionName?: string;
}

/** Everything Stage 2 is allowed to resolve ids from. */
export interface StagedAssetCatalog {
  readonly backgrounds?: readonly BackgroundChoice[];
  readonly bgm?: readonly BgmChoice[];
  readonly se?: readonly string[];
  /** Keyed by `costumeType` (`bundleKey`, preferred) or legacy numeric `characterId`. */
  readonly models?: Readonly<Record<string | number, ModelAssetChoice>>;
  /** Per-character outfit bundle keys (`036_casual-2023`, …). */
  readonly outfits?: Readonly<Record<number, readonly string[]>>;
  readonly displayNames?: Readonly<Record<number, string>>;
}

export interface ResolvedPlanAssets {
  readonly backgroundIds: readonly string[];
  readonly bgBundles: Readonly<Record<string, string>>;
  readonly bgmIds: readonly string[];
  readonly allowedMotions: Readonly<Record<number, readonly string[]>>;
  readonly allowedExpressions: Readonly<Record<number, readonly string[]>>;
  readonly costumes: Readonly<Record<number, string>>;
}

/** Fallback clips used when no Live2D model manifest is available. */
export const DEFAULT_ALLOWED_MOTIONS: readonly string[] = [
  'idle01',
  'nf01',
  'nf02',
  'nf03',
  'nf04',
  'nf05',
  'nnf01',
  'nnf02',
  'nnf03',
  'nnf04',
  'nnf05',
  'smile01',
  'smile02',
  'surprised01',
  'serious01',
  'sad01',
];

export const DEFAULT_ALLOWED_EXPRESSIONS: readonly string[] = [
  'default',
  'smile01',
  'sad01',
  'serious01',
  'surprised01',
];

// ---------------------------------------------------------------------------
// Prompt locks: NO_BGM, explicit outfits, absentRanges
// ---------------------------------------------------------------------------

/** 「不要/别加/… 背景音乐」, 「无 bgm」, 「静音纯人声」, 「纯人声无配乐」. */
export const NO_BGM_REQUEST_RE =
  /(?:不要|别|別|不用|关闭|關閉|关掉|關掉|去掉|移除)(?:加|放|用|配|播)?\s*(?:背景音乐|背景音樂|背景音乐声|配乐|配樂|bgm)|(?:无|無)\s*bgm|静音纯人声|純人聲|纯人声无配乐|純人聲無配樂/i;

export interface ExplicitOutfitRule {
  readonly outfitClass: OutfitClass;
  /** Prompt wording that requests this outfit class. */
  readonly request: RegExp;
  /** Bundle-key pattern that satisfies the request. */
  readonly match: RegExp;
}

/** Regex-locked outfit classes (matches both `live_*` and real `001_live_*` bundle keys). */
export const EXPLICIT_OUTFIT_RULES: readonly ExplicitOutfitRule[] = [
  {
    outfitClass: 'live',
    request: /演出服|打歌服|live服|舞台服|队服|隊服/i,
    match: /(?:^|_)live_/i,
  },
  {
    outfitClass: 'school',
    request: /校服|制服|水手服|学园服|學園服/,
    match: /(?:^|_)school_/i,
  },
  {
    outfitClass: 'practice',
    request: /练习服|練習服|排练服|排練服|运动服|運動服|体操服|體操服/,
    match: /(?:lesson|practice|sport|jersey|training)/i,
  },
  {
    outfitClass: 'casual',
    request: /私服|便服|日常服/,
    match: /(?:^|_)casual(?:[_-]|$)/i,
  },
];

/** Phrases that turn a following name mention into an *absent* mention. */
export const ABSENT_MENTION_PREFIX_RE =
  /(?:聊起|聊到|谈起|談起|谈到|談到|提到|提起|回想起|想起|回忆|回憶|关于|關於|不像|参考|參考|例如|比如|譬如)/;

export interface AbsentRange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Merge overlapping ranges, sorted by start offset. */
export function mergeRanges(ranges: readonly AbsentRange[]): AbsentRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: AbsentRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, range.end),
        text: last.text,
      };
      continue;
    }
    merged.push(range);
  }
  return merged;
}

function overlapsRanges(start: number, end: number, ranges: readonly AbsentRange[]): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

/**
 * Find name mentions that are preceded by an absent-mention phrase
 * (`聊起千早爱音` → the whole name becomes an `absentRange`).
 *
 * Terms are matched longest-first so a masked full name blocks its shorter
 * given-name substring from falsely forcing the character onstage.
 */
const ASCII_LETTER_RE = /[a-zA-Z]/;

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find non-overlapping occurrences of a mention term. Terms containing Latin letters
 * use ASCII word boundaries (`(?<![a-zA-Z])…(?![a-zA-Z])`) + case-insensitive `gi` so
 * English given names like `Ran` match `"Ran said"`/`"Ran!"`/`"ran"` but never
 * `"the grand plan for orange juice"` or `"Rana"`. Pure CJK terms keep `indexOf` matching.
 */
function findMentionTermOccurrences(
  prompt: string,
  term: string,
): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  if (term.length === 0) return out;
  if (ASCII_LETTER_RE.test(term)) {
    const re = new RegExp(`(?<![a-zA-Z])${escapeRegExpLiteral(term)}(?![a-zA-Z])`, 'gi');
    for (const m of prompt.matchAll(re)) {
      const start = m.index ?? 0;
      out.push({ start, end: start + m[0].length });
    }
    return out;
  }
  let from = 0;
  for (;;) {
    const index = prompt.indexOf(term, from);
    if (index < 0) break;
    from = index + term.length;
    out.push({ start: index, end: index + term.length });
  }
  return out;
}

export function computeAbsentRanges(
  prompt: string,
  terms: readonly string[],
  prefixWindow = 6,
): AbsentRange[] {
  const sorted = [...new Set(terms)].sort((a, b) => b.length - a.length);
  const ranges: AbsentRange[] = [];
  for (const term of sorted) {
    if (term.length < 2) continue;
    for (const { start, end } of findMentionTermOccurrences(prompt, term)) {
      const before = prompt.slice(Math.max(0, start - prefixWindow), start);
      if (ABSENT_MENTION_PREFIX_RE.test(before)) {
        ranges.push({ start, end, text: term });
      }
    }
  }
  return mergeRanges(ranges);
}

/** Single-kanji Bandori given names safe to match without false-hitting prose (excludes 心/彩/巴). */
const SAFE_SINGLE_CHAR_NAMES = new Set(['灯', '燈', '睦', '薰', '薫', '兰', '蘭', '鸫']);

/** All name surfaces that can identify a character in a prompt. */
export function characterMentionTerms(characterId: number): string[] {
  const profile = getCharacterProfile(characterId);
  if (profile === undefined) return [];
  const terms = new Set<string>();
  const add = (value: string | undefined, allowSingle = false): void => {
    if (value === undefined) return;
    const trimmed = value.trim();
    if (trimmed.length >= 2 || (allowSingle && SAFE_SINGLE_CHAR_NAMES.has(trimmed))) {
      terms.add(trimmed);
    }
    const compact = trimmed.replace(/[\s\u3000]+/g, '');
    if (compact.length >= 2 || (allowSingle && SAFE_SINGLE_CHAR_NAMES.has(compact))) {
      terms.add(compact);
    }
  };
  add(profile.name.cn);
  add(profile.name.jp);
  add(profile.name.en.replace(/\(.*?\)/g, '').trim());

  const cnParts = profile.name.cn.split(/[\s\u3000]+/).filter((part) => part.length > 0);
  add(cnParts[cnParts.length - 1], true);
  const jpParts = profile.name.jp.split(/[\s\u3000]+/).filter((part) => part.length > 0);
  add(jpParts[jpParts.length - 1], true);
  const enParts = profile.name.en
    .replace(/\(.*?\)/g, '')
    .split(/\s+/)
    .filter((part) => part.length > 0);
  add(enParts[0]);
  return [...terms];
}

export interface PromptMentionResult {
  /** Characters explicitly mentioned (absent mentions masked out). */
  readonly characterIds: readonly number[];
  /** Characters mentioned only inside an absent range (`聊起千早爱音`). */
  readonly absentCharacterIds: readonly number[];
  /** Per-character outfit class requested in the prompt. */
  readonly outfits: Readonly<Record<number, OutfitClass>>;
  /** Outfit class requested without a specific character attached. */
  readonly outfitClass?: OutfitClass;
  readonly noBgm: boolean;
  readonly absentRanges: readonly AbsentRange[];
}

interface MentionHit {
  readonly characterId: number;
  readonly start: number;
  readonly end: number;
  readonly absent: boolean;
}

/**
 * Extract which Live2D models the prompt explicitly asks for.
 *
 * `absentRanges` masking runs first (longest term first) so `聊起千早爱音`
 * never forces Anon onstage through its shorter `爱音` substring.
 */
export function extractPromptMentionedModels(
  prompt: string,
  candidateIds?: readonly number[],
): PromptMentionResult {
  const ids = candidateIds ?? CHARACTER_PROFILES.map((profile) => profile.id);
  const termEntries: Array<{ term: string; characterId: number }> = [];
  for (const characterId of ids) {
    for (const term of characterMentionTerms(characterId)) termEntries.push({ term, characterId });
  }
  termEntries.sort((a, b) => b.term.length - a.term.length || a.characterId - b.characterId);

  const absentRanges = computeAbsentRanges(
    prompt,
    termEntries.map((entry) => entry.term),
  );

  const hits: MentionHit[] = [];
  for (const entry of termEntries) {
    for (const { start, end } of findMentionTermOccurrences(prompt, entry.term)) {
      hits.push({
        characterId: entry.characterId,
        start,
        end,
        absent: overlapsRanges(start, end, absentRanges),
      });
    }
  }

  const mentioned = new Map<number, number>();
  const absent = new Map<number, number>();
  for (const hit of hits) {
    const bucket = hit.absent ? absent : mentioned;
    const previous = bucket.get(hit.characterId);
    if (previous === undefined || hit.start < previous) bucket.set(hit.characterId, hit.start);
  }
  for (const characterId of mentioned.keys()) absent.delete(characterId);

  const outfitClass = detectOutfitClass(prompt);
  const outfits: Record<number, OutfitClass> = {};
  if (outfitClass !== undefined) {
    for (const characterId of mentioned.keys()) outfits[characterId] = outfitClass;
  }

  return {
    characterIds: [...mentioned.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id),
    absentCharacterIds: [...absent.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id),
    outfits,
    ...(outfitClass === undefined ? {} : { outfitClass }),
    noBgm: NO_BGM_REQUEST_RE.test(prompt),
    absentRanges,
  };
}

/** First matching `EXPLICIT_OUTFIT_RULES` class for a prompt. */
export function detectOutfitClass(prompt: string): OutfitClass | undefined {
  for (const rule of EXPLICIT_OUTFIT_RULES) {
    if (rule.request.test(prompt)) return rule.outfitClass;
  }
  return undefined;
}

/** Regex for an outfit class (`/^live_/i`, …); `undefined` when unknown. */
export function outfitMatcher(outfitClass: OutfitClass): RegExp | undefined {
  return EXPLICIT_OUTFIT_RULES.find((rule) => rule.outfitClass === outfitClass)?.match;
}

// ---------------------------------------------------------------------------
// Stage 2 — deterministic plan normalisation + locks
// ---------------------------------------------------------------------------

export interface PlannerOutlineScene {
  readonly title?: string;
  readonly mood?: string;
  readonly locationHint?: string;
  readonly beats?: readonly string[];
  readonly lineBudget?: number;
  readonly characterIds?: readonly number[];
}

export interface PlannerOutline {
  readonly title?: string;
  readonly logline?: string;
  readonly moodArc?: readonly string[];
  readonly castIds?: readonly number[];
  readonly scenes?: readonly PlannerOutlineScene[];
}

export interface NormalizePlanContext {
  readonly prompt: string;
  readonly language: StoryLanguage;
  readonly era: string;
  readonly bandIds: readonly number[];
  readonly targetLineCount: number;
  readonly maxOnStage: number;
  readonly catalog: StagedAssetCatalog;
  readonly mentions: PromptMentionResult;
}

function knownCharacterId(value: number): boolean {
  return Number.isInteger(value) && getCharacterProfile(value) !== undefined;
}

function displayNameFor(characterId: number, catalog: StagedAssetCatalog): string {
  const override = catalog.displayNames?.[characterId];
  if (override !== undefined && override !== '') return override;
  const profile = getCharacterProfile(characterId);
  if (profile === undefined) return `#${characterId}`;
  const cnGiven = profile.name.cn.split(/[\s\u3000]+/).filter((part) => part.length > 0);
  return cnGiven[cnGiven.length - 1] ?? profile.name.cn;
}

function defaultCostumeFor(characterId: number, catalog: StagedAssetCatalog): string {
  const available = catalog.outfits?.[characterId];
  if (available !== undefined && available.length > 0) return available[0] as string;
  const profile = getCharacterProfile(characterId);
  if (profile === undefined) return `${characterId}_casual-2023`;
  const padded = String(characterId).padStart(3, '0');
  const suffix = profile.bandId === 45 || profile.bandId === 46 ? '-2023' : '-2023';
  return `${padded}_casual${suffix}`;
}

function slotForIndex(index: number, total: number): number {
  if (total <= 1) return 4;
  if (total === 2) return index === 0 ? 3 : 7;
  return [3, 4, 7][index] ?? 4;
}

function toStageSlot(value: number): StageSlot {
  return clampInt(value, 0, 8) as StageSlot;
}

function defaultBackground(catalog: StagedAssetCatalog): BackgroundChoice {
  const first = catalog.backgrounds?.[0];
  return first ?? { bgId: 'bg00001', bundleKey: 'bg/scenario0' };
}

function moodMatches(tags: readonly string[] | undefined, mood: string): boolean {
  if (tags === undefined || tags.length === 0) return false;
  const needle = mood.toLowerCase();
  return tags.some((tag) => tag.toLowerCase().includes(needle));
}

/** Pick a background for a scene from the catalog (deterministic). */
export function pickBackground(
  catalog: StagedAssetCatalog,
  mood: string,
  locationHint: string | undefined,
  usedBgIds: readonly string[],
): BackgroundChoice {
  const backgrounds = catalog.backgrounds ?? [];
  if (backgrounds.length === 0) return defaultBackground(catalog);
  const hint = (locationHint ?? '').trim();
  if (hint !== '') {
    const byLabel = backgrounds.find(
      (background) =>
        (background.label ?? '').includes(hint) || hint.includes(background.label ?? '\u0000'),
    );
    if (byLabel !== undefined) return byLabel;
  }
  const unused = backgrounds.filter((background) => !usedBgIds.includes(background.bgId));
  const pool = unused.length > 0 ? unused : backgrounds;
  const byMood = pool.find((background) => moodMatches(background.moodTags, mood));
  return byMood ?? (pool[0] as BackgroundChoice);
}

/** Pick a BGM for a scene from the catalog (deterministic, mood-tagged). */
export function pickBgm(
  catalog: StagedAssetCatalog,
  mood: string,
  usedBgmIds: readonly string[],
): string | null {
  const bgm = catalog.bgm ?? [];
  if (bgm.length === 0) return null;
  const unused = bgm.filter((choice) => !usedBgmIds.includes(choice.id));
  const pool = unused.length > 0 ? unused : bgm;
  const byMood = pool.find((choice) => moodMatches(choice.moodTags, mood));
  return (byMood ?? pool[0])?.id ?? null;
}

function uniqueIds(values: readonly number[]): number[] {
  return [...new Set(values)];
}

/**
 * Turn a (possibly malformed) Stage 1 outline into a locked `StagedPlan`.
 *
 * Cast selection is deterministic: explicitly mentioned (non-absent)
 * characters win, then the outline's own cast, then band members; everything
 * is capped at `maxOnStage` and absent mentions are dropped.
 */
export function normalizeCastPlan(
  outline: PlannerOutline,
  context: NormalizePlanContext,
): StagedPlan {
  const mentioned = context.mentions.characterIds.filter(knownCharacterId);
  const absent = new Set(context.mentions.absentCharacterIds);
  const outlineCast = (outline.castIds ?? []).filter(
    (id) => knownCharacterId(id) && !absent.has(id),
  );
  const sceneCast = (outline.scenes ?? []).flatMap((scene) => scene.characterIds ?? []);
  const bandMembers = context.bandIds.flatMap((bandId) =>
    CHARACTER_PROFILES.filter((profile) => profile.bandId === bandId).map((profile) => profile.id),
  );

  const ordered: number[] = [];
  for (const pool of [mentioned, outlineCast, sceneCast, bandMembers]) {
    for (const id of pool) {
      if (ordered.length >= context.maxOnStage) break;
      if (knownCharacterId(id) && !absent.has(id) && !ordered.includes(id)) ordered.push(id);
    }
  }
  if (ordered.length === 0) {
    const fallback = bandMembers.find(knownCharacterId) ?? 1;
    ordered.push(fallback);
  }

  const cast: StagedPlanCastMember[] = ordered.map((characterId, index) => {
    const profile = getCharacterProfile(characterId);
    return {
      characterId,
      displayName: displayNameFor(characterId, context.catalog),
      costumeType: defaultCostumeFor(characterId, context.catalog),
      slot: slotForIndex(index, ordered.length),
      ...(profile === undefined ? {} : { bandId: profile.bandId }),
    };
  });

  const maxScenes = Math.max(1, Math.min(3, outline.scenes?.length ?? 0));
  const sceneCount = outline.scenes !== undefined && outline.scenes.length > 0 ? maxScenes : 1;
  const perSceneBudget = Math.max(4, Math.round(context.targetLineCount / sceneCount));

  const scenes: StagedPlanScene[] = [];
  for (let index = 0; index < sceneCount; index += 1) {
    const draftScene = outline.scenes?.[index];
    const mood = (draftScene?.mood ?? 'everyday').trim() || 'everyday';
    const sceneCastIds = (draftScene?.characterIds ?? [])
      .filter((id) => knownCharacterId(id) && !absent.has(id))
      .filter((id) => ordered.includes(id));
    scenes.push({
      id: `scene-${index + 1}`,
      title: (draftScene?.title ?? `Scene ${index + 1}`).trim() || `Scene ${index + 1}`,
      mood,
      bgId: '',
      bgBundle: '',
      ...(draftScene?.locationHint === undefined ? {} : { telop: draftScene.locationHint }),
      bgm: null,
      characterIds: sceneCastIds.length > 0 ? uniqueIds(sceneCastIds) : ordered,
      beats:
        draftScene?.beats !== undefined && draftScene.beats.length > 0
          ? [...draftScene.beats]
          : ['opening telop', 'banter', 'dramatic pause', 'climax', 'closing beat'],
      lineBudget: Math.max(4, Math.round(draftScene?.lineBudget ?? perSceneBudget)),
    });
  }

  const allowEnsembleWide = /全员|全員|一起|ensemble|all\s+members/i.test(context.prompt);

  return {
    title: (outline.title ?? '').trim() || 'Untitled Bandori Story',
    ...(outline.logline === undefined ? {} : { logline: outline.logline }),
    language: context.language,
    era: context.era,
    bandIds: [...context.bandIds],
    cast,
    scenes,
    targetLineCount: context.targetLineCount,
    allowEnsembleWide,
    noBgm: context.mentions.noBgm,
    locks: [],
  };
}

/** Apply the deterministic locks (outfit / NO_BGM / cast / absent) to a plan. */
export function applyDeterministicPlanLocks(
  plan: StagedPlan,
  prompt: string,
  mentions: PromptMentionResult = extractPromptMentionedModels(prompt),
  maxOnStage: number = DEFAULT_MAX_ON_STAGE,
): StagedPlan {
  const locks: PlanLock[] = [...plan.locks];
  const noBgm = plan.noBgm || NO_BGM_REQUEST_RE.test(prompt) || mentions.noBgm;

  let cast = [...plan.cast];

  // Absent mentions (`聊起千早爱音`) must never appear on stage.
  const absent = new Set(mentions.absentCharacterIds);
  const droppedAbsent = cast.filter((member) => absent.has(member.characterId));
  if (droppedAbsent.length > 0) {
    cast = cast.filter((member) => !absent.has(member.characterId));
    locks.push({
      kind: 'absent',
      detail: `absent mention masked: ${droppedAbsent.map((m) => m.characterId).join(', ')}`,
    });
  }

  // Explicitly mentioned characters must be on stage, replacing extras.
  const mentioned = mentions.characterIds.filter(knownCharacterId);
  const missing = mentioned.filter((id) => !cast.some((member) => member.characterId === id));
  if (missing.length > 0) {
    const cap = Math.max(1, maxOnStage);
    for (const characterId of missing) {
      if (cast.length >= cap) {
        const removable = cast.find((member) => !mentioned.includes(member.characterId));
        if (removable === undefined) break;
        cast = cast.filter((member) => member.characterId !== removable.characterId);
      }
      cast.push({
        characterId,
        displayName: displayNameFor(characterId, {}),
        costumeType: defaultCostumeFor(characterId, {}),
        slot: 4,
      });
    }
    locks.push({
      kind: 'cast',
      detail: `prompt-mentioned characters locked: ${missing.join(', ')}`,
    });
  }
  if (cast.length === 0) cast = [...plan.cast];

  // Explicit outfit class (演出服 / 校服 / 练习服 / 私服) locks the bundle prefix.
  const outfitClass = mentions.outfitClass;
  if (outfitClass !== undefined) {
    const matcher = outfitMatcher(outfitClass);
    if (matcher !== undefined) {
      cast = cast.map((member) => {
        if (!matcher.test(member.costumeType)) return member;
        return member;
      });
      locks.push({
        kind: 'outfit',
        detail: `outfit class locked: ${outfitClass} (${matcher.source})`,
      });
    }
  }

  // Re-assign slots deterministically for the final cast size.
  const ordered = [...new Set(cast.map((member) => member.characterId))];
  const normalizedCast: StagedPlanCastMember[] = ordered.map((characterId, index) => {
    const member = cast.find(
      (candidate) => candidate.characterId === characterId,
    ) as StagedPlanCastMember;
    return { ...member, slot: slotForIndex(index, ordered.length) };
  });

  const scenes = plan.scenes.map((scene) => ({
    ...scene,
    characterIds: scene.characterIds.filter((id) => ordered.includes(id)),
    ...(noBgm ? { bgm: null } : {}),
  }));

  if (noBgm)
    locks.push({ kind: 'no_bgm', detail: 'NO_BGM_REQUEST_RE matched — bgm locked to 00_Muon' });
  locks.push({ kind: 'era', detail: `era locked: ${plan.era}` });
  locks.push({ kind: 'language', detail: `language locked: ${plan.language}` });
  if (!plan.allowEnsembleWide) {
    locks.push({ kind: 'max_on_stage', detail: `max on stage: ${DEFAULT_MAX_ON_STAGE}` });
  }

  return {
    ...plan,
    cast: normalizedCast,
    scenes,
    noBgm,
    locks,
  };
}

/** Apply an explicit outfit class to a cast (Stage 2 variant upgrade). */
export function applyOutfitClassToCast(
  cast: readonly StagedPlanCastMember[],
  outfitClass: OutfitClass,
  catalog: StagedAssetCatalog,
): { cast: StagedPlanCastMember[]; upgraded: number[] } {
  const matcher = outfitMatcher(outfitClass);
  if (matcher === undefined) return { cast: [...cast], upgraded: [] };
  const upgraded: number[] = [];
  const next = cast.map((member) => {
    if (matcher.test(member.costumeType)) return member;
    const available = catalog.outfits?.[member.characterId] ?? [];
    const candidate = available.find((bundle) => matcher.test(bundle));
    if (candidate === undefined) return member;
    upgraded.push(member.characterId);
    return { ...member, costumeType: candidate };
  });
  return { cast: next, upgraded };
}

/** Stage 2: resolve every id the writer is allowed to use. */
export function resolvePlanAssets(
  plan: StagedPlan,
  catalog: StagedAssetCatalog,
): { plan: StagedPlan; assets: ResolvedPlanAssets } {
  const usedBgIds: string[] = [];
  const usedBgmIds: string[] = [];
  const bgBundles: Record<string, string> = {};

  const scenes = plan.scenes.map((scene) => {
    const background = pickBackground(catalog, scene.mood, scene.telop, usedBgIds);
    usedBgIds.push(background.bgId);
    bgBundles[background.bgId] = background.bundleKey;
    const bgm = plan.noBgm ? null : pickBgm(catalog, scene.mood, usedBgmIds);
    if (bgm !== null) usedBgmIds.push(bgm);
    return { ...scene, bgId: background.bgId, bgBundle: background.bundleKey, bgm };
  });

  const costumes: Record<number, string> = {};
  const allowedMotions: Record<number, readonly string[]> = {};
  const allowedExpressions: Record<number, readonly string[]> = {};
  for (const member of plan.cast) {
    const availableOutfits = catalog.outfits?.[member.characterId];
    const resolvedCostume =
      availableOutfits !== undefined && availableOutfits.includes(member.costumeType)
        ? member.costumeType
        : (availableOutfits?.[0] ?? member.costumeType);
    costumes[member.characterId] = resolvedCostume;
    const model = catalog.models?.[resolvedCostume] ?? catalog.models?.[member.characterId];
    if (model !== undefined) {
      allowedMotions[member.characterId] = model.motions;
      allowedExpressions[member.characterId] = model.expressions;
    }
  }

  const bgmIds = [...new Set([...usedBgmIds, ...(catalog.bgm ?? []).map((choice) => choice.id)])];

  return {
    plan: { ...plan, scenes },
    assets: {
      backgroundIds: [...new Set(usedBgIds)],
      bgBundles,
      bgmIds,
      allowedMotions,
      allowedExpressions,
      costumes,
    },
  };
}

// ---------------------------------------------------------------------------
// Stage 3 → StoryScript assembly
// ---------------------------------------------------------------------------

export interface DraftMotionCue {
  readonly characterId?: number;
  readonly motionName?: string;
  readonly expressionName?: string;
  readonly delaySec?: number;
}

export interface DraftBeat {
  readonly kind?: string;
  readonly id?: string;
  readonly speakerId?: number;
  readonly displayName?: string;
  readonly body?: string;
  readonly lipSyncMode?: number;
  readonly motions?: readonly DraftMotionCue[];
  readonly closeWindow?: boolean;
  readonly offscreen?: boolean;
  readonly durationSec?: number;
  readonly command?: string;
  readonly targetCharacterId?: number;
  readonly distance?: number;
  readonly ease?: string;
  readonly noWait?: boolean;
  readonly effectType?: number;
  readonly stringVal?: string;
  readonly stringValSub?: string;
  readonly channel?: string;
  readonly bgm?: string | null;
  readonly seBundleName?: string;
  readonly se?: string;
  readonly icon?: string;
  readonly text?: string;
  readonly subtext?: string;
  readonly position?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly style?: string;
  readonly layoutType?: number;
  readonly characterId?: number;
  readonly costumeType?: string;
  readonly sideFrom?: number;
  readonly sideTo?: number;
  readonly sideFromOffsetX?: number;
  readonly sideToOffsetX?: number;
  readonly options?: readonly { label?: string; targetBeatId?: string }[];
  readonly selectedIndex?: number;
}

export interface DraftScene {
  readonly bgId?: string;
  readonly telop?: string;
  readonly bgm?: string | null;
  readonly beats?: readonly DraftBeat[];
}

export interface DraftScript {
  readonly scenes?: readonly DraftScene[];
  readonly beats?: readonly DraftBeat[];
}

export interface AssembleStoryInput {
  readonly id: string;
  readonly title: string;
  readonly language: StoryLanguage;
  readonly era: string;
  readonly bandIds: readonly number[];
  readonly plan: StagedPlan;
  readonly assets: ResolvedPlanAssets;
  readonly draft: DraftScript;
  readonly prompt: string;
  readonly createdAt?: string;
  readonly maxOnStage?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asInteger(value: unknown): number | undefined {
  const numeric = asFiniteNumber(value);
  return numeric === undefined ? undefined : Math.round(numeric);
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function isOneOf<T extends string | number>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.includes(value as T);
}

function normalizeMotionCues(raw: unknown, allowedCharacters: readonly number[]): DraftMotionCue[] {
  if (!Array.isArray(raw)) return [];
  const cues: DraftMotionCue[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (record === null) continue;
    const characterId = asInteger(record['characterId']);
    if (characterId === undefined || characterId <= 0) continue;
    if (allowedCharacters.length > 0 && !allowedCharacters.includes(characterId)) continue;
    const motionName = asString(record['motionName']) ?? '';
    const expressionName = asString(record['expressionName']) ?? 'default';
    const delaySec = asFiniteNumber(record['delaySec']);
    cues.push({
      characterId,
      motionName,
      expressionName: expressionName === '' ? 'default' : expressionName,
      ...(delaySec === undefined || delaySec <= 0 ? {} : { delaySec }),
    });
  }
  return cues;
}

interface BeatIdMinter {
  (prefix?: string): string;
}

function makeIdMinter(existing: Iterable<string>): BeatIdMinter {
  const used = new Set<string>(existing);
  let counter = 0;
  return (prefix = 'b') => {
    counter += 1;
    let candidate = `${prefix}${String(counter).padStart(3, '0')}`;
    while (used.has(candidate)) {
      counter += 1;
      candidate = `${prefix}${String(counter).padStart(3, '0')}`;
    }
    used.add(candidate);
    return candidate;
  };
}

interface BeatAssemblyContext {
  readonly cast: readonly StagedPlanCastMember[];
  readonly assets: ResolvedPlanAssets;
  readonly nextId: BeatIdMinter;
  readonly maxOnStage: number;
}

function displayNameForSpeaker(speakerId: number, context: BeatAssemblyContext): string {
  const member = context.cast.find((candidate) => candidate.characterId === speakerId);
  if (member !== undefined) return member.displayName;
  const profile = getCharacterProfile(speakerId);
  if (profile !== undefined) {
    const parts = profile.name.cn.split(/[\s\u3000]+/).filter((part) => part.length > 0);
    return parts[parts.length - 1] ?? profile.name.cn;
  }
  return '？？？';
}

/** Coerce one draft beat into a valid `StoryBeat` (or `null` when unusable). */
export function coerceDraftBeat(draft: DraftBeat, context: BeatAssemblyContext): StoryBeat | null {
  const kind = draft.kind ?? 'say';
  const id = draft.id ?? context.nextId();

  if (kind === 'say') {
    const body = (draft.body ?? '').trim();
    if (body === '') return null;
    const speakerId = Math.max(0, asInteger(draft.speakerId) ?? 0);
    const lipSyncMode = isOneOf(draft.lipSyncMode, [0, 1, 2] as const) ? draft.lipSyncMode : 1;
    const motions = normalizeMotionCues(
      draft.motions,
      context.cast.map((member) => member.characterId),
    );
    const candidate = {
      kind: 'say' as const,
      id,
      speakerId,
      displayName: (draft.displayName ?? '').trim() || displayNameForSpeaker(speakerId, context),
      body,
      lipSyncMode,
      motions: motions.map((cue) => ({
        characterId: cue.characterId as number,
        motionName: cue.motionName ?? '',
        expressionName: cue.expressionName ?? 'default',
        timingSyncValue: 0,
        ...(cue.delaySec === undefined ? {} : { delaySec: cue.delaySec }),
      })),
      closeWindow: draft.closeWindow === true,
      hideWindowOnStart: false,
      offscreen: draft.offscreen === true,
    };
    const parsed = StoryBeatSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'wait') {
    const durationSec = Math.max(0, asFiniteNumber(draft.durationSec) ?? 0.8);
    const parsed = StoryBeatSchema.safeParse({ kind: 'wait', id, durationSec });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'camera') {
    // Camera moves are disabled for AI-generated stories (fixed 1.0× full-stage frame).
    return null;
  }

  if (kind === 'effect') {
    const effectType = asInteger(draft.effectType);
    if (effectType === undefined || effectType < 1 || effectType > 16) return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'effect',
      id,
      effectType,
      stringVal: draft.stringVal ?? '',
      stringValSub: draft.stringValSub ?? '',
      animationTriggerName: '',
      durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? 0),
      blocking: false,
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'sound') {
    const channel = draft.channel === 'se' ? 'se' : 'bgm';
    if (channel === 'bgm') {
      const bgm = draft.bgm === undefined || draft.bgm === null ? null : String(draft.bgm);
      const parsed = StoryBeatSchema.safeParse({
        kind: 'sound',
        id,
        channel: 'bgm',
        bgm: bgm === '00_Muon' || bgm === '00_muon' ? null : bgm,
        volume: 1,
        durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? 0),
        blocking: false,
      });
      return parsed.success ? parsed.data : null;
    }
    const se = (draft.se ?? '').trim();
    if (se === '') return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'sound',
      id,
      channel: 'se',
      bgm: null,
      seBundleName: (draft.seBundleName ?? 'scenario').trim() || 'scenario',
      se,
      volume: 1,
      durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? 0),
      blocking: false,
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'layout') {
    const characterId = asInteger(draft.characterId);
    if (characterId === undefined || characterId <= 0) return null;
    const layoutType = clampInt(asInteger(draft.layoutType) ?? 2, 0, 3);
    const parsed = StoryBeatSchema.safeParse({
      kind: 'layout',
      id,
      layoutType,
      characterId,
      ...(draft.costumeType === undefined ? {} : { costumeType: draft.costumeType }),
      sideFrom: clampInt(asInteger(draft.sideFrom) ?? 3, 0, 8),
      sideTo: clampInt(asInteger(draft.sideTo) ?? 4, 0, 8),
      sideFromOffsetX: asFiniteNumber(draft.sideFromOffsetX) ?? 0,
      sideToOffsetX: asFiniteNumber(draft.sideToOffsetX) ?? 0,
      depthType: 0,
      moveSpeedType: 0,
      delaySec: 0,
      blocking: false,
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'emotionIcon') {
    if (!isOneOf(draft.icon, EMOTION_ICONS)) return null;
    const characterId = asInteger(draft.characterId) ?? asInteger(draft.targetCharacterId);
    if (characterId === undefined || characterId <= 0) return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'emotionIcon',
      id,
      characterId,
      icon: draft.icon,
      durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? 1),
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'telop') {
    const text = (draft.text ?? '').trim();
    if (text === '') return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'telop',
      id,
      text,
      ...(draft.subtext === undefined ? {} : { subtext: draft.subtext }),
      durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? TELOP_DEFAULT_SEC),
      position: draft.position === 'center' ? 'center' : 'top-left',
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'titleCard') {
    const title = (draft.title ?? '').trim();
    if (title === '') return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'titleCard',
      id,
      title,
      ...(draft.subtitle === undefined ? {} : { subtitle: draft.subtitle }),
      durationSec: Math.max(0, asFiniteNumber(draft.durationSec) ?? 2.5),
      style: isOneOf(draft.style, ['band', 'chapter', 'black'] as const) ? draft.style : 'band',
    });
    return parsed.success ? parsed.data : null;
  }

  if (kind === 'choice') {
    const options = (draft.options ?? [])
      .map((option) => ({ label: (option.label ?? '').trim() }))
      .filter((option) => option.label !== '');
    if (options.length === 0) return null;
    const parsed = StoryBeatSchema.safeParse({
      kind: 'choice',
      id,
      options,
      selectedIndex: clampInt(asInteger(draft.selectedIndex) ?? 0, 0, options.length - 1),
    });
    return parsed.success ? parsed.data : null;
  }

  return null;
}

/** Deterministically assemble a `StoryScript` from the Stage 3 draft. */
export function assembleStoryScript(input: AssembleStoryInput): StoryScript {
  const nextId = makeIdMinter([]);
  const context: BeatAssemblyContext = {
    cast: input.plan.cast,
    assets: input.assets,
    nextId,
    maxOnStage: DEFAULT_MAX_ON_STAGE,
  };
  const castIds = input.plan.cast.map((member) => member.characterId);
  const beats: StoryBeat[] = [];
  const onstage = new Set<number>();
  const usedBgIds = new Set<string>();
  let currentBgm: string | null = null;
  let currentBgId = '';
  let firstBgId = '';
  let firstBgBundle = '';
  let firstBgm: string | null = null;

  const draftScenes: readonly DraftScene[] =
    input.draft.scenes !== undefined && input.draft.scenes.length > 0
      ? input.draft.scenes
      : [{ beats: input.draft.beats ?? [] }];

  draftScenes.forEach((draftScene, sceneIndex) => {
    const planScene = input.plan.scenes[sceneIndex] ?? input.plan.scenes[0];
    const requestedBg = draftScene.bgId ?? planScene?.bgId ?? 'bg00001';
    const bgId =
      input.assets.backgroundIds.length === 0 || input.assets.backgroundIds.includes(requestedBg)
        ? requestedBg
        : (planScene?.bgId ?? input.assets.backgroundIds[0] ?? requestedBg);
    const bgBundle = input.assets.bgBundles[bgId] ?? planScene?.bgBundle ?? 'bg/scenario0';
    const bgm = input.plan.noBgm
      ? null
      : draftScene.bgm === undefined
        ? (planScene?.bgm ?? null)
        : draftScene.bgm;

    if (sceneIndex === 0) {
      firstBgId = bgId;
      firstBgBundle = bgBundle;
      firstBgm = bgm;
      currentBgId = bgId;
      currentBgm = bgm;
    } else if (bgId !== currentBgId) {
      beats.push({
        kind: 'effect',
        id: nextId('fx'),
        effectType: 7,
        stringVal: bgBundle,
        stringValSub: bgId,
        animationTriggerName: '',
        durationSec: 0,
        blocking: false,
      });
      beats.push({
        kind: 'wait',
        id: nextId('wait'),
        durationSec: 0.6,
      });
      currentBgId = bgId;
      usedBgIds.add(bgId);
    }

    if (bgm !== currentBgm && sceneIndex > 0) {
      beats.push({
        kind: 'sound',
        id: nextId('snd'),
        channel: 'bgm',
        bgm,
        volume: 1,
        durationSec: 0,
        blocking: false,
      });
      currentBgm = bgm;
    }

    if (draftScene.telop !== undefined && draftScene.telop.trim() !== '') {
      beats.push({
        kind: 'telop',
        id: nextId('telop'),
        text: draftScene.telop.trim(),
        durationSec: TELOP_DEFAULT_SEC,
        position: 'top-left',
      });
    }

    // Stage the scene's characters (emit exits for leaving actors so cast never piles up).
    const maxOnStage = Math.max(1, input.maxOnStage ?? DEFAULT_MAX_ON_STAGE);
    const sceneCast = (planScene?.characterIds ?? castIds)
      .filter((id) => castIds.includes(id))
      .slice(0, maxOnStage);
    for (const activeId of [...onstage]) {
      if (sceneCast.includes(activeId)) continue;
      beats.push({
        kind: 'layout',
        id: nextId('lay'),
        layoutType: 3,
        characterId: activeId,
        costumeType: input.assets.costumes[activeId] ?? '036_casual-2023',
        sideFrom: 4,
        sideTo: 4,
        sideFromOffsetX: 0,
        sideToOffsetX: 0,
        depthType: 0,
        moveSpeedType: 0,
        delaySec: 0,
        blocking: false,
      });
      onstage.delete(activeId);
    }
    const entering = sceneCast.filter((id) => !onstage.has(id));
    entering.forEach((characterId, index) => {
      const member = input.plan.cast.find((candidate) => candidate.characterId === characterId);
      const slot = member?.slot ?? slotForIndex(index, entering.length);
      beats.push({
        kind: 'layout',
        id: nextId('lay'),
        layoutType: 2,
        characterId,
        costumeType: input.assets.costumes[characterId] ?? member?.costumeType ?? '036_casual-2023',
        sideFrom: toStageSlot(slot),
        sideTo: toStageSlot(slot),
        sideFromOffsetX: 0,
        sideToOffsetX: 0,
        depthType: 0,
        moveSpeedType: 0,
        delaySec: 0,
        blocking: false,
      });
      onstage.add(characterId);
    });

    for (const draftBeat of draftScene.beats ?? []) {
      const beat = coerceDraftBeat(draftBeat, context);
      if (beat === null) continue;
      beats.push(beat);
    }
  });

  if (beats.length === 0) {
    beats.push({
      kind: 'wait',
      id: nextId('wait'),
      durationSec: 1,
    });
  }

  const appearCharacters: AppearCharacter[] = input.plan.cast.map((member) => {
    const profile = getCharacterProfile(member.characterId);
    return {
      characterId: member.characterId,
      costumeType: input.assets.costumes[member.characterId] ?? member.costumeType,
      displayName: member.displayName,
      ...(profile === undefined ? {} : { bandId: profile.bandId, accentColor: profile.colorCode }),
    };
  });

  const script = {
    format: STORY_SCRIPT_FORMAT,
    id: input.id,
    title: input.title,
    language: input.language,
    meta: {
      bandIds: [...input.bandIds],
      era: input.era,
      source: 'ai' as const,
      allowEnsembleWide: input.plan.allowEnsembleWide,
      prompt: input.prompt,
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    },
    appearCharacters,
    initial: {
      bgId: firstBgId === '' ? 'bg00001' : firstBgId,
      bgBundle: firstBgBundle === '' ? 'bg/scenario0' : firstBgBundle,
      bgm: firstBgm,
      bgmVolume: 1,
    },
    beats,
  };

  return parseStoryScript(script);
}

// ---------------------------------------------------------------------------
// RAG exemplar retrieval
// ---------------------------------------------------------------------------

/** Minimal retriever surface (satisfied by `Sq8VectorIndex`). */
export interface ExemplarSource {
  search(
    query: { text?: string; vector?: Float32Array | null },
    options?: { topK?: number; filter?: VectorFilter },
  ): VectorSearchHit[];
}

export function hitsToExemplars(hits: readonly VectorSearchHit[]): RagExemplar[] {
  return hits.map((hit) => ({
    id: hit.record.id,
    text: hit.record.text,
    score: hit.score,
    kind: typeof hit.record.metadata.kind === 'string' ? hit.record.metadata.kind : 'scene',
    scenarioId:
      typeof hit.record.metadata.scenarioId === 'string' ? hit.record.metadata.scenarioId : '',
    metadata: hit.record.metadata,
  }));
}

/** Pull 3–5 official corpus exemplars for the Stage 3 writer prompt. */
export function retrieveExemplars(
  source: ExemplarSource | undefined,
  query: string,
  topK = 4,
  filter?: VectorFilter,
): RagExemplar[] {
  if (source === undefined || query.trim() === '') return [];
  const hits = source.search(
    { text: query },
    { topK, ...(filter === undefined ? {} : { filter }) },
  );
  return hitsToExemplars(hits);
}

// ---------------------------------------------------------------------------
// Orchestration (Stages 1 → 4)
// ---------------------------------------------------------------------------

export interface StageTrace {
  readonly stage: string;
  readonly model: string;
  readonly attempts: number;
  readonly chars: number;
}

export interface RepairTrace {
  readonly iteration: number;
  readonly kind: 'deterministic' | 'llm';
  readonly applied: readonly string[];
  readonly errorCount: number;
}

export interface StagedGenerationOptions {
  readonly prompt: string;
  readonly llm: LlmClient;
  readonly catalog?: StagedAssetCatalog;
  readonly exemplarSource?: ExemplarSource;
  readonly ragRetriever?: BandoriRagRetriever;
  readonly personas?: readonly PersonaEntry[];
  readonly language?: StoryLanguage;
  readonly bandIds?: readonly number[];
  readonly era?: string;
  readonly targetDurationSec?: number;
  readonly maxOnStage?: number;
  readonly maxRepairIterations?: number;
  readonly exemplarTopK?: number;
  readonly storyId?: string;
  readonly createdAt?: string;
  readonly signal?: AbortSignal;
}

export interface StagedGenerationResult {
  readonly story: StoryScript;
  readonly plan: StagedPlan;
  readonly assets: ResolvedPlanAssets;
  readonly exemplars: readonly RagExemplar[];
  readonly lint: LintReport;
  readonly stages: readonly StageTrace[];
  readonly repairs: readonly RepairTrace[];
  readonly mentions: PromptMentionResult;
}

export class StagedGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagedGenerationError';
  }
}

function inferEra(bandIds: readonly number[], castIds: readonly number[]): string {
  if (bandIds.includes(45) || bandIds.includes(46)) return 'modern_s3';
  if (castIds.some((id) => id >= 337 || (id >= 36 && id <= 40))) return 'modern_s3';
  return 'classic';
}

function mergeDraftScenes(draft: DraftScript): DraftScene[] {
  if (draft.scenes !== undefined && draft.scenes.length > 0) return [...draft.scenes];
  if (draft.beats !== undefined) return [{ beats: draft.beats }];
  return [];
}

function normalizeRepairBeats(
  rawBeats: unknown,
  previous: readonly StoryBeat[],
): StoryBeat[] | null {
  if (!Array.isArray(rawBeats) || rawBeats.length === 0) return null;
  const used = new Set<string>();
  const nextId = makeIdMinter(previous.map((beat) => beat.id));
  const next: StoryBeat[] = [];
  for (const raw of rawBeats) {
    const record = asRecord(raw);
    if (record === null) continue;
    // Keep camera beats disabled during AI self-repair (mirrors coerceDraftBeat).
    if (record['kind'] === 'camera') continue;
    const candidate: Record<string, unknown> = { ...record };
    const rawId = asString(candidate['id']);
    if (rawId === undefined || rawId === '' || used.has(rawId)) candidate['id'] = nextId();
    else used.add(rawId);
    const parsed = StoryBeatSchema.safeParse(candidate);
    if (parsed.success) next.push(parsed.data);
  }
  return next.length > 0 ? next : null;
}

/**
 * Run the full staged pipeline: planner → deterministic resolver → writer →
 * linter → bounded self-repair loop. Returns a Zod-valid `StoryScript`.
 */
export async function generateStagedStory(
  options: StagedGenerationOptions,
): Promise<StagedGenerationResult> {
  const catalog = options.catalog ?? {};
  const language: StoryLanguage = options.language ?? 'cn';
  const prompt = options.prompt;
  const mentions = extractPromptMentionedModels(prompt);
  const maxOnStage = options.maxOnStage ?? DEFAULT_MAX_ON_STAGE;
  const targetLineCount =
    options.targetDurationSec === undefined
      ? OFFICIAL_PACING.talkLinesPerEpisode.p50
      : estimateLineCountForDuration(options.targetDurationSec);

  const bandIds =
    options.bandIds !== undefined && options.bandIds.length > 0
      ? [...options.bandIds]
      : [
          ...new Set(mentions.characterIds.map((id) => getCharacterProfile(id)?.bandId ?? 0)),
        ].filter((bandId) => bandId > 0);
  const era = options.era ?? inferEra(bandIds, mentions.characterIds);

  const stages: StageTrace[] = [];
  const repairs: RepairTrace[] = [];

  // ---- Stage 1: planner (isolated from raw asset lists) -------------------
  const plannerMessages: LlmMessage[] = buildPlannerMessages({
    prompt,
    language,
    bandIds,
    castIds: mentions.characterIds,
    era,
    ...(options.targetDurationSec === undefined
      ? {}
      : { targetDurationSec: options.targetDurationSec }),
    targetLineCount,
    maxOnStage,
  });

  let outline: PlannerOutline = {};
  try {
    const { data, response } = await options.llm.completeJson<PlannerOutline>({
      messages: plannerMessages,
      stage: 'plan',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    outline = data ?? {};
    stages.push({
      stage: 'plan',
      model: response.model,
      attempts: response.attempts,
      chars: response.content.length,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'LlmAbortError') throw error;
    stages.push({ stage: 'plan', model: 'fallback', attempts: 0, chars: 0 });
  }

  // ---- Stage 2: deterministic asset resolver + plan locks -----------------
  const context: NormalizePlanContext = {
    prompt,
    language,
    era,
    bandIds,
    targetLineCount,
    maxOnStage,
    catalog,
    mentions,
  };
  let plan = normalizeCastPlan(outline, context);
  plan = applyDeterministicPlanLocks(plan, prompt, mentions, maxOnStage);
  if (mentions.outfitClass !== undefined) {
    const upgraded = applyOutfitClassToCast(plan.cast, mentions.outfitClass, catalog);
    if (upgraded.upgraded.length > 0) plan = { ...plan, cast: upgraded.cast };
  }
  const resolved = resolvePlanAssets(plan, catalog);
  plan = resolved.plan;
  const assets = resolved.assets;

  // ---- Stage 3: directed script writer (with RAG exemplars) ---------------
  const exemplarQuery = [
    prompt,
    plan.title,
    ...plan.scenes.map((scene) => `${scene.title} ${scene.mood} ${scene.telop ?? ''}`),
  ].join(' ');
  const castIds = plan.cast.map((member) => member.characterId);
  let exemplars: RagExemplar[];
  if (options.ragRetriever !== undefined) {
    const retrieved = await options.ragRetriever.retrieve({
      prompt: exemplarQuery,
      stage: 'script',
      characterIds: castIds,
      bandIds,
      maxChunks: options.exemplarTopK ?? 6,
      maxCharBudget: 3600,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    exemplars = retrieved.items.map((item) => ({
      id: item.id,
      text: item.text,
      score: item.score,
      kind: item.sourceKind,
      scenarioId: item.scenarioId,
      metadata: item.metadata,
    }));
  } else {
    exemplars = retrieveExemplars(
      options.exemplarSource,
      exemplarQuery,
      options.exemplarTopK ?? 4,
      bandIds.length > 0 ? { bandIds } : undefined,
    );
  }

  const personaBlock =
    options.personas !== undefined && options.personas.length > 0
      ? dialoguePersonaPrompt(options.personas, castIds, {
          era,
          contextText: prompt,
          maxCharsPerChar: 1800,
        })
      : '';
  const voiceBible = [buildVoiceBible(castIds), personaBlock].filter(Boolean).join('\n\n');

  const scriptMessages = buildScriptMessages({
    prompt,
    language,
    plan,
    exemplars,
    voiceBible,
    allowedMotions:
      Object.keys(assets.allowedMotions).length > 0
        ? assets.allowedMotions
        : Object.fromEntries(
            plan.cast.map((member) => [member.characterId, DEFAULT_ALLOWED_MOTIONS]),
          ),
    allowedExpressions:
      Object.keys(assets.allowedExpressions).length > 0
        ? assets.allowedExpressions
        : Object.fromEntries(
            plan.cast.map((member) => [member.characterId, DEFAULT_ALLOWED_EXPRESSIONS]),
          ),
    backgroundIds: assets.backgroundIds,
    bgmIds: assets.bgmIds,
  });

  let draft: DraftScript = {};
  try {
    const { data, response } = await options.llm.completeJson<DraftScript>({
      messages: scriptMessages,
      stage: 'script',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    draft = data ?? {};
    stages.push({
      stage: 'script',
      model: response.model,
      attempts: response.attempts,
      chars: response.content.length,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'LlmAbortError') throw error;
    stages.push({ stage: 'script', model: 'fallback', attempts: 0, chars: 0 });
  }

  const storyId = options.storyId ?? `story-${Date.now().toString(36)}`;
  let story = assembleStoryScript({
    id: storyId,
    title: plan.title,
    language,
    era,
    bandIds,
    plan,
    assets,
    draft: { scenes: mergeDraftScenes(draft) },
    prompt,
    maxOnStage,
    ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
  });

  // ---- Stage 4: linter + bounded self-repair loop -------------------------
  const lintOptions: BandoriLinterOptions = {
    language,
    era,
    ...(Object.keys(assets.allowedMotions).length > 0
      ? { allowedMotions: assets.allowedMotions }
      : {}),
    ...(Object.keys(assets.allowedExpressions).length > 0
      ? { allowedExpressions: assets.allowedExpressions }
      : {}),
    ...(assets.backgroundIds.length > 0 ? { validBgIds: assets.backgroundIds } : {}),
    ...(assets.bgmIds.length > 0 ? { validBgmIds: assets.bgmIds } : {}),
    allowEnsembleWide: plan.allowEnsembleWide,
    maxOnStage,
  };

  let lint = lintStoryScript(story, lintOptions);

  // Deterministic repair runs unconditionally (fixes WARN hygiene too, not just lint ERRORs).
  const deterministic = repairStoryScriptDeterministically(story, lintOptions);
  if (deterministic.applied.length > 0) {
    story = deterministic.story;
    lint = lintStoryScript(story, lintOptions);
    repairs.push({
      iteration: 0,
      kind: 'deterministic',
      applied: deterministic.applied,
      errorCount: lint.errorCount,
    });
  }

  const maxIterations = options.maxRepairIterations ?? 2;
  let iteration = 0;
  while (!lint.ok && iteration < maxIterations) {
    iteration += 1;
    const errors = lint.diagnostics.filter((diagnostic) => diagnostic.severity === 'ERROR');
    const repairMessages = buildRepairMessages({
      prompt,
      language,
      plan,
      beats: story.beats,
      diagnostics: errors.map((diagnostic) => ({
        ruleId: diagnostic.ruleId,
        severity: diagnostic.severity,
        ...(diagnostic.beatId === undefined ? {} : { beatId: diagnostic.beatId }),
        message: diagnostic.message,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
      })),
    });

    let rawBeats: unknown;
    try {
      const { data, response } = await options.llm.completeJson<{ beats?: unknown }>({
        messages: repairMessages,
        stage: 'repair',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      rawBeats = data?.beats;
      stages.push({
        stage: 'repair',
        model: response.model,
        attempts: response.attempts,
        chars: response.content.length,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'LlmAbortError') throw error;
      break;
    }

    const repaired = normalizeRepairBeats(rawBeats, story.beats);
    if (repaired === null) break;
    // Refuse lossy truncation (> 25% beat loss) and non-improving repairs.
    if (repaired.length < Math.floor(story.beats.length * 0.75)) break;
    const candidateStory = { ...story, beats: repaired };
    const afterDeterministic = repairStoryScriptDeterministically(candidateStory, lintOptions);
    const candidateLint = lintStoryScript(afterDeterministic.story, lintOptions);
    if (candidateLint.errorCount <= lint.errorCount) {
      story = afterDeterministic.story;
      lint = candidateLint;
      repairs.push({
        iteration,
        kind: 'llm',
        applied: [`llm-repair:${errors.length}`, ...afterDeterministic.applied],
        errorCount: lint.errorCount,
      });
    } else {
      break;
    }
  }

  return {
    story: parseStoryScript(story),
    plan,
    assets,
    exemplars,
    lint,
    stages,
    repairs,
    mentions,
  };
}
