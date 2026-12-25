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
import { CHARACTER_PROFILES, getCharacterProfile } from '../../common/bandori/characters.js';
import {
  DUO_SPEAKER_ID,
  STORY_SCRIPT_FORMAT,
  type AppearCharacter,
  type SayBeat,
  type StageSlot,
  type StoryBeat,
  type StoryScript,
  parseStoryScript,
} from '../../common/storySchema.js';
import {
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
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
import type { LlmClient, LlmMessage } from './llmClient.js';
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
  readonly exemplarTopK?: number;
  readonly ensureModelManifest?: (bundleKey: string) => Promise<ModelManifestEntry | null>;
  readonly translateTts?: boolean;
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
  readonly trace: readonly LongStoryTrace[];
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_PLAN_SCENES = 8;
const EV346_TRIO_OFFSETS: Readonly<Record<number, number>> = { 3: -95, 4: 0, 7: 95 };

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
  if (count === 0) return [];
  const safe = rawBudgets.map((n) =>
    Number.isFinite(n) && n >= 4 ? Math.round(n) : Math.max(6, Math.round(targetTotal / count)),
  );
  const sum = safe.reduce((a, b) => a + b, 0);
  if (sum <= 0) return safe.map(() => Math.round(targetTotal / count));
  const scaled = safe.map((n) => Math.max(5, Math.round((n / sum) * targetTotal)));
  const diff = targetTotal - scaled.reduce((a, b) => a + b, 0);
  if (scaled.length > 0)
    scaled[Math.floor(scaled.length / 2)] = Math.max(
      5,
      scaled[Math.floor(scaled.length / 2)]! + diff,
    );
  return scaled;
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
}): LlmMessage[] {
  const system = [
    'You are the episode showrunner for a BanG Dream! Girls Band Party! (GBP) official-style story video.',
    'Plan a richly structured, multi-scene episode that feels indistinguishable from an official GBP event/band story.',
    '',
    'RULES:',
    `- Plan 2–${input.maxScenes} scenes ONLY when location/time/mood actually jumps. Each scene has a short Chinese location telop (≤10 chars, e.g. "RiNG 练习室", "羽泽咖啡店", "黄昏的车站前").`,
    `- Keep concurrent characters per scene <= ${input.maxOnStage} (official GBP: 94% solo/duo, occasional trio). Total episode cast can be up to 5.`,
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
    ? `Canonical Pairwise Honorifics (keep pure Chinese in CN subtitles, e.g. 高松同学/小灯/灯酱, never mix stray kana/さん inside CN lines):\n${rows.join('\n')}`
    : '';
}

function buildDialogueMessages(input: {
  sharedPrefix: string;
  plan: LongStoryPlan;
  language: StoryLanguage;
  exemplars: readonly RagExemplar[];
  expandHint?: string;
}): LlmMessage[] {
  const voiceBible = buildVoiceBible(input.plan.cast.map((m) => m.characterId));
  const honorificGuide = buildHonorificGuide(input.plan.cast.map((m) => m.characterId));
  const sceneGuide = input.plan.scenes
    .map(
      (s, i) =>
        `Scene ${i + 1} (${s.id}) — "${s.title}" [${s.mood}] · telop="${s.telop}" · cast=[${s.characterIds.map(displayCnOf).join(', ')}] · ~${s.lineBudget} lines\n  ${s.summary}`,
    )
    .join('\n');
  const exemplarBlock =
    input.exemplars.length === 0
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
    '- Inner monologues MUST be wrapped in full-width parentheses `（……）` with `monologue: true`.',
    '- Include 1–3 short reaction beats (`……`, `欸？`, `哼`) and avoid therapy-speak, moralizing endings, or AI clichés ("我们都会越来越好", "这一刻终于明白了").',
    '- Only speak with characters present in each scene’s cast list (or `speakerId: 900000` with `displayName: "A＆B"` for genuine duo reactions).',
    '',
    voiceBible,
    honorificGuide,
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
  readonly motions?: readonly {
    readonly characterId?: number;
    readonly motionName?: string;
    readonly expressionName?: string;
    readonly delaySec?: number;
  }[];
  readonly closeWindow?: boolean;
  readonly waitBeforeSec?: number;
  readonly se?: string;
  readonly camera?: {
    readonly command?: string;
    readonly targetCharacterId?: number;
    readonly distance?: number;
    readonly durationSec?: number;
  };
}

function buildStoryboardMessages(input: {
  sharedPrefix: string;
  plan: LongStoryPlan;
  dialogue: readonly DialogueLine[];
  manifests: Readonly<Record<string, ModelManifestEntry>>;
  candidateSe: readonly SeCatalogEntry[];
}): LlmMessage[] {
  const actorMenus = input.plan.cast.map((m) => {
    const manifest = input.manifests[m.costumeType];
    const motions = manifest?.motions.length ? manifest.motions : DEFAULT_ALLOWED_MOTIONS;
    const exprs = manifest?.expressions.length ? manifest.expressions : DEFAULT_ALLOWED_EXPRESSIONS;
    return [
      `- ${m.characterId} ${m.displayName} (${m.costumeType})`,
      `  motions: ${formatAnnotatedMotions(motions, input.plan.era, 28)}`,
      `  expressions: ${formatAnnotatedExpressions(exprs, 14)}`,
    ].join('\n');
  });

  const dialogueSheet = input.dialogue
    .map(
      (l) =>
        `${l.id} [${l.sceneId}] ${l.displayName}(${l.speakerId})${l.monologue ? ' [独白]' : ''}: ${l.text.replace(/\n/g, ' / ')}`,
    )
    .join('\n');

  const system = [
    'You are the Live2D & camera director for BanG Dream! Girls Band Party!.',
    'You receive VERBATIM locked dialogue lines (`l1..lN`). Return directing cues ONLY, referencing each line by `{ "line": "lN", ... }`. Do NOT rewrite dialogue text!',
    '',
    'GBP DIRECTING RULES:',
    '- Cover EVERY line id from `l1` to the final line in order.',
    '- NEVER repeat the exact same non-idle motion back-to-back for the same character!',
    '- For Season 3 / MyGO!!!!! / Ave Mujica casts, prefer subdued `nnf01..05` / `sad01` / `serious01` over overly bouncy `smile02`/`kime01` (keep ≥25% `nnf*`/`sad*`/`serious*`).',
    '- Default expression is `"default"` (let `.mtn` drive the face); ONLY override with explicit expressions like `sad01`, `smile01`, `serious01`, `shame01`, `angry01`, `surprised01` on clear emotional shifts. Avoid `nf01` expression override (closed eyes).',
    '- Use `closeWindow: true` on 2–4 dramatic pause/turn beats.',
    '- Use `waitBeforeSec` (0.6–1.6s) sparingly on heavy silences or breath beats (4–8 total).',
    '- Use `camera` thoughtfully (4–8 cues per episode): in BandoriTheater `distance: 0` = wide full shot (1.0x), `distance: 1` = gentle push-in (1.2x), `distance: 2` = close-up (1.4x). ALWAYS keep `distance <= 2`; NEVER use 3–6 (those are extreme macro zooms)! Use `distance: 0` to return to full framing.',
    '- Pair subtle `se` cues on 2–4 concrete physical actions (door, footsteps, phone, bell, guitar, rain). IMPORTANT: copy the FULL quoted `"bundle:SE_NAME"` string verbatim from the SE menu — NEVER omit `:SE_NAME`!',
    '',
    'Return ONE JSON object:',
    JSON.stringify(
      {
        cues: [
          {
            line: 'l1',
            motions: [
              {
                characterId: input.plan.cast[0]?.characterId ?? 36,
                motionName: 'nnf02',
                expressionName: 'default',
              },
            ],
            closeWindow: false,
            waitBeforeSec: 0,
            se: input.candidateSe[0]?.id ?? null,
            camera: {
              command: 'Focus',
              targetCharacterId: input.plan.cast[0]?.characterId ?? 36,
              distance: 1,
              durationSec: 0.45,
            },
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
    '## Actor Live2D Clips (use ONLY listed names)',
    actorMenus.join('\n'),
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
  const beats: StoryBeat[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${(seq += 1)}`;

  const onstage = new Set<number>();
  const onstageSlots = new Map<number, { slot: StageSlot; offset: number }>();
  let currentSceneId = '';
  let currentBgId = input.plan.scenes[0]?.bgId ?? 'bg01000';
  let currentBgm: string | null = input.plan.noBgm ? null : (input.plan.scenes[0]?.bgm ?? null);
  let lastTelop = '';
  let cameraZoomedOn: number | null = null;
  const lastMotionByChar = new Map<number, string>();

  const stageScene = (scene: LongStoryScenePlan, isFirst: boolean): void => {
    if (!isFirst && scene.bgId !== currentBgId) {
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
        kind: 'wait',
        id: nextId('wait'),
        durationSec: 0.7,
      });
      currentBgId = scene.bgId;
    }

    if (cameraZoomedOn !== null) {
      beats.push({
        kind: 'camera',
        id: nextId('cam'),
        command: 'Focus',
        distance: 0,
        durationSec: 0.45,
        ease: 'InOutQuad',
        noWait: false,
        sharpBg: false,
      });
      cameraZoomedOn = null;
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

    // Exit actors not in the new scene so cast never accumulates across scenes.
    for (const activeId of [...onstage]) {
      if (scene.characterIds.includes(activeId)) continue;
      const actor = castById.get(activeId);
      beats.push({
        kind: 'layout',
        id: nextId('lay'),
        layoutType: 3,
        characterId: activeId,
        costumeType: actor?.costumeType ?? `${String(activeId).padStart(3, '0')}_casual-2023`,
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
      onstageSlots.delete(activeId);
    }

    const entering = scene.characterIds
      .filter((id) => !onstage.has(id))
      .slice(0, DEFAULT_MAX_ON_STAGE);
    const finalStageIds = [...new Set([...onstage, ...entering])].slice(0, DEFAULT_MAX_ON_STAGE);
    const totalVisible = finalStageIds.length;
    const isTrio = totalVisible === 3;

    // Assign ev346 ±95px offsets cleanly whenever 3 actors occupy the stage.
    const desiredPos = new Map<number, { slot: StageSlot; offset: number }>();
    finalStageIds.forEach((cid, idx) => {
      const slot = (
        totalVisible === 1 ? 4 : totalVisible === 2 ? (idx === 0 ? 3 : 7) : ([3, 4, 7][idx] ?? 4)
      ) as StageSlot;
      const offset = isTrio ? (EV346_TRIO_OFFSETS[slot] ?? 0) : 0;
      desiredPos.set(cid, { slot, offset });
    });

    // Reposition existing actors whose offset/slot changed (prevents STAGE_CROWDING warnings!).
    for (const activeId of [...onstage]) {
      const prev = onstageSlots.get(activeId);
      const target = desiredPos.get(activeId);
      if (target && (!prev || prev.slot !== target.slot || prev.offset !== target.offset)) {
        const actor = castById.get(activeId);
        beats.push({
          kind: 'layout',
          id: nextId('lay'),
          layoutType: 1,
          characterId: activeId,
          costumeType: actor?.costumeType ?? `${String(activeId).padStart(3, '0')}_casual-2023`,
          sideFrom: prev?.slot ?? target.slot,
          sideTo: target.slot,
          sideFromOffsetX: prev?.offset ?? 0,
          sideToOffsetX: target.offset,
          depthType: 0,
          moveSpeedType: 1,
          delaySec: 0,
          blocking: false,
        });
        onstageSlots.set(activeId, target);
      }
    }

    for (const cid of entering) {
      const actor = castById.get(cid);
      const target = desiredPos.get(cid) ?? { slot: 4 as StageSlot, offset: 0 };
      beats.push({
        kind: 'layout',
        id: nextId('lay'),
        layoutType: 2,
        characterId: cid,
        costumeType: actor?.costumeType ?? `${String(cid).padStart(3, '0')}_casual-2023`,
        sideFrom: target.slot,
        sideTo: target.slot,
        sideFromOffsetX: target.offset,
        sideToOffsetX: target.offset,
        depthType: 0,
        moveSpeedType: 0,
        delaySec: 0,
        blocking: false,
      });
      onstage.add(cid);
      onstageSlots.set(cid, target);
    }

    const cleanTelop = scene.telop.trim();
    if (cleanTelop !== '' && cleanTelop !== lastTelop) {
      beats.push({
        kind: 'telop',
        id: nextId('telop'),
        text: cleanTelop,
        durationSec: 2.8,
        position: 'top-left',
      });
      lastTelop = cleanTelop;
    }
  };

  for (const line of input.dialogue) {
    const scene = sceneById.get(line.sceneId) ?? input.plan.scenes[0]!;
    if (scene.id !== currentSceneId) {
      stageScene(scene, currentSceneId === '');
      currentSceneId = scene.id;
    }

    // Ensure spoken line's character is visible on stage (except monologue / duo / offscreen).
    if (
      !line.monologue &&
      line.speakerId > 0 &&
      line.speakerId < DUO_SPEAKER_ID &&
      !onstage.has(line.speakerId) &&
      castById.has(line.speakerId)
    ) {
      if (onstage.size >= DEFAULT_MAX_ON_STAGE) {
        const dropId =
          [...onstage].find((id) => !scene.characterIds.includes(id)) ?? [...onstage][0];
        if (dropId !== undefined) {
          const dropActor = castById.get(dropId);
          beats.push({
            kind: 'layout',
            id: nextId('lay'),
            layoutType: 3,
            characterId: dropId,
            costumeType: dropActor?.costumeType ?? '036_casual-2023',
            sideFrom: 4,
            sideTo: 4,
            sideFromOffsetX: 0,
            sideToOffsetX: 0,
            depthType: 0,
            moveSpeedType: 0,
            delaySec: 0,
            blocking: false,
          });
          onstage.delete(dropId);
        }
      }
      const actor = castById.get(line.speakerId)!;
      const slot = Math.max(0, Math.min(8, actor.slot)) as StageSlot;
      beats.push({
        kind: 'layout',
        id: nextId('lay'),
        layoutType: 2,
        characterId: line.speakerId,
        costumeType: actor.costumeType,
        sideFrom: slot,
        sideTo: slot,
        sideFromOffsetX: 0,
        sideToOffsetX: 0,
        depthType: 0,
        moveSpeedType: 0,
        delaySec: 0,
        blocking: false,
      });
      onstage.add(line.speakerId);
    }

    const cue = cueByLine.get(line.id);
    if (cue?.waitBeforeSec && cue.waitBeforeSec >= 0.3 && cue.waitBeforeSec <= 3.0) {
      beats.push({
        kind: 'wait',
        id: nextId('wait'),
        durationSec: Math.round(cue.waitBeforeSec * 100) / 100,
      });
    }
    if (cue?.se && typeof cue.se === 'string' && cue.se.trim() !== '') {
      const matched = nearestCanonical(cue.se.trim(), validSeIds);
      if (matched) {
        const entry = input.catalog.se.find((s) => s.id === matched);
        if (entry) {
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
    if (
      cue?.camera &&
      cue.camera.command &&
      ['Focus', 'Zoom', 'PanV2', 'Shake'].includes(cue.camera.command)
    ) {
      const targetId = cue.camera.targetCharacterId;
      if (targetId === undefined || onstage.has(targetId)) {
        const clampedDist = Math.max(0, Math.min(2, Math.round(cue.camera.distance ?? 0))) as
          0 | 1 | 2;
        beats.push({
          kind: 'camera',
          id: nextId('cam'),
          command: cue.camera.command as 'Focus' | 'Zoom' | 'PanV2' | 'Shake',
          ...(targetId === undefined || clampedDist === 0 ? {} : { targetCharacterId: targetId }),
          distance: clampedDist,
          durationSec: Math.max(0, Math.min(2, cue.camera.durationSec ?? 0.45)),
          ease: 'InOutQuad',
          noWait: false,
          sharpBg: false,
        });
        cameraZoomedOn = clampedDist > 0 ? (targetId ?? line.speakerId) : null;
      }
    } else if (
      cameraZoomedOn !== null &&
      line.speakerId > 0 &&
      line.speakerId < DUO_SPEAKER_ID &&
      line.speakerId !== cameraZoomedOn
    ) {
      // Automatically return to full 1.0x framing when a different actor speaks
      // so off-frame speakers are never hidden behind another character's close-up.
      beats.push({
        kind: 'camera',
        id: nextId('cam'),
        command: 'Focus',
        distance: 0,
        durationSec: 0.45,
        ease: 'InOutQuad',
        noWait: false,
        sharpBg: false,
      });
      cameraZoomedOn = null;
    }

    // Resolve motion cues against REAL per-costume manifests with Levenshtein repair.
    const motions: SayBeat['motions'] = [];
    for (const m of cue?.motions ?? []) {
      const cid = typeof m.characterId === 'number' ? m.characterId : line.speakerId;
      if (!onstage.has(cid)) continue;
      const actor = castById.get(cid);
      const manifest = actor ? input.manifests[actor.costumeType] : undefined;
      const allowedM = manifest?.motions.length ? manifest.motions : DEFAULT_ALLOWED_MOTIONS;
      const allowedE = manifest?.expressions.length
        ? manifest.expressions.includes('default')
          ? manifest.expressions
          : ['default', ...manifest.expressions]
        : DEFAULT_ALLOWED_EXPRESSIONS;
      let mName = m.motionName ? nearestCanonical(m.motionName, allowedM) : null;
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
      let eName = m.expressionName ? nearestCanonical(m.expressionName, allowedE) : 'default';
      if (!eName || eName.toLowerCase() === 'nf01') eName = 'default';
      motions.push({
        characterId: cid,
        motionName: mName,
        expressionName: eName,
        timingSyncValue: 0,
        delaySec: Math.max(0, Math.min(1.5, m.delaySec ?? 0)),
      });
    }

    // Ensure spoken body matches monologue wrapping cleanly & breaks over-wide CN rows.
    const rawTrimmed = line.text.trim();
    const isWrapped = /^[（(].+[）)]$/s.test(rawTrimmed);
    const lipSyncMode = isWrapped || line.monologue ? 2 : line.speakerId === 0 ? 0 : 1;
    const wrappedBody = lipSyncMode === 2 && !isWrapped ? `（${rawTrimmed}）` : rawTrimmed;
    const body = balanceVisualRows(wrappedBody, 24);

    beats.push({
      kind: 'say',
      id: line.id,
      speakerId: line.speakerId,
      displayName: line.displayName,
      body,
      lipSyncMode,
      motions,
      closeWindow: cue?.closeWindow === true,
      hideWindowOnStart: false,
      offscreen: false,
    });
  }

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
  const language: StoryLanguage = options.language ?? 'cn';
  const maxScenes = Math.max(1, Math.min(MAX_PLAN_SCENES, options.maxScenes ?? 6));
  const maxOnStage = Math.max(1, Math.min(4, options.maxOnStage ?? DEFAULT_MAX_ON_STAGE));
  const targetLines = Math.max(16, Math.min(130, options.targetLines ?? 56));
  const mentions = extractPromptMentionedModels(options.prompt);
  const noBgm = NO_BGM_REQUEST_RE.test(options.prompt) || mentions.noBgm;
  const warnings: string[] = [];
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
    quotedLines: strArr(rawUnderstanding.quotedLines, 6),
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
      slot: slotForIndex(idx, Math.min(chosenIds.length, 3)),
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

  // Pre-resolve REAL per-costume model manifests (lightweight buildData.asset fetch!).
  const manifests: Record<string, ModelManifestEntry> = {};
  for (const m of cast) {
    const preloaded = options.catalog.models?.[m.costumeType];
    if (preloaded) {
      manifests[m.costumeType] = preloaded;
      continue;
    }
    if (options.ensureModelManifest) {
      try {
        const fetched = await options.ensureModelManifest(m.costumeType);
        if (fetched) manifests[m.costumeType] = fetched;
      } catch (err) {
        warnings.push(
          `Manifest fetch skipped for ${m.costumeType}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ---- Pass 2: Pure Dialogue Authorship + RAG -----------------------------
  const sharedPrefix = buildSharedPrefix(plan, options.prompt);
  const ragQuery = [
    options.prompt,
    plan.title,
    ...scenes.map((s) => `${s.title} ${s.telop} ${s.mood}`),
  ].join(' ');
  const exemplars = retrieveExemplars(options.exemplarSource, ragQuery, options.exemplarTopK ?? 4, {
    bandIds: effectiveBandIds,
  });

  const normalizeLines = (rawLines: unknown): DialogueLine[] => {
    if (!Array.isArray(rawLines)) return [];
    const out: DialogueLine[] = [];
    const validSceneIds = new Set(scenes.map((s) => s.id));
    rawLines.forEach((raw, idx) => {
      if (typeof raw !== 'object' || raw === null) return;
      const rec = raw as Record<string, unknown>;
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (!text) return;
      const rawName = typeof rec.displayName === 'string' ? rec.displayName.trim() : '';
      // Real location banners are emitted as `telop` beats from `scene.telop`, never as spoken `say` lines.
      if (/^(?:地点横幅|横幅|telop|字幕条|转场)$/i.test(rawName)) return;
      const rawSpeaker = typeof rec.speakerId === 'number' ? rec.speakerId : cast[0]!.characterId;
      const speakerId =
        rawSpeaker === 0 ||
        rawSpeaker === DUO_SPEAKER_ID ||
        cast.some((m) => m.characterId === rawSpeaker)
          ? rawSpeaker
          : cast[0]!.characterId;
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
          typeof rec.displayName === 'string' && rec.displayName.trim()
            ? rec.displayName.trim()
            : speakerId === 0
              ? '旁白'
              : displayCnOf(speakerId),
        text,
        monologue: rec.monologue === true || /^[（(].+[）)]$/s.test(text),
        reaction: rec.reaction === true || text.replace(/[….\s!?！？]/g, '').length <= 2,
      });
    });
    return out;
  };

  const tDlg = Date.now();
  const dlgRes = await options.llm.completeJson<{ lines?: unknown }>({
    messages: buildDialogueMessages({ sharedPrefix, plan, language, exemplars }),
    stage: 'dialogue',
    temperature: 0.78,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  trace.push({
    stage: 'dialogue',
    model: dlgRes.response.model,
    chars: dlgRes.response.content.length,
    durationMs: Date.now() - tDlg,
  });
  let dialogue = normalizeLines(dlgRes.data?.lines);

  // One expansion pass if output came up short (< 72% of targetLines).
  if (dialogue.length > 0 && dialogue.length < Math.floor(targetLines * 0.72)) {
    const tExp = Date.now();
    try {
      const expRes = await options.llm.completeJson<{ lines?: unknown }>({
        messages: buildDialogueMessages({
          sharedPrefix,
          plan,
          language,
          exemplars,
          expandHint: `Previous draft only had ${dialogue.length} lines (target ${targetLines}). Rewrite the COMPLETE episode across all ${scenes.length} scenes with richer character beats, banter, and emotional pauses to reach ~${targetLines} lines.`,
        }),
        stage: 'dialogue-expand',
        temperature: 0.78,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      trace.push({
        stage: 'dialogue-expand',
        model: expRes.response.model,
        chars: expRes.response.content.length,
        durationMs: Date.now() - tExp,
      });
      const expanded = normalizeLines(expRes.data?.lines);
      if (expanded.length > dialogue.length) dialogue = expanded;
    } catch {
      warnings.push('Dialogue expansion pass failed; keeping original draft.');
    }
  }

  // ---- Pass 3: Storyboard by Line-ID Reference ----------------------------
  const seQuery = `${options.prompt} ${dialogue
    .slice(0, 50)
    .map((l) => l.text)
    .join(' ')}`;
  const candidateSe = selectPromptSe(options.catalog.se, seQuery, 32);
  let cues: StoryboardLineRef[] = [];
  const tSb = Date.now();
  try {
    const sbRes = await options.llm.completeJson<{ cues?: unknown }>({
      messages: buildStoryboardMessages({ sharedPrefix, plan, dialogue, manifests, candidateSe }),
      stage: 'storyboard',
      temperature: 0.45,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    trace.push({
      stage: 'storyboard',
      model: sbRes.response.model,
      chars: sbRes.response.content.length,
      durationMs: Date.now() - tSb,
    });
    if (Array.isArray(sbRes.data?.cues)) cues = sbRes.data.cues as StoryboardLineRef[];
  } catch (err) {
    warnings.push(
      `Storyboard pass degraded to deterministic motions: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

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
  };

  const repaired = repairStoryScriptDeterministically(story, lintOptions);
  story = repaired.story;
  const lint = lintStoryScript(story, lintOptions);

  // ---- Pass 5: JP ttsText & Server-54 Irodori Direction -------------------
  let ttsReport = { translated: 0, failedBeatIds: [] as string[], specialSceneCount: 0 };
  if (options.translateTts ?? language === 'cn') {
    const tTts = Date.now();
    const ttsRes = await attachJapaneseTtsDirection({
      llm: options.llm,
      story,
      pairwiseAddressHint: plan.understanding.pairwiseAddress.join('\n'),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    story = ttsRes.story;
    ttsReport = {
      translated: ttsRes.translated,
      failedBeatIds: ttsRes.failedBeatIds,
      specialSceneCount: ttsRes.specialSceneCount,
    };
    trace.push({
      stage: 'tts-translate',
      model: 'llm',
      chars: ttsRes.translated,
      durationMs: Date.now() - tTts,
    });
  }

  return {
    story: parseStoryScript(story),
    plan,
    dialogue,
    exemplars,
    manifests,
    lint,
    deterministicRepairs: repaired.applied,
    ttsReport,
    trace,
    warnings,
  };
}
