/**
 * Multi-scene long-story harness for BandoriTheater.
 *
 * Combines the strongest patterns from SekaiTheater (`MySekaiStoryteller`) and
 * NotesTheater (`ournotes-player`):
 * 1. **Pass 1 — Plan + Understanding Contract** (up to 8 scenes, reconciled
 *    `lineBudget`s, `plotBeats`/`backstory`/`knowledgeBoundaries`/
 *    `pairwiseAddress`/`quotedLines`/`avoidList`, byte-identical shared prefix).
 * 2. **Pass 2 — Pure Dialogue Authorship (`l1..lN`)** — immune to storyboard
 *    corruption; deterministic length check + targeted expansion pass if short.
 * 3. **Pass 3 — Storyboard by Line-ID Reference + Verbatim Merge** — uses
 *    two-tier semantic asset shortlists (`catalogSelection.ts`) and REAL
 *    per-costume Live2D manifests (`models[bundleKey]`), repairs near-miss
 *    assets via unambiguous Levenshtein `nearestCanonical`, cleanly transitions
 *    BGs (`A → B → A`), BGM, SEs, telops, camera, and actor entrances/exits.
 * 4. **Pass 4 — Official Linter + Deterministic Repair + JP `ttsText` &
 *    Server-54 Irodori Emotion Direction**.
 */
import type {
  BackgroundCatalogEntry,
  BgmCatalogEntry,
  ModelManifestEntry,
  OutfitCatalogEntry,
  SeCatalogEntry,
} from '../../common/assetSchema.js';
import { getBandProfile } from '../../common/bandori/bands.js';
import {
  CHARACTER_PROFILES,
  findCharacterByName,
  getCharacterProfile,
} from '../../common/bandori/characters.js';
import {
  DUO_SPEAKER_ID,
  NPC_OR_CHORUS_ID,
  STORY_SCRIPT_FORMAT,
  type AppearCharacter,
  type SayBeat,
  type StageSlot,
  type StoryBeat,
  type StoryScript,
  parseStoryScript,
} from '../../common/storySchema.js';
import {
  estimateVoiceDurationSec,
  isRecurringNpcId,
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
import { runLlmLintRepairLoop } from './lintRepairLoop.js';
import {
  formatCurveVerifiedExpressions,
  formatMotionDurations,
  loadCostumeLive2dSemantics,
  type CostumeLive2dSemantics,
} from './live2dSemantics.js';
import {
  formatAnnotatedExpressions,
  formatAnnotatedMotions,
  formatBgmMenu,
  formatCategorizedBackgrounds,
  formatSeMenu,
  nearestCanonical,
  selectPromptBackgrounds,
  selectPromptBgm,
  selectPromptOutfits,
  selectPromptSe,
} from './catalogSelection.js';
import { isAbortError, type LlmClient, type LlmMessage } from './llmClient.js';
import { canonicalSpeakerLabel } from './speakerIdentity.js';
import {
  buildVoiceBible,
  DEFAULT_MAX_ON_STAGE,
  LINE_LIMITS,
  type StoryLanguage,
} from './prompts.js';
import {
  DEFAULT_ALLOWED_EXPRESSIONS,
  DEFAULT_ALLOWED_MOTIONS,
  EXPLICIT_OUTFIT_RULES,
  NO_BGM_REQUEST_RE,
  extractPromptMentionedModels,
  retrieveExemplars,
  type ExemplarSource,
  type RagExemplar,
} from './staged.js';
import {
  actingPersonaPrompt,
  dialoguePersonaPrompt,
  extractPersonaAddressBook,
  planningPersonaPrompt,
  type PersonaEntry,
} from './personas.js';
import {
  formatRagSectionsForPrompt,
  type BandoriRagRetriever,
  type RagSections,
} from '../rag/retriever.js';
import { directBandoriVoices, polishBandoriDialogue, reviewBandoriStory } from './polish.js';
import { attachJapaneseTtsDirection } from './ttsText.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FullAssetCatalog {
  readonly backgrounds: readonly BackgroundCatalogEntry[];
  readonly bgm: readonly BgmCatalogEntry[];
  readonly se: readonly SeCatalogEntry[];
  readonly outfits: readonly OutfitCatalogEntry[];
  /** Optional pre-loaded manifests keyed by `bundleKey`. */
  readonly models?: Readonly<Record<string, ModelManifestEntry>>;
}

export interface LongStoryUnderstanding {
  readonly plotBeats: readonly string[];
  readonly backstory: readonly string[];
  readonly knowledgeBoundaries: readonly string[];
  readonly pairwiseAddress: readonly string[];
  readonly quotedLines: readonly string[];
  readonly avoidList: readonly string[];
}

export interface LongStoryScenePlan {
  readonly id: string;
  readonly title: string;
  readonly mood: string;
  readonly locationHint: string;
  readonly timeHint?: string;
  readonly telop: string;
  readonly bgId: string;
  readonly bgBundle: string;
  readonly bgm: string | null;
  readonly characterIds: readonly number[];
  readonly lineBudget: number;
  readonly summary: string;
}

export interface LongStoryCastMember {
  readonly characterId: number;
  readonly displayName: string;
  readonly costumeType: string;
  readonly slot: number;
  readonly bandId: number;
}

export interface LongStoryPlan {
  readonly title: string;
  readonly logline: string;
  readonly era: string;
  readonly bandIds: readonly number[];
  readonly targetLines: number;
  readonly noBgm: boolean;
  readonly understanding: LongStoryUnderstanding;
  readonly cast: readonly LongStoryCastMember[];
  readonly scenes: readonly LongStoryScenePlan[];
}

export interface DialogueLine {
  readonly id: string;
  readonly sceneId: string;
  readonly speakerId: number;
  readonly displayName: string;
  readonly text: string;
  readonly monologue: boolean;
  readonly reaction: boolean;
  /** Original speaker label when a non-cast speaker could not be mapped and was sent to narrator (0). */
  readonly unassignedSpeaker?: string;
}

export interface UnassignedSpeakerLine {
  readonly index: number;
  readonly name: string;
  readonly speakerId: number | null;
}

export interface LongStoryOptions {
  readonly prompt: string;
  readonly llm: LlmClient;
  readonly catalog: FullAssetCatalog;
  readonly language?: StoryLanguage;
  readonly bandIds?: readonly number[];
  readonly targetLines?: number;
  readonly maxScenes?: number;
  readonly maxOnStage?: number;
  readonly exemplarSource?: ExemplarSource;
  readonly ragRetriever?: BandoriRagRetriever;
  readonly personas?: readonly PersonaEntry[];
  readonly exemplarTopK?: number;
  readonly ensureModelManifest?: (
    bundleKey: string,
    signal?: AbortSignal,
  ) => Promise<ModelManifestEntry | null>;
  readonly translateTts?: boolean;
  readonly ttsVariant?: string;
  readonly enablePolish?: boolean;
  readonly enableVoiceDirection?: boolean;
  readonly enableDirectorReview?: boolean;
  /** Max LLM lint-ERROR repair rounds before JP TTS translation (default 2; 0 disables). */
  readonly maxLintRepairRounds?: number;
  readonly cacheRoot?: string;
  readonly storyId?: string;
  readonly signal?: AbortSignal;
}

export interface LongStoryTrace {
  readonly stage: string;
  readonly model: string;
  readonly chars: number;
  readonly durationMs: number;
}

export interface LongStoryResult {
  readonly story: StoryScript;
  readonly plan: LongStoryPlan;
  readonly dialogue: readonly DialogueLine[];
  readonly exemplars: readonly RagExemplar[];
  readonly manifests: Readonly<Record<string, ModelManifestEntry>>;
  readonly lint: LintReport;
  readonly deterministicRepairs: readonly string[];
  readonly ttsReport: {
    readonly translated: number;
    readonly failedBeatIds: readonly string[];
    readonly specialSceneCount: number;
  };
  /** Intermediate lines whose speaker could not be resolved into `plan.cast` (kept as narrator 0). */
  readonly unassignedLines?: readonly UnassignedSpeakerLine[];
  readonly trace: readonly LongStoryTrace[];
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_PLAN_SCENES = 8;
const MAX_SIMULTANEOUS_ON_STAGE = 2;

function displayCnOf(characterId: number): string {
  const p = getCharacterProfile(characterId);
  if (!p) return `#${characterId}`;
  const parts = p.name.cn
    .trim()
    .split(/[\s\u3000]+/)
    .filter(Boolean);
  return parts[parts.length - 1] ?? p.name.cn;
}

function inferEra(bandIds: readonly number[], castIds: readonly number[]): string {
  if (bandIds.includes(45) || bandIds.includes(46)) return 'modern_s3';
  if (castIds.some((id) => id >= 337 || (id >= 36 && id <= 40))) return 'modern_s3';
  return 'classic';
}

function slotForIndex(index: number, total: number): number {
  if (total <= 1) return 4;
  if (total === 2) return index === 0 ? 3 : 7;
  return [3, 4, 7][index] ?? 4;
}

function reconcileBudgets(rawBudgets: readonly number[], targetTotal: number): number[] {
  const count = rawBudgets.length;
  const total = Math.max(count, Math.round(targetTotal));
  if (count === 0) return [];
  const minPerScene = Math.max(1, Math.min(5, Math.floor(total / count)));
  const weights = rawBudgets.map((n) =>
    Number.isFinite(n) && n > 0 ? Math.round(n) : Math.max(1, total / count),
  );
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  const distributable = Math.max(0, total - minPerScene * count);
  const exactShares = weights.map((w) => (w / weightSum) * distributable);
  const budgets = exactShares.map((share) => minPerScene + Math.floor(share));
  let remainder = total - budgets.reduce((a, b) => a + b, 0);
  const byFraction = exactShares
    .map((share, index) => ({ index, fraction: share - Math.floor(share) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (let i = 0; remainder > 0; i += 1) {
    const target = byFraction[i % byFraction.length];
    if (target === undefined) break;
    budgets[target.index] = (budgets[target.index] ?? minPerScene) + 1;
    remainder -= 1;
  }
  return budgets;
}

function buildSharedPrefix(plan: LongStoryPlan, prompt: string): string {
  const castText = plan.cast
    .map((m) => `${m.characterId}:${m.displayName}(${m.costumeType})`)
    .join(', ');
  const beatsText = plan.understanding.plotBeats.map((b, i) => `${i + 1}. ${b}`).join('\n');
  const lines = [
    `## Shared Episode Contract (immutable)`,
    `User prompt: ${prompt}`,
    `Title: ${plan.title} | Logline: ${plan.logline}`,
    `Era: ${plan.era} | Target lines: ${plan.targetLines} | NoBGM: ${plan.noBgm}`,
    `Locked cast: ${castText}`,
    beatsText ? `Plot beats:\n${beatsText}` : '',
    plan.understanding.backstory.length > 0
      ? `Backstory (do not re-enact chronologically):\n- ${plan.understanding.backstory.join('\n- ')}`
      : '',
    plan.understanding.knowledgeBoundaries.length > 0
      ? `Knowledge boundaries:\n- ${plan.understanding.knowledgeBoundaries.join('\n- ')}`
      : '',
    plan.understanding.pairwiseAddress.length > 0
      ? `Pairwise address:\n- ${plan.understanding.pairwiseAddress.join('\n- ')}`
      : '',
    plan.understanding.quotedLines.length > 0
      ? `Must include verbatim quotes:\n- ${plan.understanding.quotedLines.join('\n- ')}`
      : '',
    plan.understanding.avoidList.length > 0
      ? `Avoid:\n- ${plan.understanding.avoidList.join('\n- ')}`
      : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function chooseCostumeForCharacter(
  outfits: readonly OutfitCatalogEntry[],
  characterId: number,
  requestedBundle: string | undefined,
  preferredClass: string | undefined,
): string {
  const mine = outfits.filter((o) => o.characterId === characterId);
  if (mine.length === 0) return `${String(characterId).padStart(3, '0')}_casual-2023`;
  if (requestedBundle) {
    const exact = nearestCanonical(
      requestedBundle,
      mine.map((o) => o.bundleKey),
    );
    if (exact) return exact;
  }
  if (preferredClass) {
    const rule = EXPLICIT_OUTFIT_RULES.find((r) => r.outfitClass === preferredClass);
    if (rule) {
      const hit = mine.find((o) => rule.match.test(o.bundleKey));
      if (hit) return hit.bundleKey;
    }
  }
  const ranked = selectPromptOutfits(outfits, characterId, preferredClass, 1);
  return ranked[0]?.bundleKey ?? mine[0]!.bundleKey;
}

function strArr(v: unknown, max = 12): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .map((x) => x.trim())
    .slice(0, max);
}

// ---------------------------------------------------------------------------
// Pass 1: Plan + Understanding + Asset Resolution
// ---------------------------------------------------------------------------

function buildPlanMessages(input: {
  prompt: string;
  language: StoryLanguage;
  bandIds: readonly number[];
  targetLines: number;
  maxScenes: number;
  maxOnStage: number;
  candidateBackgrounds: readonly BackgroundCatalogEntry[];
  candidateBgm: readonly BgmCatalogEntry[];
  rosterLines: readonly string[];
  personaBrief?: string;
}): LlmMessage[] {
  const system = [
    'You are the episode showrunner for a BanG Dream! Girls Band Party! (GBP) official-style story video.',
    'Plan a richly structured, multi-scene episode that feels indistinguishable from an official GBP event/band story.',
    '',
    'RULES:',
    `- Plan 2–${input.maxScenes} scenes ONLY when location/time/mood actually jumps. Each scene has a short Chinese location telop (≤10 chars, e.g. "RiNG 练习室", "羽泽咖啡店", "黄昏的车站前").`,
    `- Keep concurrent characters per scene <= ${input.maxOnStage} (STRICTLY solo (4) or duo (3,7) only — NEVER 3+ characters on stage at once! Total episode cast can still be up to 5 across different scenes or swaps).`,
    '- Choose real `bgId`, `bgm`, and `costumeType` ONLY from the provided menus. Use `00_muon` (silence) strategically before emotional climaxes.',
    '- Separate on-screen `plotBeats` from `backstory` (prior history NOT re-enacted) and `knowledgeBoundaries`.',
    '- Output ONE JSON object matching the schema below, no markdown commentary.',
    '',
    JSON.stringify(
      {
        title: 'Episode title',
        logline: 'One-sentence dramatic logline',
        understanding: {
          plotBeats: ['ordered concrete on-screen beats'],
          backstory: ['prior history hinted, not replayed'],
          knowledgeBoundaries: ['who knows what'],
          pairwiseAddress: ['A->B: 称呼'],
          quotedLines: ['any verbatim user-requested line'],
          avoidList: ['clichés or OOC drift to avoid'],
        },
        cast: [{ characterId: 36, costumeType: '036_casual-2023' }],
        scenes: [
          {
            title: 'Scene title',
            mood: 'everyday | warm | comedy | tense | melancholy | live',
            locationHint: 'short location description',
            telop: 'RiNG 练习室',
            bgId: input.candidateBackgrounds[0]?.bgId ?? 'bg01000',
            bgm: input.candidateBgm[0]?.id ?? '04_nobiri',
            characterIds: [36],
            lineBudget: Math.round(input.targetLines / 3),
            summary: 'What shifts emotionally in this scene',
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');

  const bandLabels = input.bandIds
    .map((id) => getBandProfile(id)?.name.cn ?? `Band ${id}`)
    .join(' / ');

  const user = [
    `Request: ${input.prompt}`,
    `Language: ${input.language} | Bands: ${bandLabels || 'auto'} | Target talk lines: ${input.targetLines}`,
    '',
    '## Selectable Cast & Real Costumes',
    ...input.rosterLines,
    input.personaBrief ? `\n${input.personaBrief}` : '',
    '',
    '## Candidate Backgrounds',
    formatCategorizedBackgrounds(input.candidateBackgrounds),
    '',
    '## Candidate BGM',
    formatBgmMenu(input.candidateBgm),
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ---------------------------------------------------------------------------
// Pass 2: Pure Dialogue Author (l1..lN)
// ---------------------------------------------------------------------------

/** Insert clean GBP line breaks when a single visual row exceeds `maxRow` chars. */
function balanceVisualRows(rawText: string, maxRow = 24): string {
  const text = rawText.trim();
  const existingLines = text.split('\n');
  if (existingLines.every((l) => l.length <= maxRow)) return text;
  if (existingLines.length >= 3) return text;
  const flat = text.replace(/\n+/g, '');
  if (flat.length <= maxRow) return flat;
  const mid = Math.floor(flat.length / 2);
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 6; i < flat.length - 4; i += 1) {
    const ch = flat[i]!;
    if (/[，。！？；、…—」』）)]/.test(ch)) {
      const dist = Math.abs(i + 1 - mid);
      // Avoid breaking inside `……`
      if (ch === '…' && flat[i + 1] === '…') continue;
      if (dist < bestDist && i + 1 <= maxRow + 1 && flat.length - (i + 1) <= maxRow + 2) {
        bestDist = dist;
        bestIdx = i + 1;
      }
    }
  }
  if (bestIdx > 0) return `${flat.slice(0, bestIdx)}\n${flat.slice(bestIdx).trimStart()}`;
  if (flat.length <= maxRow * 2) return `${flat.slice(0, mid)}\n${flat.slice(mid)}`;
  return text;
}

function buildHonorificGuide(castIds: readonly number[]): string {
  const idSet = new Set(castIds);
  const rows: string[] = [];
  for (const cid of castIds) {
    const profile = getCharacterProfile(cid);
    if (!profile) continue;
    for (const h of profile.honorifics) {
      if (!idSet.has(h.targetId)) continue;
      const target = getCharacterProfile(h.targetId);
      if (!target) continue;
      rows.push(
        `- ${profile.name.cn} → ${target.name.cn}: 称呼参考「${h.form}」${h.note ? `（${h.note}）` : ''}`,
      );
    }
  }
  return rows.length > 0
    ? `Canonical Pairwise Honorifics (keep pure Chinese in CN subtitles, e.g. 高松同学/小灯/灯酱 — note Anon normally calls Tomori 小灯/灯酱 instead of bare 灯 — never mix stray kana/さん inside CN lines):\n${rows.join('\n')}`
    : '';
}

function buildDialogueMessages(input: {
  sharedPrefix: string;
  plan: LongStoryPlan;
  language: StoryLanguage;
  exemplars: readonly RagExemplar[];
  personaBlock?: string;
  addressBook?: readonly string[];
  ragFormatted?: string;
  expandHint?: string;
}): LlmMessage[] {
  const voiceBible = buildVoiceBible(input.plan.cast.map((m) => m.characterId));
  const honorificGuide = buildHonorificGuide(input.plan.cast.map((m) => m.characterId));
  const addressGuide =
    input.addressBook !== undefined && input.addressBook.length > 0
      ? `Persona Pairwise Address Book:\n- ${input.addressBook.join('\n- ')}`
      : '';
  const sceneGuide = input.plan.scenes
    .map(
      (s, i) =>
        `Scene ${i + 1} (${s.id}) — "${s.title}" [${s.mood}] · telop="${s.telop}" · cast=[${s.characterIds.map(displayCnOf).join(', ')}] · ~${s.lineBudget} lines\n  ${s.summary}`,
    )
    .join('\n');
  const exemplarBlock =
    input.ragFormatted !== undefined && input.ragFormatted.trim() !== ''
      ? input.ragFormatted
      : input.exemplars.length === 0
        ? '(no corpus exemplars)'
        : input.exemplars
            .slice(0, 3)
            .map((e, i) => `### Official GBP Exemplar ${i + 1}\n${e.text.slice(0, 700)}`)
            .join('\n\n');

  const system = [
    'You are the dialogue screenwriter for BanG Dream! Girls Band Party!.',
    'Write pure, vivid, in-character dialogue lines ONLY. Do NOT output Live2D motions, camera commands, BG IDs, or SEs.',
    '',
    'OFFICIAL GBP DIALOGUE CRAFT:',
    `- Target total lines: ${input.plan.targetLines} (respect per-scene budgets; NEVER rush or truncate).`,
    `- Keep each line natural & concise: CN avg ~16–22 chars (max 2 line breaks, ≤ ${LINE_LIMITS.cnWarn} chars soft / ${LINE_LIMITS.cnError} hard). Terse characters (Rana/Mutsumi) stay crisp (≤18 chars)!`,
    '- Use `……` silences, hesitation, interrupted phrasing, and emotional subtext naturally (~25–45% of lines in emotional scenes).',
    '- Inner monologues MUST be wrapped in full-width parentheses `（……）` with `monologue: true`, written strictly in first-person (`我` / thoughts) — NEVER copy the user prompt literally or describe onstage characters in third-person inside a monologue!',
    '- Double-check exact bandmate names (e.g., 花园多惠 is 多惠/おたえ, NEVER 惠惠!).',
    '- Include 1–3 short reaction beats (`……`, `欸？`, `哼`) and avoid therapy-speak, moralizing endings, or AI clichés ("我们都会越来越好", "这一刻终于明白了").',
    '- Only speak with characters present in each scene’s cast list (or `speakerId: 900000` with `displayName: "A＆B"` for genuine duo reactions).',
    '',
    voiceBible,
    input.personaBlock ?? '',
    honorificGuide,
    addressGuide,
    '',
    'Return ONE JSON object:',
    JSON.stringify(
      {
        lines: [
          {
            sceneId: input.plan.scenes[0]?.id ?? 'scene-1',
            speakerId: input.plan.cast[0]?.characterId ?? 36,
            displayName: input.plan.cast[0]?.displayName ?? '灯',
            text: '……',
            monologue: false,
            reaction: false,
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');

  const user = [
    input.sharedPrefix,
    '',
    '## Scene Breakdown',
    sceneGuide,
    '',
    '## Official Corpus Reference (tone & cadence only — do not copy plots)',
    exemplarBlock,
    input.expandHint ? `\n## Expansion Instruction\n${input.expandHint}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ---------------------------------------------------------------------------
// Pass 3: Storyboard by Line-ID Reference
// ---------------------------------------------------------------------------

interface StoryboardLineRef {
  readonly line: string;
  readonly stageMode?: 'solo_speaker' | 'duo' | 'enter_slide';
  readonly motions?: readonly {
    readonly characterId?: number;
    readonly motionName?: string;
    readonly expressionName?: string;
    readonly delaySec?: number;
  }[];
  readonly closeWindow?: boolean;
  readonly waitBeforeSec?: number;
  readonly se?: string;
  readonly fx?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function throwIfSignalAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Story generation aborted');
}

/** Whitelist cue fields and primitive types so malformed LLM JSON cannot crash merge. */
function normalizeStoryboardCues(raw: unknown): StoryboardLineRef[] {
  if (!Array.isArray(raw)) return [];
  const out: StoryboardLineRef[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const line = typeof item['line'] === 'string' ? item['line'].trim() : '';
    if (line === '') continue;
    const rawStage = item['stageMode'];
    const stageMode =
      rawStage === 'solo_speaker' || rawStage === 'duo' || rawStage === 'enter_slide'
        ? rawStage
        : undefined;
    const motions: Array<{
      characterId?: number;
      motionName?: string;
      expressionName?: string;
      delaySec?: number;
    }> = [];
    if (Array.isArray(item['motions'])) {
      for (const mRaw of item['motions']) {
        if (!isPlainRecord(mRaw)) continue;
        motions.push({
          ...(typeof mRaw['characterId'] === 'number' && Number.isFinite(mRaw['characterId'])
            ? { characterId: mRaw['characterId'] }
            : {}),
          ...(typeof mRaw['motionName'] === 'string' && mRaw['motionName'].trim() !== ''
            ? { motionName: mRaw['motionName'].trim() }
            : {}),
          ...(typeof mRaw['expressionName'] === 'string' && mRaw['expressionName'].trim() !== ''
            ? { expressionName: mRaw['expressionName'].trim() }
            : {}),
          ...(typeof mRaw['delaySec'] === 'number' && Number.isFinite(mRaw['delaySec'])
            ? { delaySec: mRaw['delaySec'] }
            : {}),
        });
      }
    }
    out.push({
      line,
      ...(stageMode === undefined ? {} : { stageMode }),
      ...(Array.isArray(item['motions']) ? { motions } : {}),
      ...(typeof item['closeWindow'] === 'boolean' ? { closeWindow: item['closeWindow'] } : {}),
      ...(typeof item['waitBeforeSec'] === 'number' && Number.isFinite(item['waitBeforeSec'])
        ? { waitBeforeSec: item['waitBeforeSec'] }
        : {}),
      ...(typeof item['se'] === 'string' && item['se'].trim() !== ''
        ? { se: item['se'].trim() }
        : {}),
      ...(typeof item['fx'] === 'string' && item['fx'].trim() !== ''
        ? { fx: item['fx'].trim() }
        : {}),
    });
  }
  return out;
}

function extractPromptQuotedLines(prompt: string): string[] {
  const quotes = new Set<string>();
  for (const re of [/「([^「」\n]{1,80})」/g, /“([^“”\n]{1,80})”/g, /"([^"\n]{2,80})"/g]) {
    for (const match of prompt.matchAll(re)) {
      const q = match[1]?.trim() ?? '';
      const hasCjk = /[\u3400-\u9fff\u3040-\u30ff]/.test(q);
      if (q !== '' && (hasCjk || (q.length >= 4 && /\s/.test(q)))) quotes.add(q);
    }
  }
  return [...quotes].slice(0, 12);
}

const VALID_FX_TAGS = new Set([
  'shake_window',
  'shake_screen',
  'white_out_in',
  'flashback_in',
  'flashback_out',
  'rain_on',
  'rain_off',
  'film_noise_on',
  'film_noise_off',
  'kira_on',
  'kira_off',
  'evening_on',
  'night_on',
]);

function buildStoryboardMessages(input: {
  sharedPrefix: string;
  plan: LongStoryPlan;
  dialogue: readonly DialogueLine[];
  manifests: Readonly<Record<string, ModelManifestEntry>>;
  semantics: Readonly<Record<string, CostumeLive2dSemantics | null>>;
  candidateSe: readonly SeCatalogEntry[];
  actingGuide?: string;
  directingPrecedents?: string;
}): LlmMessage[] {
  const actorMenus = input.plan.cast.map((m) => {
    const manifest = input.manifests[m.costumeType];
    const sem = input.semantics[m.costumeType];
    const motions = manifest?.motions.length ? manifest.motions : DEFAULT_ALLOWED_MOTIONS;
    const exprs = manifest?.expressions.length ? manifest.expressions : DEFAULT_ALLOWED_EXPRESSIONS;
    const verifiedExprs = formatCurveVerifiedExpressions(exprs, sem, 16);
    const clipDurs = formatMotionDurations(motions, sem, 20);
    return [
      `- ${m.characterId} ${m.displayName} (${m.costumeType})`,
      `  motions: ${formatAnnotatedMotions(motions, input.plan.era, 28)}`,
      clipDurs,
      `  expressions: ${verifiedExprs ?? formatAnnotatedExpressions(exprs, 14)}`,
    ]
      .filter(Boolean)
      .join('\n');
  });

  const dialogueSheet = input.dialogue
    .map(
      (l) =>
        `${l.id} [${l.sceneId}] ${l.displayName}(${l.speakerId})${l.monologue ? ' [独白]' : ''}: ${l.text.replace(/\n/g, ' / ')}`,
    )
    .join('\n');

  const isClassic = input.plan.era === 'classic';
  const system = [
    'You are the Live2D director for BanG Dream! Girls Band Party! (calibrated directly from 144 official Bestdori scenario JSONs!).',
    'You receive VERBATIM locked dialogue lines (`l1..lN`). Return directing cues ONLY, referencing each line by `{ "line": "lN", ... }`. Do NOT rewrite dialogue text!',
    '',
    'OFFICIAL GBP 144-EPISODE DIRECTING FORMULA:',
    '- Cover EVERY line id from `l1` to the final line in order.',
    '- NO camera movement — keep a fixed 1.0× full-stage frame throughout (do NOT emit any `camera` field).',
    '- Max 2 actors visible on stage at once.',
    '- **Dynamic Solo ↔ Duo Staging (`stageMode`)**:',
    '  - Official GBP opens with **1 actor SOLO** in 80.6% of episodes (`stageMode: "solo_speaker"` on `l1`), then brings the partner in 1–3 lines later (`stageMode: "duo"` or `"enter_slide"` for energetic rush-in!).',
    '  - Use **3–6 crisp Solo ↔ Duo cuts** per 30-line episode (`"solo_speaker"` on inner monologues, quiet confessions, dramatic punchlines; `"duo"` when the partner replies or banters).',
    '- **Mid-Line Async Motion Swaps (`motions[].delaySec`) — CRITICAL (48% of official GBP talks!)**:',
    '  - On roughly **25–40%** of longer lines ≥ 22 chars (not every line!), schedule **2 gestures for the speaker**: one at `delaySec: 0` and a calm follow-up shift at `delaySec: 2.2..3.2` (official GBP p50 is ~2.8s; never chop a 3.7s clip in half at 1.4s!).',
    '  - Add subtle **listener reactions** (`characterId: partner`, `delaySec: 0`) on ~20–30% of duo lines (nod, smile, surprised, frown — never freeze the partner for 4+ straight lines!).',
    '- NEVER repeat the exact same non-idle motion back-to-back for the same character!',
    isClassic
      ? '- **Classic Era Calibration (55 official eps)**: prefer lively `nf02..05` (~40%), `smile01..03`, `surprised01`, `angry01`, `sad01`, `serious01`, `eeto01`, `gattsu01` (keep `nnf*` minimal, ≤ 8%). Override `expressionName` on **~8–15%** of emotional peaks using real curve labels above (`smile01`/`smile03`/`serious01`/`sad01`/`surprised01`/`shame01`/`angry01` — avoid `nf01` closed-eye override).'
      : '- **Modern S3 / MyGO Calibration (89 official eps)**: blend `nf*` (~30%) + `nnf*` (~20–30%) + emotional clips (`smile01/02`, `sad01`, `serious01`, `surprised01`). Override `expressionName` on **~15–22%** of emotional lines using real curve labels above (note: `036 smile01` is a soft closed-eye smile!).',
    '- **Official GBP FX & Emotion Icons** (NO camera!):',
    '  - Floating emotion icons (`emotion`) are DISABLED for AI scripts (official GBP CN ships zero stickers) — omit `emotion` and express mood through Live2D motions/expressions instead.',
    '  - `fx`: optional `shake_window` (tsukkomi/shock, 0.5s), `shake_screen` (physical bump, 0.5s), `white_out_in` (revelation/flash), `flashback_in` / `flashback_out`, `rain_on` / `rain_off`, `film_noise_on` / `film_noise_off`, `kira_on` / `kira_off`, `evening_on`, `night_on`.',
    '- Use `closeWindow: true` on 2–4 dramatic pauses / turn beats (official avg 4.2/ep).',
    '- Use `waitBeforeSec` (0.6–1.6s) sparingly on heavy silences or breath beats (4–8 total).',
    '- Pair subtle `se` cues on 2–5 concrete physical actions (door, knock, footsteps, phone, bell, guitar, rain, page turn). Copy the FULL quoted `"bundle:SE_NAME"` verbatim from the SE menu — NEVER omit `:SE_NAME`!',
    '',
    'Return ONE JSON object:',
    JSON.stringify(
      {
        cues: [
          {
            line: 'l1',
            stageMode: 'solo_speaker',
            motions: [
              {
                characterId: input.plan.cast[0]?.characterId ?? 36,
                motionName: isClassic ? 'nf02' : 'nnf02',
                expressionName: 'default',
                delaySec: 0,
              },
              {
                characterId: input.plan.cast[0]?.characterId ?? 36,
                motionName: isClassic ? 'smile01' : 'nnf04',
                expressionName: 'default',
                delaySec: 1.6,
              },
            ],
            closeWindow: false,
            waitBeforeSec: 0,
            se: input.candidateSe[0]?.id ?? null,
            fx: null,
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');

  const user = [
    input.sharedPrefix,
    '',
    '## Actor Live2D Clips (use ONLY listed names; expressions show REAL curve measurements)',
    actorMenus.join('\n'),
    input.actingGuide ? `\n${input.actingGuide}` : '',
    input.directingPrecedents
      ? `\n## Official Directing Precedents\n${input.directingPrecedents}`
      : '',
    '',
    '## Candidate SE (optional)',
    formatSeMenu(input.candidateSe),
    '',
    `## Locked Dialogue Lines (${input.dialogue.length} lines)`,
    dialogueSheet,
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ---------------------------------------------------------------------------
// Verbatim Merge
// ---------------------------------------------------------------------------

function mergeLongStory(input: {
  storyId: string;
  prompt: string;
  language: StoryLanguage;
  plan: LongStoryPlan;
  dialogue: readonly DialogueLine[];
  cues: readonly StoryboardLineRef[];
  manifests: Readonly<Record<string, ModelManifestEntry>>;
  catalog: FullAssetCatalog;
  warnings: string[];
}): StoryScript {
  const cueByLine = new Map<string, StoryboardLineRef>();
  for (const cue of input.cues) {
    if (cue && typeof cue.line === 'string' && !cueByLine.has(cue.line)) {
      cueByLine.set(cue.line, cue);
    }
  }

  const validSeIds = input.catalog.se.map((s) => s.id);
  const castById = new Map(input.plan.cast.map((m) => [m.characterId, m]));
  const sceneById = new Map(input.plan.scenes.map((s) => [s.id, s]));
  const isModernMygo =
    input.plan.era !== 'classic' &&
    (input.plan.bandIds.includes(45) || input.plan.bandIds.includes(46));
  const fadeDur = isModernMygo ? 1.2 : 0.8;
  const beats: StoryBeat[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${(seq += 1)}`;

  const onstage = new Set<number>();
  const onstageSlots = new Map<number, { slot: StageSlot; offset: number }>();
  const lockedDuoSlot = new Map<number, StageSlot>();
  let currentSceneId = '';
  let currentBgId = input.plan.scenes[0]?.bgId ?? 'bg01000';
  let currentBgm: string | null = input.plan.noBgm ? null : (input.plan.scenes[0]?.bgm ?? null);
  let lastTelop = '';
  const lastMotionByChar = new Map<number, string>();
  let rainActive = false;
  let rainPrefabName = 'rain';
  let flashbackActive = false;
  let lastFormationCutLine = -10;
  const promptWantsRain = /雨|rain/i.test(input.prompt);
  const bgInfoById = new Map(input.catalog.backgrounds.map((b) => [b.bgId, b]));
  const closePrevSay = (): void => {
    for (let i = beats.length - 1; i >= 0; i -= 1) {
      const prev = beats[i]!;
      if (prev.kind === 'say') {
        if (!prev.closeWindow) beats[i] = { ...prev, closeWindow: true };
        break;
      }
      if (prev.kind === 'wait' && prev.durationSec >= 0.4) continue;
      if (prev.kind === 'layout' || prev.kind === 'effect' || prev.kind === 'sound') continue;
      break;
    }
  };

  const pushHide = (cid: number): void => {
    const actor = castById.get(cid);
    const slot = onstageSlots.get(cid)?.slot ?? 4;
    beats.push({
      kind: 'layout',
      id: nextId('lay'),
      layoutType: 3,
      characterId: cid,
      costumeType: actor?.costumeType ?? `${String(cid).padStart(3, '0')}_casual-2023`,
      sideFrom: slot,
      sideTo: slot,
      sideFromOffsetX: 0,
      sideToOffsetX: 0,
      depthType: 0,
      moveSpeedType: 0,
      delaySec: 0,
      blocking: false,
    });
    onstage.delete(cid);
    onstageSlots.delete(cid);
  };

  const pushMove = (cid: number, targetSlot: StageSlot, speed: 0 | 1 | 2 = 1): void => {
    const prev = onstageSlots.get(cid);
    const actor = castById.get(cid);
    beats.push({
      kind: 'layout',
      id: nextId('lay'),
      layoutType: 1,
      characterId: cid,
      costumeType: actor?.costumeType ?? `${String(cid).padStart(3, '0')}_casual-2023`,
      sideFrom: prev?.slot ?? targetSlot,
      sideTo: targetSlot,
      sideFromOffsetX: prev?.offset ?? 0,
      sideToOffsetX: 0,
      depthType: 0,
      moveSpeedType: speed,
      delaySec: 0,
      blocking: false,
    });
    onstageSlots.set(cid, { slot: targetSlot, offset: 0 });
  };

  const pushAppear = (cid: number, targetSlot: StageSlot, slideIn = false): void => {
    const actor = castById.get(cid);
    beats.push({
      kind: 'layout',
      id: nextId('lay'),
      layoutType: slideIn ? 1 : 2,
      characterId: cid,
      costumeType: actor?.costumeType ?? `${String(cid).padStart(3, '0')}_casual-2023`,
      sideFrom: slideIn ? (targetSlot === 7 ? 8 : 0) : targetSlot,
      sideTo: targetSlot,
      sideFromOffsetX: 0,
      sideToOffsetX: 0,
      depthType: 0,
      moveSpeedType: slideIn ? 2 : 0,
      delaySec: 0,
      blocking: false,
    });
    onstage.add(cid);
    onstageSlots.set(cid, { slot: targetSlot, offset: 0 });
  };

  const applyFxTag = (tag: string): void => {
    switch (tag) {
      case 'shake_window':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 6,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.5,
          blocking: false,
        });
        break;
      case 'shake_screen':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 5,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.5,
          blocking: false,
        });
        break;
      case 'white_out_in':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 4,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.45,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 3,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.55,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        break;
      case 'flashback_in':
        flashbackActive = true;
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 4,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.6,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 9,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.4,
          blocking: false,
        });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: 'film_noise',
          stringValSub: 'scenario/effects/film_noise',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 3,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.6,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        break;
      case 'flashback_out':
        flashbackActive = false;
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 4,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.6,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 10,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.4,
          blocking: false,
        });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 16,
          stringVal: 'film_noise',
          stringValSub: 'scenario/effects/film_noise',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 3,
          stringVal: '',
          stringValSub: '',
          animationTriggerName: '',
          durationSec: 0.6,
          blocking: false,
        });
        beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
        break;
      case 'rain_on': {
        rainActive = true;
        const curBg = bgInfoById.get(currentBgId);
        rainPrefabName = curBg?.indoor === true ? 'rain_indoor' : 'rain';
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: rainPrefabName,
          stringValSub: `scenario/effects/${rainPrefabName}`,
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      }
      case 'rain_off':
        rainActive = false;
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 16,
          stringVal: rainPrefabName,
          stringValSub: `scenario/effects/${rainPrefabName}`,
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'film_noise_on':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: 'film_noise',
          stringValSub: 'scenario/effects/film_noise',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'film_noise_off':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 16,
          stringVal: 'film_noise',
          stringValSub: 'scenario/effects/film_noise',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'kira_on':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: 'kira01',
          stringValSub: 'scenario/effects/kira01',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'kira_off':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 16,
          stringVal: 'kira01',
          stringValSub: 'scenario/effects/kira01',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'evening_on':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: 'evening',
          stringValSub: 'scenario/effects/evening',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      case 'night_on':
        beats.push({
          kind: 'effect',
          id: nextId('fx'),
          effectType: 15,
          stringVal: 'night',
          stringValSub: 'scenario/effects/night',
          animationTriggerName: '',
          durationSec: 0,
          blocking: false,
        });
        break;
      default:
        break;
    }
  };

  const stageScene = (
    scene: LongStoryScenePlan,
    isFirst: boolean,
    firstLine: DialogueLine,
    firstCue: StoryboardLineRef | undefined,
  ): void => {
    if (isFirst) {
      // Official GBP opening: BlackIn -> optional rain/mood -> solo Telop on clean BG!
      beats.push({
        kind: 'effect',
        id: nextId('fx'),
        effectType: 1,
        stringVal: '',
        stringValSub: '',
        animationTriggerName: '',
        durationSec: fadeDur,
        blocking: false,
      });
      if (promptWantsRain || /雨|rain/i.test(`${scene.mood} ${scene.summary} ${scene.title}`)) {
        applyFxTag('rain_on');
      } else if (/黄昏|夕阳|傍晚|evening|sunset/i.test(`${scene.telop} ${scene.mood}`)) {
        applyFxTag('evening_on');
      } else if (/夜|night/i.test(`${scene.telop} ${scene.mood}`)) {
        applyFxTag('night_on');
      }
      beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
    } else if (scene.bgId !== currentBgId) {
      // Official GBP scene cut: closeWindow -> BlackOut -> Hide -> BG swap -> BlackIn!
      for (let i = beats.length - 1; i >= 0; i -= 1) {
        const prev = beats[i]!;
        if (prev.kind === 'say') {
          if (!prev.closeWindow) beats[i] = { ...prev, closeWindow: true };
          break;
        }
      }
      beats.push({
        kind: 'effect',
        id: nextId('fx'),
        effectType: 2,
        stringVal: '',
        stringValSub: '',
        animationTriggerName: '',
        durationSec: fadeDur,
        blocking: false,
      });
      beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
      for (const activeId of [...onstage]) pushHide(activeId);
      beats.push({
        kind: 'effect',
        id: nextId('fx'),
        effectType: 7,
        stringVal: scene.bgBundle,
        stringValSub: scene.bgId,
        animationTriggerName: '',
        durationSec: 0,
        blocking: false,
      });
      beats.push({
        kind: 'effect',
        id: nextId('fx'),
        effectType: 1,
        stringVal: '',
        stringValSub: '',
        animationTriggerName: '',
        durationSec: fadeDur,
        blocking: false,
      });
      beats.push({ kind: 'wait', id: nextId('wait'), durationSec: fadeDur });
      currentBgId = scene.bgId;
    }

    const nextBgm = input.plan.noBgm ? null : scene.bgm;
    if (!isFirst && nextBgm !== currentBgm) {
      beats.push({
        kind: 'sound',
        id: nextId('snd'),
        channel: 'bgm',
        bgm: nextBgm,
        volume: 1,
        durationSec: 0,
        blocking: false,
      });
      currentBgm = nextBgm;
    }

    // Play location telop cleanly BEFORE actors enter (matches official GBP footage!).
    const cleanTelop = scene.telop.trim();
    if (cleanTelop !== '' && cleanTelop !== lastTelop) {
      if (!isFirst) {
        for (let i = beats.length - 1; i >= 0; i -= 1) {
          const prev = beats[i]!;
          if (prev.kind === 'say') {
            if (!prev.closeWindow) beats[i] = { ...prev, closeWindow: true };
            break;
          }
        }
      }
      beats.push({
        kind: 'telop',
        id: nextId('telop'),
        text: cleanTelop,
        durationSec: 2.2,
        position: 'center',
      });
      lastTelop = cleanTelop;
    }

    // Exit actors not in the new scene so cast never accumulates across scenes.
    for (const activeId of [...onstage]) {
      if (scene.characterIds.includes(activeId)) continue;
      pushHide(activeId);
    }

    // Official GBP opens with 1 actor SOLO (4) in 80.6% of episodes unless cue asks for duo!
    const wantSoloOpening =
      isFirst &&
      firstCue?.stageMode !== 'duo' &&
      firstLine.speakerId > 0 &&
      firstLine.speakerId < DUO_SPEAKER_ID &&
      castById.has(firstLine.speakerId);

    const entering = (
      wantSoloOpening ? [firstLine.speakerId] : scene.characterIds.filter((id) => !onstage.has(id))
    ).slice(0, MAX_SIMULTANEOUS_ON_STAGE);

    const finalStageIds = [...new Set([...onstage, ...entering])].slice(
      0,
      MAX_SIMULTANEOUS_ON_STAGE,
    );
    const totalVisible = finalStageIds.length;

    // Lock duo side per character for this scene so actors never teleport-swap left<->right.
    lockedDuoSlot.clear();
    scene.characterIds.slice(0, MAX_SIMULTANEOUS_ON_STAGE).forEach((cid, idx) => {
      lockedDuoSlot.set(cid, (idx === 0 ? 3 : 7) as StageSlot);
    });

    const desiredPos = new Map<number, { slot: StageSlot; offset: number }>();
    finalStageIds.forEach((cid, idx) => {
      const slot = (
        totalVisible <= 1 ? 4 : (lockedDuoSlot.get(cid) ?? (idx === 0 ? 3 : 7))
      ) as StageSlot;
      desiredPos.set(cid, { slot, offset: 0 });
    });

    for (const activeId of [...onstage]) {
      const prev = onstageSlots.get(activeId);
      const target = desiredPos.get(activeId);
      if (target && (!prev || prev.slot !== target.slot || prev.offset !== target.offset)) {
        pushMove(activeId, target.slot, 1);
      }
    }

    for (const cid of entering) {
      if (onstage.has(cid)) continue;
      const target = desiredPos.get(cid) ?? { slot: 4 as StageSlot, offset: 0 };
      pushAppear(cid, target.slot, false);
    }
  };

  for (let lineIdx = 0; lineIdx < input.dialogue.length; lineIdx += 1) {
    const line = input.dialogue[lineIdx]!;
    const scene = sceneById.get(line.sceneId) ?? input.plan.scenes[0]!;
    const cue = cueByLine.get(line.id);
    if (scene.id !== currentSceneId) {
      stageScene(scene, currentSceneId === '', line, cue);
      currentSceneId = scene.id;
    }

    // Dynamic Solo (4) <-> Duo (3, 7) cuts matching official GBP (no camera!).
    // Enforce a 5-line cooldown + locked duo slots so partners never ping-pong or swap sides.
    const isRealSpeaker =
      line.speakerId > 0 && line.speakerId < DUO_SPEAKER_ID && castById.has(line.speakerId);
    const canCut = lineIdx - lastFormationCutLine >= 5;
    const requestedSolo =
      (cue?.stageMode === 'solo_speaker' && canCut) ||
      (line.monologue && lineIdx > 0 && onstage.size >= 2 && canCut);
    const requestedDuo = cue?.stageMode === 'duo' || cue?.stageMode === 'enter_slide';

    if (requestedSolo && isRealSpeaker && onstage.size >= 2) {
      for (const activeId of [...onstage]) {
        if (activeId !== line.speakerId) pushHide(activeId);
      }
      if (onstage.has(line.speakerId) && onstageSlots.get(line.speakerId)?.slot !== 4) {
        pushMove(line.speakerId, 4, 1);
      }
      lastFormationCutLine = lineIdx;
    } else if (
      requestedDuo &&
      (canCut || !onstage.has(line.speakerId)) &&
      onstage.size < MAX_SIMULTANEOUS_ON_STAGE &&
      scene.characterIds.length >= 2
    ) {
      const partner = scene.characterIds.find((id) => !onstage.has(id) && castById.has(id));
      if (partner !== undefined) {
        const rem = [...onstage][0];
        if (rem !== undefined) {
          const remSlot: StageSlot =
            lockedDuoSlot.get(rem) ?? (rem === scene.characterIds[0] ? 3 : 7);
          if (onstageSlots.get(rem)?.slot !== remSlot) pushMove(rem, remSlot, 1);
          pushAppear(partner, remSlot === 3 ? 7 : 3, cue?.stageMode === 'enter_slide');
          lastFormationCutLine = lineIdx;
        }
      }
    }

    // Ensure spoken line's character is visible on stage (except monologue / duo / offscreen).
    if (!line.monologue && isRealSpeaker && !onstage.has(line.speakerId)) {
      if (onstage.size >= MAX_SIMULTANEOUS_ON_STAGE) {
        const dropId =
          [...onstage].find((id) => !scene.characterIds.includes(id)) ?? [...onstage][0];
        if (dropId !== undefined) pushHide(dropId);
      }
      const remainingId = [...onstage][0];
      let targetSlot: StageSlot = 4;
      if (remainingId !== undefined) {
        const remPos = onstageSlots.get(remainingId);
        const remSlot: StageSlot = lockedDuoSlot.get(remainingId) ?? (remPos?.slot === 7 ? 7 : 3);
        if (!remPos || remPos.slot !== remSlot || remPos.offset !== 0) {
          pushMove(remainingId, remSlot, 1);
        }
        targetSlot = remSlot === 3 ? 7 : 3;
      }
      pushAppear(line.speakerId, targetSlot, cue?.stageMode === 'enter_slide');
      lastFormationCutLine = lineIdx;
    }

    if (cue?.waitBeforeSec && cue.waitBeforeSec >= 0.3 && cue.waitBeforeSec <= 3.0) {
      if (cue.waitBeforeSec >= 0.9) closePrevSay();
      const prevBeat = beats[beats.length - 1];
      if (prevBeat?.kind !== 'wait') {
        beats.push({
          kind: 'wait',
          id: nextId('wait'),
          durationSec: Math.round(cue.waitBeforeSec * 100) / 100,
        });
      }
    }
    if (cue?.fx && typeof cue.fx === 'string' && VALID_FX_TAGS.has(cue.fx.trim())) {
      applyFxTag(cue.fx.trim());
    }
    if (cue?.se && typeof cue.se === 'string' && cue.se.trim() !== '') {
      const matched = nearestCanonical(cue.se.trim(), validSeIds);
      if (matched) {
        const entry = input.catalog.se.find((s) => s.id === matched);
        if (entry) {
          if (/RAIN/i.test(entry.seName) && !rainActive) applyFxTag('rain_on');
          beats.push({
            kind: 'sound',
            id: nextId('se'),
            channel: 'se',
            bgm: null,
            seBundleName: entry.seBundleName,
            se: entry.seName,
            volume: 0.9,
            durationSec: 0,
            blocking: false,
          });
        }
      } else {
        input.warnings.push(`Dropped unknown SE cue "${cue.se}" on ${line.id}`);
      }
    }
    // Camera moves and floating emotion stickers are disabled — express mood via Live2D.

    const rawTrimmed = line.text.trim();
    const isWrapped = /^[（(].+[）)]$/s.test(rawTrimmed);
    const lipSyncMode = isWrapped || line.monologue ? 2 : line.speakerId === 0 ? 0 : 1;
    const wrappedBody = lipSyncMode === 2 && !isWrapped ? `（${rawTrimmed}）` : rawTrimmed;
    const body = balanceVisualRows(wrappedBody, 24);
    const estVoiceSec = estimateVoiceDurationSec(body, input.language);

    // Resolve motion cues against REAL per-costume manifests with Levenshtein repair.
    // Preserves mid-line `delaySec > 0` swaps clamped safely inside `estVoiceSec - 0.5`!
    const motions: SayBeat['motions'] = [];
    const cueMotions = Array.isArray(cue?.motions) ? cue.motions : [];
    for (const m of cueMotions) {
      if (typeof m !== 'object' || m === null) continue;
      const cid =
        typeof m.characterId === 'number' && Number.isFinite(m.characterId)
          ? m.characterId
          : line.speakerId;
      if (!onstage.has(cid)) continue;
      const actor = castById.get(cid);
      const manifest = actor ? input.manifests[actor.costumeType] : undefined;
      const allowedM = manifest?.motions.length ? manifest.motions : DEFAULT_ALLOWED_MOTIONS;
      const allowedE = manifest?.expressions.length
        ? manifest.expressions.includes('default')
          ? manifest.expressions
          : ['default', ...manifest.expressions]
        : DEFAULT_ALLOWED_EXPRESSIONS;
      let mName =
        typeof m.motionName === 'string' && m.motionName.trim() !== ''
          ? nearestCanonical(m.motionName, allowedM)
          : null;
      if (!mName)
        mName = allowedM.includes('nnf01')
          ? 'nnf01'
          : allowedM.includes('idle01')
            ? 'idle01'
            : allowedM[0]!;
      // Avoid repeating identical motion back-to-back across ANY allowed clip.
      if (lastMotionByChar.get(cid) === mName && !/^idle/i.test(mName)) {
        const alt =
          allowedM.find((cand) => cand !== mName && /^(nnf|nf)/i.test(cand)) ??
          allowedM.find((cand) => cand !== mName && !/^idle/i.test(cand));
        if (alt) mName = alt;
      }
      lastMotionByChar.set(cid, mName);
      let eName =
        typeof m.expressionName === 'string' && m.expressionName.trim() !== ''
          ? nearestCanonical(m.expressionName, allowedE)
          : 'default';
      if (!eName || eName.toLowerCase() === 'nf01') eName = 'default';

      const rawDelay =
        typeof m.delaySec === 'number' && Number.isFinite(m.delaySec) ? Math.max(0, m.delaySec) : 0;
      let safeDelay = 0;
      if (rawDelay > 0.05) {
        const maxDelay = Math.max(0, Math.round((estVoiceSec - 0.55) * 100) / 100);
        if (maxDelay < 0.8) continue; // Line too short for a safe mid-line motion swap.
        safeDelay = Math.min(rawDelay, maxDelay);
      }
      motions.push({
        characterId: cid,
        motionName: mName,
        expressionName: eName,
        timingSyncValue: 0,
        delaySec: Math.round(safeDelay * 100) / 100,
      });
    }

    const isOffscreenMonologue =
      lipSyncMode === 2 &&
      line.speakerId > 0 &&
      line.speakerId < DUO_SPEAKER_ID &&
      !onstage.has(line.speakerId);

    beats.push({
      kind: 'say',
      id: line.id,
      speakerId: line.speakerId,
      displayName: canonicalSpeakerLabel(line.speakerId, line.displayName),
      body,
      lipSyncMode,
      motions,
      closeWindow: cue?.closeWindow === true,
      hideWindowOnStart: false,
      offscreen: isOffscreenMonologue,
    });
  }

  // Official GBP episode close: close final window -> brief breath -> BlackOut!
  for (let i = beats.length - 1; i >= 0; i -= 1) {
    const prev = beats[i]!;
    if (prev.kind === 'say') {
      if (!prev.closeWindow) beats[i] = { ...prev, closeWindow: true };
      break;
    }
  }
  if (flashbackActive) applyFxTag('flashback_out');
  beats.push({ kind: 'wait', id: nextId('wait'), durationSec: 0.45 });
  beats.push({
    kind: 'effect',
    id: nextId('fx'),
    effectType: 2,
    stringVal: '',
    stringValSub: '',
    animationTriggerName: '',
    durationSec: isModernMygo ? 1.2 : 0.7,
    blocking: false,
  });
  beats.push({ kind: 'wait', id: nextId('wait'), durationSec: isModernMygo ? 1.2 : 0.7 });

  const appearCharacters: AppearCharacter[] = input.plan.cast.map((m) => {
    const profile = getCharacterProfile(m.characterId);
    return {
      characterId: m.characterId,
      costumeType: m.costumeType,
      displayName: m.displayName,
      bandId: m.bandId,
      ...(profile ? { accentColor: profile.colorCode } : {}),
    };
  });

  const firstScene = input.plan.scenes[0];
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: input.storyId,
    title: input.plan.title,
    language: input.language,
    meta: {
      bandIds: [...input.plan.bandIds],
      era: input.plan.era,
      source: 'ai',
      allowEnsembleWide: false,
      prompt: input.prompt,
      createdAt: new Date().toISOString(),
    },
    appearCharacters,
    initial: {
      bgId: firstScene?.bgId ?? 'bg01000',
      bgBundle: firstScene?.bgBundle ?? 'bg/scenario100',
      bgm: input.plan.noBgm ? null : (firstScene?.bgm ?? null),
      bgmVolume: 1,
    },
    beats,
  });
}

// ---------------------------------------------------------------------------
// Public Runner
// ---------------------------------------------------------------------------

export async function generateLongBandoriStory(
  options: LongStoryOptions,
): Promise<LongStoryResult> {
  throwIfSignalAborted(options.signal);
  const language: StoryLanguage = options.language ?? 'cn';
  const maxScenes =
    options.maxScenes !== undefined && Number.isFinite(options.maxScenes)
      ? Math.max(1, Math.min(MAX_PLAN_SCENES, Math.floor(options.maxScenes)))
      : 6;
  const maxOnStage =
    options.maxOnStage !== undefined && Number.isFinite(options.maxOnStage)
      ? Math.max(1, Math.min(MAX_SIMULTANEOUS_ON_STAGE, Math.floor(options.maxOnStage)))
      : Math.min(MAX_SIMULTANEOUS_ON_STAGE, DEFAULT_MAX_ON_STAGE);
  const targetLines =
    options.targetLines !== undefined && Number.isFinite(options.targetLines)
      ? Math.max(6, Math.min(130, Math.floor(options.targetLines)))
      : 56;
  const mentions = extractPromptMentionedModels(options.prompt);
  const noBgm = NO_BGM_REQUEST_RE.test(options.prompt) || mentions.noBgm;
  const warnings: string[] = [];
  const unassignedLines: UnassignedSpeakerLine[] = [];
  const trace: LongStoryTrace[] = [];

  const bandIds =
    options.bandIds && options.bandIds.length > 0
      ? [...options.bandIds]
      : [
          ...new Set(mentions.characterIds.map((id) => getCharacterProfile(id)?.bandId ?? 0)),
        ].filter((id) => id > 0);
  const effectiveBandIds = bandIds.length > 0 ? bandIds : [45];
  const era = inferEra(effectiveBandIds, mentions.characterIds);

  // Build candidate roster lines for selected bands + mentioned characters.
  const rosterIds = [
    ...new Set([
      ...mentions.characterIds.filter((id) => !mentions.absentCharacterIds.includes(id)),
      ...CHARACTER_PROFILES.filter((p) => effectiveBandIds.includes(p.bandId)).map((p) => p.id),
    ]),
  ].slice(0, 12);

  const rosterLines = rosterIds.map((cid) => {
    const p = getCharacterProfile(cid);
    const outfits = selectPromptOutfits(options.catalog.outfits, cid, mentions.outfitClass, 6);
    const outfitStr = outfits.map((o) => `${o.names.cn ?? o.category}=${o.bundleKey}`).join(', ');
    return `- ${cid} ${p?.name.cn ?? cid} (${p?.speakingStyle.slice(0, 48) ?? ''}) | 服装: ${outfitStr}`;
  });

  const candidateBackgrounds = selectPromptBackgrounds(
    options.catalog.backgrounds,
    options.prompt,
    44,
  );
  const candidateBgm = selectPromptBgm(options.catalog.bgm, options.prompt, 34);
  const allBgIds = options.catalog.backgrounds.map((b) => b.bgId);
  const allBgmIds = options.catalog.bgm.map((b) => b.id);

  // ---- Pass 1: Plan + Understanding --------------------------------------
  const personaBrief =
    options.personas !== undefined && options.personas.length > 0
      ? planningPersonaPrompt(options.personas, rosterIds.slice(0, 8), {
          maxCharsPerChar: 480,
          era,
          contextText: options.prompt,
        })
      : '';
  const tPlan = Date.now();
  const planRes = await options.llm.completeJson<Record<string, unknown>>({
    messages: buildPlanMessages({
      prompt: options.prompt,
      language,
      bandIds: effectiveBandIds,
      targetLines,
      maxScenes,
      maxOnStage,
      candidateBackgrounds,
      candidateBgm,
      rosterLines,
      personaBrief,
    }),
    stage: 'plan',
    temperature: 0.65,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  trace.push({
    stage: 'plan',
    model: planRes.response.model,
    chars: planRes.response.content.length,
    durationMs: Date.now() - tPlan,
  });

  const rawPlan = planRes.data ?? {};
  const rawUnderstanding =
    typeof rawPlan.understanding === 'object' && rawPlan.understanding !== null
      ? (rawPlan.understanding as Record<string, unknown>)
      : {};
  const understanding: LongStoryUnderstanding = {
    plotBeats: strArr(rawUnderstanding.plotBeats, 10),
    backstory: strArr(rawUnderstanding.backstory, 6),
    knowledgeBoundaries: strArr(rawUnderstanding.knowledgeBoundaries, 6),
    pairwiseAddress: strArr(rawUnderstanding.pairwiseAddress, 10),
    quotedLines: [
      ...new Set([
        ...extractPromptQuotedLines(options.prompt),
        ...strArr(rawUnderstanding.quotedLines, 6),
      ]),
    ].slice(0, 16),
    avoidList: strArr(rawUnderstanding.avoidList, 8),
  };

  // Resolve cast deterministically (mentioned non-absent win; absent masked).
  const absent = new Set(mentions.absentCharacterIds);
  const rawCast = Array.isArray(rawPlan.cast) ? rawPlan.cast : [];
  const chosenIds: number[] = [];
  const requestedCostumes = new Map<number, string>();
  for (const id of mentions.characterIds) {
    if (!absent.has(id) && getCharacterProfile(id) && !chosenIds.includes(id)) chosenIds.push(id);
  }
  for (const item of rawCast) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const cid = typeof rec.characterId === 'number' ? rec.characterId : 0;
    if (!getCharacterProfile(cid) || absent.has(cid)) continue;
    if (!chosenIds.includes(cid) && chosenIds.length < 5) chosenIds.push(cid);
    if (typeof rec.costumeType === 'string') requestedCostumes.set(cid, rec.costumeType);
  }
  if (chosenIds.length === 0) {
    for (const id of rosterIds.slice(0, 3)) chosenIds.push(id);
  }

  const cast: LongStoryCastMember[] = chosenIds.map((cid, idx) => {
    const p = getCharacterProfile(cid)!;
    const costumeType = chooseCostumeForCharacter(
      options.catalog.outfits,
      cid,
      requestedCostumes.get(cid),
      mentions.outfitClass,
    );
    return {
      characterId: cid,
      displayName: displayCnOf(cid),
      costumeType,
      slot: slotForIndex(idx, Math.min(chosenIds.length, MAX_SIMULTANEOUS_ON_STAGE)),
      bandId: p.bandId,
    };
  });

  // Resolve scenes deterministically against full catalog + edit-distance repair.
  const rawScenes =
    Array.isArray(rawPlan.scenes) && rawPlan.scenes.length > 0
      ? rawPlan.scenes.slice(0, maxScenes)
      : [{}];
  const rawBudgets = rawScenes.map((s) =>
    typeof s === 'object' &&
    s !== null &&
    typeof (s as Record<string, unknown>).lineBudget === 'number'
      ? ((s as Record<string, unknown>).lineBudget as number)
      : Math.round(targetLines / rawScenes.length),
  );
  const budgets = reconcileBudgets(rawBudgets, targetLines);
  const scenes: LongStoryScenePlan[] = rawScenes.map((raw, idx) => {
    const rec = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const rawBg = typeof rec.bgId === 'string' ? rec.bgId : '';
    const bgIdMatched =
      nearestCanonical(rawBg, allBgIds) ??
      candidateBackgrounds[idx % Math.max(1, candidateBackgrounds.length)]?.bgId ??
      allBgIds[0] ??
      'bg01000';
    const bgObj = options.catalog.backgrounds.find((b) => b.bgId === bgIdMatched);
    const rawBgm = typeof rec.bgm === 'string' ? rec.bgm : '';
    const bgmMatched = noBgm
      ? null
      : rawBgm.toLowerCase() === '00_muon'
        ? '00_muon'
        : (nearestCanonical(rawBgm, allBgmIds) ??
          candidateBgm.find((b) => !b.isSilenceSentinel)?.id ??
          null);
    const sceneChars = Array.isArray(rec.characterIds)
      ? (rec.characterIds as unknown[])
          .filter((x): x is number => typeof x === 'number' && chosenIds.includes(x))
          .slice(0, maxOnStage)
      : [];
    return {
      id: `scene-${idx + 1}`,
      title:
        typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : `Scene ${idx + 1}`,
      mood: typeof rec.mood === 'string' && rec.mood.trim() ? rec.mood.trim() : 'everyday',
      locationHint: typeof rec.locationHint === 'string' ? rec.locationHint.trim() : '',
      telop:
        typeof rec.telop === 'string'
          ? rec.telop.trim().slice(0, 14)
          : bgObj?.labelCn.startsWith('背景 ')
            ? ''
            : (bgObj?.labelCn ?? ''),
      bgId: bgIdMatched,
      bgBundle: bgObj?.bundleKey ?? 'bg/scenario100',
      bgm: bgmMatched,
      characterIds:
        sceneChars.length > 0 ? sceneChars : chosenIds.slice(0, Math.min(2, chosenIds.length)),
      lineBudget: budgets[idx] ?? Math.round(targetLines / rawScenes.length),
      summary: typeof rec.summary === 'string' ? rec.summary.trim() : '',
    };
  });

  const plan: LongStoryPlan = {
    title:
      typeof rawPlan.title === 'string' && rawPlan.title.trim()
        ? rawPlan.title.trim()
        : 'Untitled Story',
    logline: typeof rawPlan.logline === 'string' ? rawPlan.logline.trim() : '',
    era,
    bandIds: effectiveBandIds,
    targetLines,
    noBgm,
    understanding,
    cast,
    scenes,
  };

  // Pre-resolve REAL per-costume model manifests BEFORE curve semantics!
  const manifests: Record<string, ModelManifestEntry> = {};
  const semantics: Record<string, CostumeLive2dSemantics | null> = {};
  for (const m of cast) {
    throwIfSignalAborted(options.signal);
    const preloaded = options.catalog.models?.[m.costumeType];
    if (preloaded) {
      manifests[m.costumeType] = preloaded;
    } else if (options.ensureModelManifest) {
      try {
        const fetched = await options.ensureModelManifest(m.costumeType, options.signal);
        throwIfSignalAborted(options.signal);
        if (fetched) manifests[m.costumeType] = fetched;
      } catch (err) {
        if (isAbortError(err, options.signal)) throw err;
        warnings.push(
          `Manifest fetch skipped for ${m.costumeType}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    semantics[m.costumeType] = loadCostumeLive2dSemantics(m.costumeType, options.cacheRoot);
  }

  // ---- Pass 2: Pure Dialogue Authorship + RAG -----------------------------
  const sharedPrefix = buildSharedPrefix(plan, options.prompt);
  const castIds = cast.map((m) => m.characterId);
  const ragQuery = [
    options.prompt,
    plan.title,
    ...scenes.map((s) => `${s.title} ${s.telop} ${s.mood}`),
  ].join(' ');
  let exemplars: RagExemplar[];
  let ragFormatted = '';
  let ragSections: RagSections | undefined;
  if (options.ragRetriever !== undefined) {
    const retrieved = await options.ragRetriever.retrieve({
      prompt: ragQuery,
      stage: 'dialogue',
      characterIds: castIds,
      bandIds: effectiveBandIds,
      location: scenes[0]?.telop,
      mood: scenes[0]?.mood,
      maxChunks: options.exemplarTopK ?? 6,
      maxCharBudget: 3600,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfSignalAborted(options.signal);
    ragSections = retrieved.sections;
    ragFormatted = formatRagSectionsForPrompt(retrieved.sections, { maxCharsPerSection: 1400 });
    exemplars = retrieved.items.map((item) => ({
      id: item.id,
      text: item.text,
      score: item.score,
      kind: item.sourceKind,
      scenarioId: item.scenarioId,
      metadata: item.metadata,
    }));
  } else {
    exemplars = retrieveExemplars(options.exemplarSource, ragQuery, options.exemplarTopK ?? 4, {
      bandIds: effectiveBandIds,
    });
  }
  const personaBlock =
    options.personas !== undefined && options.personas.length > 0
      ? dialoguePersonaPrompt(options.personas, castIds, {
          era,
          contextText: options.prompt,
          maxCharsPerChar: 2200,
        })
      : '';
  const addressBook =
    options.personas !== undefined && options.personas.length > 0
      ? extractPersonaAddressBook(options.personas, castIds, {
          era,
          contextText: options.prompt,
        })
      : [];

  const castIdSet = new Set(castIds);
  const normalizeLines = (rawLines: unknown): DialogueLine[] => {
    if (!Array.isArray(rawLines)) return [];
    const out: DialogueLine[] = [];
    const validSceneIds = new Set(scenes.map((s) => s.id));
    rawLines.forEach((raw, idx) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
      const rec = raw as Record<string, unknown>;
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (!text) return;
      const rawName = typeof rec.displayName === 'string' ? rec.displayName.trim() : '';
      // Real location banners are emitted as `telop` beats from `scene.telop`, never as spoken `say` lines.
      if (/^(?:地点横幅|横幅|telop|字幕条|转场)$/i.test(rawName)) return;
      const hasNumericSpeaker = typeof rec.speakerId === 'number' && Number.isFinite(rec.speakerId);
      const rawSpeaker = hasNumericSpeaker ? (rec.speakerId as number) : null;
      const directAllowed =
        rawSpeaker !== null &&
        (rawSpeaker === NPC_OR_CHORUS_ID ||
          rawSpeaker === DUO_SPEAKER_ID ||
          isRecurringNpcId(rawSpeaker) ||
          castIdSet.has(rawSpeaker));

      let speakerId: number = NPC_OR_CHORUS_ID;
      let unassignedSpeaker: string | undefined;
      if (directAllowed && rawSpeaker !== null) {
        speakerId = rawSpeaker;
      } else {
        // Try canonical alias / nickname resolution first (only if target is in plan.cast).
        const strippedName = rawName.replace(/(?:酱|さん|ちゃん|さま|君|くん)$/u, '').trim();
        const aliasProfile =
          (rawName !== '' ? findCharacterByName(rawName) : undefined) ??
          (strippedName !== '' && strippedName !== rawName
            ? findCharacterByName(strippedName)
            : undefined);
        if (aliasProfile !== undefined && castIdSet.has(aliasProfile.id)) {
          speakerId = aliasProfile.id;
        } else {
          // Still outside plan.cast: NEVER hand another character's line to cast[0]'s face/voice.
          speakerId = NPC_OR_CHORUS_ID;
          unassignedSpeaker =
            rawName !== ''
              ? rawName
              : aliasProfile !== undefined
                ? aliasProfile.name.cn
                : hasNumericSpeaker
                  ? `speaker#${rawSpeaker}`
                  : '旁白';
          unassignedLines.push({
            index: idx,
            name: unassignedSpeaker,
            speakerId: rawSpeaker,
          });
          warnings.push(
            `Unassigned speaker "${unassignedSpeaker}" (${rawSpeaker === null ? 'no speakerId' : `id ${rawSpeaker}`}) outside plan.cast -> narrator speakerId 0 (not cast[0])`,
          );
        }
      }

      const sceneId =
        typeof rec.sceneId === 'string' && validSceneIds.has(rec.sceneId)
          ? rec.sceneId
          : scenes[
              Math.min(
                scenes.length - 1,
                Math.floor((idx / Math.max(1, rawLines.length)) * scenes.length),
              )
            ]!.id;
      out.push({
        id: `l${out.length + 1}`,
        sceneId,
        speakerId,
        displayName:
          unassignedSpeaker !== undefined
            ? unassignedSpeaker
            : canonicalSpeakerLabel(speakerId, rawName),
        text,
        monologue:
          unassignedSpeaker !== undefined
            ? false
            : rec.monologue === true || /^[（(].+[）)]$/s.test(text),
        reaction: rec.reaction === true || text.replace(/[….\s!?！？]/g, '').length <= 2,
        ...(unassignedSpeaker !== undefined ? { unassignedSpeaker } : {}),
      });
    });
    return out;
  };

  throwIfSignalAborted(options.signal);
  const tDlg = Date.now();
  const dlgRes = await options.llm.completeJson<{ lines?: unknown }>({
    messages: buildDialogueMessages({
      sharedPrefix,
      plan,
      language,
      exemplars,
      personaBlock,
      addressBook,
      ragFormatted,
    }),
    stage: 'dialogue',
    temperature: 0.78,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  throwIfSignalAborted(options.signal);
  trace.push({
    stage: 'dialogue',
    model: dlgRes.response.model,
    chars: dlgRes.response.content.length,
    durationMs: Date.now() - tDlg,
  });
  let dialogue = normalizeLines(dlgRes.data?.lines);

  // One expansion pass if output came up empty or short (< 72% of targetLines).
  if (dialogue.length < Math.floor(targetLines * 0.72)) {
    const tExp = Date.now();
    try {
      const expRes = await options.llm.completeJson<{ lines?: unknown }>({
        messages: buildDialogueMessages({
          sharedPrefix,
          plan,
          language,
          exemplars,
          personaBlock,
          addressBook,
          ragFormatted,
          expandHint: `Previous draft only had ${dialogue.length} lines (target ${targetLines}). Rewrite the COMPLETE episode across all ${scenes.length} scenes with richer character beats, banter, and emotional pauses to reach ~${targetLines} lines.`,
        }),
        stage: 'dialogue-expand',
        temperature: 0.78,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      throwIfSignalAborted(options.signal);
      trace.push({
        stage: 'dialogue-expand',
        model: expRes.response.model,
        chars: expRes.response.content.length,
        durationMs: Date.now() - tExp,
      });
      const expanded = normalizeLines(expRes.data?.lines);
      if (expanded.length > dialogue.length) dialogue = expanded;
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      warnings.push('Dialogue expansion pass failed; keeping original draft.');
    }
  }
  if (dialogue.length === 0) {
    throw new Error('Dialogue generation produced zero usable `say` lines after expansion');
  }

  // ---- Pass 2.5: Independent Dialogue Polish (optional) ------------------
  if (options.enablePolish === true && dialogue.length > 0) {
    try {
      const polished = await polishBandoriDialogue({
        dialogue,
        language,
        era,
        castIds,
        quotedLines: plan.understanding.quotedLines,
        contextText: options.prompt,
        ...(options.personas === undefined ? {} : { personas: options.personas }),
        llm: options.llm,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      throwIfSignalAborted(options.signal);
      dialogue = [...polished.dialogue];
      trace.push({
        stage: 'dialogue-polish',
        model: polished.model,
        chars: polished.changedCount,
        durationMs: polished.durationMs,
      });
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      warnings.push(
        `Dialogue polish pass skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ---- Pass 3: Storyboard by Line-ID Reference ----------------------------
  const seQuery = `${options.prompt} ${dialogue
    .slice(0, 50)
    .map((l) => l.text)
    .join(' ')}`;
  const candidateSe = selectPromptSe(options.catalog.se, seQuery, 32);
  const actingGuide =
    options.personas !== undefined && options.personas.length > 0
      ? actingPersonaPrompt(options.personas, castIds, { era, contextText: options.prompt })
      : '';
  let directingPrecedents = '';
  if (options.ragRetriever !== undefined) {
    const dirRes = await options.ragRetriever.retrieve({
      prompt: `${options.prompt} ${scenes.map((s) => `${s.mood} ${s.telop}`).join(' ')}`,
      stage: 'directing',
      characterIds: castIds,
      bandIds: effectiveBandIds,
      maxChunks: 3,
      maxCharBudget: 1200,
      expandContext: false,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfSignalAborted(options.signal);
    if (dirRes.sections.directingPrecedents.length > 0) {
      directingPrecedents = dirRes.sections.directingPrecedents
        .map((item) => item.text.slice(0, 420))
        .join('\n\n');
    }
  } else if (ragSections !== undefined && ragSections.directingPrecedents.length > 0) {
    directingPrecedents = ragSections.directingPrecedents
      .map((item) => item.text.slice(0, 420))
      .join('\n\n');
  }
  let cues: StoryboardLineRef[] = [];
  const tSb = Date.now();
  try {
    const sbRes = await options.llm.completeJson<{ cues?: unknown }>({
      messages: buildStoryboardMessages({
        sharedPrefix,
        plan,
        dialogue,
        manifests,
        semantics,
        candidateSe,
        actingGuide,
        directingPrecedents,
      }),
      stage: 'storyboard',
      temperature: 0.45,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfSignalAborted(options.signal);
    trace.push({
      stage: 'storyboard',
      model: sbRes.response.model,
      chars: sbRes.response.content.length,
      durationMs: Date.now() - tSb,
    });
    cues = normalizeStoryboardCues(sbRes.data?.cues);
  } catch (err) {
    if (isAbortError(err, options.signal)) throw err;
    warnings.push(
      `Storyboard pass degraded to deterministic motions: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  throwIfSignalAborted(options.signal);
  let story = mergeLongStory({
    storyId: options.storyId ?? `long-${Date.now().toString(36)}`,
    prompt: options.prompt,
    language,
    plan,
    dialogue,
    cues,
    manifests,
    catalog: options.catalog,
    warnings,
  });

  // ---- Pass 4: Official Linter + Deterministic Repair ---------------------
  const allowedMotions: Record<number, readonly string[]> = {};
  const allowedExpressions: Record<number, readonly string[]> = {};
  const validCostumes: Record<number, readonly string[]> = {};
  for (const m of cast) {
    const manifest = manifests[m.costumeType];
    if (manifest) {
      allowedMotions[m.characterId] = manifest.motions;
      allowedExpressions[m.characterId] = manifest.expressions.includes('default')
        ? manifest.expressions
        : ['default', ...manifest.expressions];
    }
    validCostumes[m.characterId] = options.catalog.outfits
      .filter((o) => o.characterId === m.characterId)
      .map((o) => o.bundleKey);
  }
  const lintOptions: BandoriLinterOptions = {
    language,
    era,
    validBgIds: allBgIds,
    validBgmIds: allBgmIds,
    validSe: [...new Set(options.catalog.se.flatMap((s) => [s.id, s.seName]))],
    validCostumes,
    ...(Object.keys(allowedMotions).length > 0 ? { allowedMotions } : {}),
    ...(Object.keys(allowedExpressions).length > 0 ? { allowedExpressions } : {}),
    allowEnsembleWide: false,
    maxOnStage: MAX_SIMULTANEOUS_ON_STAGE,
  };

  const repaired = repairStoryScriptDeterministically(story, lintOptions);
  story = repaired.story;
  let lint = lintStoryScript(story, lintOptions);

  // ---- Pass 4.5: Director Review (optional) -------------------------------
  if (options.enableDirectorReview === true) {
    try {
      const reviewed = await reviewBandoriStory({
        story,
        ...(options.personas === undefined ? {} : { personas: options.personas }),
        lintOptions,
        contextText: options.prompt,
        ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
        llm: options.llm,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      throwIfSignalAborted(options.signal);
      story = reviewed.story;
      lint = reviewed.lint;
      trace.push({
        stage: 'director-review',
        model: reviewed.model,
        chars: reviewed.appliedPatches,
        durationMs: reviewed.durationMs,
      });
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      warnings.push(
        `Director review pass skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ---- Pass 4.6: Bounded LLM lint-ERROR repair loop (before JP textOverride Pass 5) ---
  if ((options.maxLintRepairRounds ?? 2) > 0) {
    throwIfSignalAborted(options.signal);
    const tLintLoop = Date.now();
    const lintLoop = await runLlmLintRepairLoop({
      story,
      lintOptions,
      llm: options.llm,
      prompt: options.prompt,
      maxRounds: options.maxLintRepairRounds ?? 2,
      stage: 'lint-repair',
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    throwIfSignalAborted(options.signal);
    story = lintLoop.story;
    lint = lintLoop.lint;
    warnings.push(...lintLoop.warnings);
    if (lintLoop.roundsRun > 0) {
      trace.push({
        stage: 'lint-repair',
        model: lintLoop.model,
        chars: lintLoop.chars,
        durationMs: Date.now() - tLintLoop,
      });
    }
  }

  // ---- Pass 5: JP ttsText & Server-54 Irodori Direction -------------------
  let ttsReport = { translated: 0, failedBeatIds: [] as string[], specialSceneCount: 0 };
  if (options.translateTts ?? language === 'cn') {
    throwIfSignalAborted(options.signal);
    const tTts = Date.now();
    const ttsRes = await attachJapaneseTtsDirection({
      llm: options.llm,
      story,
      pairwiseAddressHint: plan.understanding.pairwiseAddress.join('\n'),
      ...(options.ttsVariant === undefined ? {} : { ttsVariant: options.ttsVariant }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfSignalAborted(options.signal);
    story = ttsRes.story;
    ttsReport = {
      translated: ttsRes.translated,
      failedBeatIds: ttsRes.failedBeatIds,
      specialSceneCount: ttsRes.specialSceneCount,
    };
    trace.push({
      stage: 'tts-translate',
      model: ttsRes.model,
      chars: ttsRes.translated,
      durationMs: Date.now() - tTts,
    });
  }

  // ---- Pass 5.2: Voice Direction Caption Refinement (runs AFTER Pass 5) ---
  if (options.enableVoiceDirection === true) {
    try {
      const directed = await directBandoriVoices({
        story,
        contextText: options.prompt,
        ...(options.ttsVariant === undefined ? {} : { ttsVariant: options.ttsVariant }),
        ...(options.personas === undefined ? {} : { personas: options.personas }),
        llm: options.llm,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      throwIfSignalAborted(options.signal);
      story = directed.story;
      trace.push({
        stage: 'voice-direction',
        model: directed.model,
        chars: directed.directedCount,
        durationMs: directed.durationMs,
      });
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      warnings.push(
        `Voice direction pass skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  throwIfSignalAborted(options.signal);
  const finalStory = parseStoryScript(story);
  // TTS `textOverride` and voice captions can affect linter rules — lint final output.
  lint = lintStoryScript(finalStory, lintOptions);
  return {
    story: finalStory,
    plan,
    dialogue,
    exemplars,
    manifests,
    lint,
    deterministicRepairs: repaired.applied,
    ttsReport,
    unassignedLines,
    trace,
    warnings,
  };
}
