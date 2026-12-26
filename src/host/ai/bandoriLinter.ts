/**
 * `BandoriOfficialLinter` — all 19 corpus-derived rules from doc 05 §5.3.
 *
 * Deterministic, zero-LLM validation of a `StoryScript` IR against the
 * measured grammar of the 26-episode official GBP corpus, plus a small set of
 * deterministic auto-repairs (monologue lip-sync, newline collapse, motion
 * dedup, zero-gap wait insertion, choice bounds, duo sentinel rewrite).
 *
 * | Rule | Severity | Trigger |
 * |---|---|---|
 * | `LINE_LEN_JP` | WARN/ERROR | JP chars > 52 / > 75 (Rana/Mutsumi > 22) |
 * | `LINE_LEN_CN` | WARN/ERROR | CN chars > 42 / > 65 (Rana/Mutsumi > 18) |
 * | `LINE_BREAK_MAX` | WARN/ERROR | > 2 `\n`, or a row > 26 JP / 20 CN chars |
 * | `VALID_ASSETS` | ERROR | unknown character / bg / bgm / se / costume or non-cast `say` speaker (NPC 200..299 & sentinels ok) |
 * | `VALID_MOTION_EXPR` | ERROR | clip missing from the resolved model |
 * | `SPEAKER_VISIBLE` | ERROR | `lipSyncMode 1` speaker offstage |
 * | `STAGE_CROWDING` | WARN/ERROR | > maxOnStage (default 2) onstage; explicit maxOnStage>=3 trio without ±95 px warns |
 * | `MOTION_CONSEC_DEDUP` | WARN | same motion back-to-back by one speaker |
 * | `EXPR_DEFAULTS_OK` | INFO | `"default"` expressions are expected |
 * | `NO_ZERO_GAP_ACTION` | ERROR | blocking fade / BG swap (`durationSec > 0`) → say without wait |
 * | `MONOLOGUE_LIPSYNC` | ERROR | `（…）` line without `lipSyncMode 2` |
 * | `SCENE_PACING` | WARN | no telop (incl. `effectType 8`) / BGM change / wait in a full episode |
 * | `ERA_MOTION_TONE` | WARN | modern tense era / MyGO-Ave Mujica cast with < 20% `nnf*`/`sad*`/`serious*` |
 * | `VOICE_PRONOUN_JP` | WARN | JP pronoun drift vs the Voice Bible |
 * | `VOICE_HONORIFICS` | WARN | call-name drift vs the Voice Bible / addressing a non-cast character in body |
 * | `BANDORI_RHYTHM` | INFO | low ellipsis ratio / no reaction / no close |
 * | `DUO_SENTINEL` | ERROR | 2-name display without `900000` (3+ → `0`); INFO for a solo-stage duo |
 * | `MIDLINE_MOTION_SAFETY` | WARN | `delaySec` past the voice end |
 * | `BOUNDS_SELECTABLE` | ERROR | choice `selectedIndex` out of range |
 */
import { CHARACTER_PROFILES, getCharacterProfile } from '../../common/bandori/characters.js';
import {
  DUO_SPEAKER_ID,
  GBP_EFFECT_DEFAULT_DURATION,
  NPC_OR_CHORUS_ID,
  isSilenceBgm,
  type EffectBeat,
  type GbpEffectType,
  type LayoutBeat,
  type LipSyncMode,
  type SayBeat,
  type StoryBeat,
  type StoryScript,
  type SoundBeat,
  type ChoiceBeat,
} from '../../common/storySchema.js';
import { DEFAULT_MAX_ON_STAGE, LINE_LIMITS } from '../../common/bandori/lintLimits.js';
import {
  TERSE_CHARACTER_IDS,
  VOICE_HONORIFIC_RULES,
  VOICE_PRONOUN_RULES,
  type StoryLanguage,
} from './prompts.js';

export { DEFAULT_MAX_ON_STAGE, LINE_LIMITS };

// ---------------------------------------------------------------------------
// Rule ids
// ---------------------------------------------------------------------------

export const BANDORI_LINTER_RULES = [
  'LINE_LEN_JP',
  'LINE_LEN_CN',
  'LINE_BREAK_MAX',
  'VALID_ASSETS',
  'VALID_MOTION_EXPR',
  'SPEAKER_VISIBLE',
  'STAGE_CROWDING',
  'MOTION_CONSEC_DEDUP',
  'EXPR_DEFAULTS_OK',
  'NO_ZERO_GAP_ACTION',
  'MONOLOGUE_LIPSYNC',
  'SCENE_PACING',
  'ERA_MOTION_TONE',
  'VOICE_PRONOUN_JP',
  'VOICE_HONORIFICS',
  'BANDORI_RHYTHM',
  'DUO_SENTINEL',
  'MIDLINE_MOTION_SAFETY',
  'BOUNDS_SELECTABLE',
] as const;

export type BandoriLinterRuleId = (typeof BANDORI_LINTER_RULES)[number];

export type LinterSeverity = 'ERROR' | 'WARN' | 'INFO';

export interface LintDiagnostic {
  readonly ruleId: BandoriLinterRuleId;
  readonly severity: LinterSeverity;
  readonly message: string;
  readonly beatId?: string;
  readonly beatIndex?: number;
  readonly hint?: string;
}

export interface LintReport {
  readonly diagnostics: readonly LintDiagnostic[];
  readonly errorCount: number;
  readonly warnCount: number;
  readonly infoCount: number;
  /** True when there are zero ERROR diagnostics. */
  readonly ok: boolean;
  readonly countsByRule: Readonly<Partial<Record<BandoriLinterRuleId, number>>>;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface BandoriLinterOptions {
  language?: StoryLanguage;
  /**
   * Bestdori region the scenario was fetched from (`cn` / `jp` / `en` / …).
   *
   * GBP episodes are mirrored per region and the importer defaults
   * `story.language` to `"cn"`, so a JP region MUST select the JP line caps
   * even when the IR still says `"cn"`.
   */
  region?: string;
  era?: string;
  /** Per-character allowed motion clip names (from the resolved model manifest). */
  allowedMotions?: Readonly<Record<number, readonly string[]>>;
  /** Per-character allowed expression names. */
  allowedExpressions?: Readonly<Record<number, readonly string[]>>;
  /** Whether a character's model carries `nnf*` clips (default: era !== 'classic'). */
  nnfSupported?: Readonly<Record<number, boolean>>;
  validBgIds?: readonly string[];
  validBgmIds?: readonly string[];
  validSe?: readonly string[];
  validCostumes?: Readonly<Record<number, readonly string[]>>;
  /** Force full-episode pacing rules even for short scripts. */
  fullEpisode?: boolean;
  /** Max simultaneous onstage characters (default 3). */
  maxOnStage?: number;
  /** Overrides `story.meta.allowEnsembleWide`. */
  allowEnsembleWide?: boolean;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Minimum gap after a transition when the beat itself declares no duration. */
export const ACTION_GAP_DEFAULT_SEC = 0.5;
/** MyGO!!!!! / Ave Mujica mood fades run 1.2–1.5 s instead of 0.5 s. */
export const MYGO_ACTION_GAP_SEC = 1.2;

/**
 * Soft single-visual-row width (`WARN`) — aliases of `LINE_LIMITS.cnRowWarn`
 * (20 CN) and `LINE_LIMITS.jpRowWarn` (26 JP) so prompt instructions and linter
 * diagnostics share one threshold.
 */
export const ROW_WARN_CN = LINE_LIMITS.cnRowWarn;
export const ROW_WARN_JP = LINE_LIMITS.jpRowWarn;

/** GBP recurring NPCs (staff, teachers, passers-by) live in the `200..299` id band. */
export const RECURRING_NPC_MIN_ID = 200;
export const RECURRING_NPC_MAX_ID = 299;

/** Eras whose casts ship the `nnf*` / `sad*` / `serious*` modern tense motion set. */
const TENSE_ERAS: ReadonlySet<string> = new Set([
  'mygo',
  's3',
  'modern_s3',
  '2026',
  'ave_mujica',
  'avemujica',
  'mujica',
]);

/** Effect types that block the stage until the transition finishes. */
const BLOCKING_EFFECT_TYPES: readonly GbpEffectType[] = [1, 2, 3, 4, 7];

/** True for the GBP recurring NPC id band (`200..299`). */
export function isRecurringNpcId(characterId: number): boolean {
  return (
    Number.isInteger(characterId) &&
    characterId >= RECURRING_NPC_MIN_ID &&
    characterId <= RECURRING_NPC_MAX_ID
  );
}

/** True when `characterId` is a canonical cast member or a recurring GBP NPC. */
export function isKnownCharacterId(characterId: number): boolean {
  return (
    characterId === NPC_OR_CHORUS_ID ||
    getCharacterProfile(characterId) !== undefined ||
    isRecurringNpcId(characterId)
  );
}

function hasMygoCast(bandIds: readonly number[]): boolean {
  return bandIds.includes(45) || bandIds.includes(46);
}

/**
 * Effective script language for the line-length / row rules.
 *
 * An explicit `options.language` wins, then the Bestdori `options.region`
 * (`jp` → JP caps, `cn` → CN caps), then `story.language`. A JP signal from
 * ANY of the three always selects the JP caps: official JP episodes are
 * imported with the IR default `language: "cn"` and were being measured
 * against the CN thresholds.
 */
export function resolveLintLanguage(
  story: StoryScript,
  options: BandoriLinterOptions,
): StoryLanguage {
  if (options.language === 'jp' || options.region === 'jp' || story.language === 'jp') return 'jp';
  if (options.language !== undefined) return options.language;
  if (options.region === 'cn') return 'cn';
  return story.language;
}

export function charCount(text: string): number {
  return Array.from(text.replace(/\n/g, '')).length;
}

export function newlineCount(text: string): number {
  return (text.match(/\n/g) ?? []).length;
}

/** True when the whole body is wrapped in `（…）` / `(...)`. */
export function isWrappedMonologue(text: string): boolean {
  const trimmed = text.trim();
  return (
    (trimmed.startsWith('（') && trimmed.endsWith('）')) ||
    (trimmed.startsWith('(') && trimmed.endsWith(')'))
  );
}

/** True for pure silence / gasp beats (`…………`, `……っ`, `！？`). */
export function isSilenceBeat(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && /^[….。、\s！？!?ーっ]+$/.test(trimmed);
}

/** True when a line reads as climactic (ends on `！` / `!`). */
export function isClimacticLine(text: string): boolean {
  return /[!！]\s*$/.test(text.trim());
}

/** Rough voice duration estimate (JP ~6 chars/s, CN ~5.5 chars/s). */
export function estimateVoiceDurationSec(body: string, language: StoryLanguage): number {
  const chars = charCount(body);
  const charsPerSecond = language === 'jp' ? 6 : 5.5;
  return Math.max(0.6, chars / charsPerSecond + 0.4);
}

function isSayBeat(beat: StoryBeat): beat is SayBeat {
  return beat.kind === 'say';
}

function isLayoutBeat(beat: StoryBeat): beat is LayoutBeat {
  return beat.kind === 'layout';
}

function isEffectBeat(beat: StoryBeat): beat is EffectBeat {
  return beat.kind === 'effect';
}

function isSoundBeat(beat: StoryBeat): beat is SoundBeat {
  return beat.kind === 'sound';
}

function isChoiceBeat(beat: StoryBeat): beat is ChoiceBeat {
  return beat.kind === 'choice';
}

function splitDisplayName(displayName: string): string[] {
  return displayName
    .split(/[・、,，/／]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Suggestion for a missing clip name (doc 05 §5.3 auto-repair column). */
export function suggestMotionFallback(motionName: string): string | undefined {
  const nnf = /^nnf(\d+)$/.exec(motionName);
  if (nnf !== null) return `nf0${nnf[1] ?? '1'} / sad01`;
  if (/^chuni/.test(motionName)) return 'kime01 / smile01';
  if (/^smile0[3-6]$/.test(motionName)) return 'smile01 / smile02';
  if (/^nf0[4-5]$/.test(motionName)) return 'nf03';
  return undefined;
}

// ---------------------------------------------------------------------------
// Stage simulation state
// ---------------------------------------------------------------------------

interface OnStageActor {
  readonly slot: number;
  readonly offsetX: number;
}

interface PendingAction {
  readonly beatId: string;
  readonly requiredSec: number;
}

interface LintState {
  readonly diagnostics: LintDiagnostic[];
  readonly onstage: Map<number, OnStageActor>;
  pendingAction: PendingAction | null;
  currentBg: string;
  currentBgm: string | null;
  linesOnCurrentBg: number;
  maxLinesOnOneBg: number;
  lastMotionBySpeaker: Map<number, string>;
  sayCount: number;
  telopCount: number;
  waitCount: number;
  closeWindowCount: number;
  bgmChangeCount: number;
  ellipsisCount: number;
  reactionCount: number;
  motionNames: string[];
  defaultExpressionCount: number;
  explicitExpressionCount: number;
  reportedCrowding: Set<string>;
}

function makeState(story: StoryScript): LintState {
  return {
    diagnostics: [],
    onstage: new Map(),
    pendingAction: null,
    currentBg: story.initial.bgId,
    currentBgm: story.initial.bgm,
    linesOnCurrentBg: 0,
    maxLinesOnOneBg: 0,
    lastMotionBySpeaker: new Map(),
    sayCount: 0,
    telopCount: 0,
    waitCount: 0,
    closeWindowCount: 0,
    bgmChangeCount: 0,
    ellipsisCount: 0,
    reactionCount: 0,
    motionNames: [],
    defaultExpressionCount: 0,
    explicitExpressionCount: 0,
    reportedCrowding: new Set(),
  };
}

interface PushContext {
  readonly beatId?: string;
  readonly beatIndex?: number;
  readonly hint?: string;
}

function pushDiagnostic(
  state: LintState,
  ruleId: BandoriLinterRuleId,
  severity: LinterSeverity,
  message: string,
  context: PushContext = {},
): void {
  state.diagnostics.push({
    ruleId,
    severity,
    message,
    ...(context.beatId === undefined ? {} : { beatId: context.beatId }),
    ...(context.beatIndex === undefined ? {} : { beatIndex: context.beatIndex }),
    ...(context.hint === undefined ? {} : { hint: context.hint }),
  });
}

// ---------------------------------------------------------------------------
// Per-rule helpers
// ---------------------------------------------------------------------------

function lintLineLength(
  state: LintState,
  beat: SayBeat,
  index: number,
  language: StoryLanguage,
): void {
  if (language !== 'cn' && language !== 'jp') return;
  const chars = charCount(beat.body);
  const terse = TERSE_CHARACTER_IDS.includes(beat.speakerId);
  const climactic = isClimacticLine(beat.body);

  if (language === 'cn') {
    if (chars > LINE_LIMITS.cnError) {
      pushDiagnostic(
        state,
        'LINE_LEN_CN',
        'ERROR',
        `CN line is ${chars} chars (> ${LINE_LIMITS.cnError}); official max is 77`,
        { beatId: beat.id, beatIndex: index, hint: 'Split into 2 beats or tighten the wording.' },
      );
    } else if (chars > LINE_LIMITS.cnWarn) {
      pushDiagnostic(
        state,
        'LINE_LEN_CN',
        'WARN',
        `CN line is ${chars} chars (> p95 ${LINE_LIMITS.cnWarn})`,
        { beatId: beat.id, beatIndex: index, hint: 'Split into 2 beats preserving the pause.' },
      );
    } else if (terse && !climactic && chars > LINE_LIMITS.cnShortWarn) {
      pushDiagnostic(
        state,
        'LINE_LEN_CN',
        'WARN',
        `Terse character ${beat.speakerId} line is ${chars} CN chars (> ${LINE_LIMITS.cnShortWarn})`,
        { beatId: beat.id, beatIndex: index, hint: 'Rana / Mutsumi speak in clipped phrases.' },
      );
    }
    return;
  }

  if (chars > LINE_LIMITS.jpError) {
    pushDiagnostic(
      state,
      'LINE_LEN_JP',
      'ERROR',
      `JP line is ${chars} chars (> ${LINE_LIMITS.jpError}); official max is 79`,
      { beatId: beat.id, beatIndex: index, hint: 'Split into 2 beats or tighten the wording.' },
    );
  } else if (chars > LINE_LIMITS.jpWarn) {
    pushDiagnostic(
      state,
      'LINE_LEN_JP',
      'WARN',
      `JP line is ${chars} chars (> p95 ${LINE_LIMITS.jpWarn})`,
      { beatId: beat.id, beatIndex: index, hint: 'Split into 2 beats preserving the pause.' },
    );
  } else if (terse && !climactic && chars > LINE_LIMITS.jpShortWarn) {
    pushDiagnostic(
      state,
      'LINE_LEN_JP',
      'WARN',
      `Terse character ${beat.speakerId} line is ${chars} JP chars (> ${LINE_LIMITS.jpShortWarn})`,
      { beatId: beat.id, beatIndex: index, hint: 'Rana / Mutsumi speak in clipped phrases.' },
    );
  }
}

function lintLineBreaks(
  state: LintState,
  beat: SayBeat,
  index: number,
  language: StoryLanguage,
): void {
  const breaks = newlineCount(beat.body);
  if (breaks > LINE_LIMITS.maxNewlines) {
    pushDiagnostic(
      state,
      'LINE_BREAK_MAX',
      'ERROR',
      `Line has ${breaks} newlines (max ${LINE_LIMITS.maxNewlines}; 0 / 2,775 official lines had 3+)`,
      { beatId: beat.id, beatIndex: index, hint: 'Wrap deterministically on 。！？……，、.' },
    );
    return;
  }
  const rowWarn = language === 'jp' ? ROW_WARN_JP : ROW_WARN_CN;
  if (language !== 'cn' && language !== 'jp') return;
  for (const row of beat.body.split('\n')) {
    if (charCount(row) > rowWarn) {
      pushDiagnostic(
        state,
        'LINE_BREAK_MAX',
        'WARN',
        `Visual row is ${charCount(row)} chars without a break (> ${rowWarn})`,
        {
          beatId: beat.id,
          beatIndex: index,
          hint: 'Insert one \\n at a natural punctuation break.',
        },
      );
      return;
    }
  }
}

function lintMonologueLipSync(state: LintState, beat: SayBeat, index: number): void {
  const wrapped = isWrappedMonologue(beat.body);
  if (wrapped && beat.lipSyncMode !== 2) {
    pushDiagnostic(
      state,
      'MONOLOGUE_LIPSYNC',
      'ERROR',
      '（…） inner monologue must set lipSyncMode 2 (voice plays, mouth stays closed)',
      { beatId: beat.id, beatIndex: index, hint: 'Deterministic patch: lipSyncMode = 2.' },
    );
    return;
  }
  if (!wrapped && beat.lipSyncMode === 2) {
    pushDiagnostic(
      state,
      'MONOLOGUE_LIPSYNC',
      'WARN',
      'lipSyncMode 2 is reserved for （…） inner monologue text',
      { beatId: beat.id, beatIndex: index, hint: 'Wrap the line in （…） or use lipSyncMode 1.' },
    );
    return;
  }
  if (beat.lipSyncMode === 0 && beat.voice !== undefined) {
    pushDiagnostic(
      state,
      'MONOLOGUE_LIPSYNC',
      'WARN',
      'lipSyncMode 0 means unvoiced narration but a voice cue is attached',
      { beatId: beat.id, beatIndex: index, hint: 'Use lipSyncMode 1 or drop the voice cue.' },
    );
    return;
  }
  if (beat.speakerId === NPC_OR_CHORUS_ID && beat.voice === undefined && beat.lipSyncMode !== 0) {
    pushDiagnostic(
      state,
      'MONOLOGUE_LIPSYNC',
      'WARN',
      'Unvoiced NPC / narration line should use lipSyncMode 0',
      { beatId: beat.id, beatIndex: index, hint: 'Deterministic patch: lipSyncMode = 0.' },
    );
  }
}

function lintSpeakerVisible(state: LintState, beat: SayBeat, index: number): void {
  if (beat.lipSyncMode !== 1) return;
  if (beat.speakerId <= 0 || beat.speakerId === DUO_SPEAKER_ID) return;
  if (beat.offscreen === true) return;
  if (state.onstage.size === 0) return; // deliberate empty-stage voiceover
  if (state.onstage.has(beat.speakerId)) return;
  pushDiagnostic(
    state,
    'SPEAKER_VISIBLE',
    'ERROR',
    `Speaker ${beat.speakerId} is not on stage while lipSyncMode is 1 (official: >99% onstage)`,
    {
      beatId: beat.id,
      beatIndex: index,
      hint: 'Insert a layout beat with layoutType 2 (enter) at a free slot (4, 3 or 7).',
    },
  );
}

function lintCrowding(
  state: LintState,
  beatId: string,
  index: number,
  options: BandoriLinterOptions,
): void {
  const allowEnsembleWide = options.allowEnsembleWide === true;
  const maxOnStage = options.maxOnStage ?? DEFAULT_MAX_ON_STAGE;
  const count = state.onstage.size;
  const key = `${beatId}:${count}`;
  if (state.reportedCrowding.has(key)) return;

  if (count > maxOnStage) {
    state.reportedCrowding.add(key);
    pushDiagnostic(
      state,
      'STAGE_CROWDING',
      allowEnsembleWide ? 'WARN' : 'ERROR',
      `${count} characters on stage at once (max ${maxOnStage}; solo/duo official norm)`,
      {
        beatId,
        beatIndex: index,
        hint:
          maxOnStage <= 2
            ? 'Keep at most 2 characters on stage: exit the least-recent non-speaking character, or set meta.allowEnsembleWide.'
            : 'Exit the least-recent non-speaking character, or set meta.allowEnsembleWide.',
      },
    );
    return;
  }

  // Trio ±95 px widening guidance only applies when a caller explicitly allows 3 on stage.
  if (maxOnStage >= 3 && count === 3 && !allowEnsembleWide) {
    const offsets = [...state.onstage.values()].map((actor) => actor.offsetX);
    const widened =
      offsets.some((offset) => offset <= -50) && offsets.some((offset) => offset >= 50);
    if (!widened) {
      state.reportedCrowding.add(key);
      pushDiagnostic(
        state,
        'STAGE_CROWDING',
        'WARN',
        '3 characters on stage without the ev346 ±95 px trio widening',
        {
          beatId,
          beatIndex: index,
          hint: 'Set sideFromOffsetX/sideToOffsetX to -95 / 0 / +95 for slots 3 / 4 / 7.',
        },
      );
    }
  }
}

function lintMotionConsecDedup(state: LintState, beat: SayBeat, index: number): void {
  if (beat.speakerId <= 0 || beat.speakerId === DUO_SPEAKER_ID) return;
  const motion = beat.motions.find((cue) => cue.characterId === beat.speakerId)?.motionName;
  if (motion === undefined || motion === '') return;
  const previous = state.lastMotionBySpeaker.get(beat.speakerId);
  state.lastMotionBySpeaker.set(beat.speakerId, motion);
  if (previous !== motion) return;
  if (motion === 'idle01' || isSilenceBeat(beat.body)) return;
  pushDiagnostic(
    state,
    'MOTION_CONSEC_DEDUP',
    'WARN',
    `Speaker ${beat.speakerId} repeats motion "${motion}" back-to-back (official 3.90%)`,
    {
      beatId: beat.id,
      beatIndex: index,
      hint: `Swap to a sibling variant (e.g. ${suggestMotionFallback(motion) ?? 'a different clip'}).`,
    },
  );
}

function lintMotionExprValidity(
  state: LintState,
  beat: StoryBeat,
  index: number,
  options: BandoriLinterOptions,
): void {
  const cues =
    beat.kind === 'say'
      ? beat.motions
      : beat.kind === 'layout' && beat.motionName !== undefined
        ? [
            {
              characterId: beat.characterId,
              motionName: beat.motionName,
              expressionName: beat.expressionName ?? '',
            },
          ]
        : [];

  for (const cue of cues) {
    const allowedMotions = options.allowedMotions?.[cue.characterId];
    if (
      cue.motionName !== '' &&
      allowedMotions !== undefined &&
      !allowedMotions.includes(cue.motionName)
    ) {
      pushDiagnostic(
        state,
        'VALID_MOTION_EXPR',
        'ERROR',
        `Motion "${cue.motionName}" is not in character ${cue.characterId}'s resolved model manifest`,
        {
          beatId: beat.id,
          beatIndex: index,
          hint: `Map to a clip the model actually ships (e.g. ${suggestMotionFallback(cue.motionName) ?? allowedMotions[0] ?? 'idle01'}).`,
        },
      );
    }
    const allowedExpressions = options.allowedExpressions?.[cue.characterId];
    const expression = cue.expressionName;
    if (
      expression !== '' &&
      expression !== 'default' &&
      allowedExpressions !== undefined &&
      !allowedExpressions.includes(expression)
    ) {
      pushDiagnostic(
        state,
        'VALID_MOTION_EXPR',
        'ERROR',
        `Expression "${expression}" is not in character ${cue.characterId}'s resolved model manifest`,
        {
          beatId: beat.id,
          beatIndex: index,
          hint: 'Use "default" — expressions are baked into .mtn.',
        },
      );
    }
    if (expression === 'default') state.defaultExpressionCount += 1;
    else if (expression !== '') state.explicitExpressionCount += 1;
    if (cue.motionName !== '') state.motionNames.push(cue.motionName);
  }
}

function lintMidlineMotionSafety(
  state: LintState,
  beat: SayBeat,
  index: number,
  language: StoryLanguage,
): void {
  const voiceSec = estimateVoiceDurationSec(beat.body, language);
  for (const cue of beat.motions) {
    const delaySec = cue.delaySec ?? 0;
    if (delaySec <= 0) continue;
    if (delaySec >= voiceSec - 0.5) {
      pushDiagnostic(
        state,
        'MIDLINE_MOTION_SAFETY',
        'WARN',
        `Mid-line motion "${cue.motionName}" at ${delaySec}s lands after the ~${voiceSec.toFixed(2)}s voice end`,
        {
          beatId: beat.id,
          beatIndex: index,
          hint: 'Clamp delaySec below estimatedVoiceSec - 0.5 or drop the trailing swap.',
        },
      );
    }
  }
}

function lintPronouns(
  state: LintState,
  beat: SayBeat,
  index: number,
  language: StoryLanguage,
): void {
  if (language !== 'jp') return;
  const rule = VOICE_PRONOUN_RULES.find((candidate) => candidate.characterId === beat.speakerId);
  if (rule === undefined) return;
  const body = beat.body;
  const hasRequired = rule.required.some((token) => body.includes(token));
  const drifted = rule.forbidden.find((token) => body.includes(token));
  if (drifted !== undefined && !hasRequired) {
    pushDiagnostic(
      state,
      'VOICE_PRONOUN_JP',
      'WARN',
      `${rule.label} uses "${drifted}" — expected ${rule.required.join(' / ') || 'the canonical pronoun'}`,
      { beatId: beat.id, beatIndex: index, hint: rule.note },
    );
    return;
  }
  if (rule.forbiddenEndings !== undefined) {
    const trimmed = body.trim();
    const ending = rule.forbiddenEndings.find((candidate) => trimmed.endsWith(candidate));
    if (ending !== undefined) {
      pushDiagnostic(
        state,
        'VOICE_PRONOUN_JP',
        'WARN',
        `${rule.label} line ends with the casual "${ending}"`,
        { beatId: beat.id, beatIndex: index, hint: rule.note },
      );
    }
  }
}

function lintHonorifics(
  state: LintState,
  beat: SayBeat,
  index: number,
  language: StoryLanguage,
): void {
  const textToCheck =
    language === 'jp'
      ? beat.body
      : /[\u3040-\u30ff]/.test(beat.voice?.textOverride ?? '')
        ? (beat.voice?.textOverride ?? '')
        : '';
  if (textToCheck === '') return;

  for (const rule of VOICE_HONORIFIC_RULES) {
    if (rule.speakerId !== beat.speakerId) continue;
    const drifted = rule.drifted.find((form) => textToCheck.includes(form));
    if (drifted === undefined) continue;
    const allowed = rule.allowed.some((form) => textToCheck.includes(form));
    if (allowed) continue;
    pushDiagnostic(
      state,
      'VOICE_HONORIFICS',
      'WARN',
      `${rule.speakerId} calls ${rule.targetId} "${drifted}" — official call-name is ${rule.allowed.join(' / ')}`,
      { beatId: beat.id, beatIndex: index, hint: rule.note },
    );
    return;
  }
}

// ---------------------------------------------------------------------------
// P1-24 hygiene checks on existing ruleIds (`VALID_ASSETS`, `VOICE_HONORIFICS`)
// ---------------------------------------------------------------------------

/** Sentinels excluded from non-cast speaker checks: narrator/NPC 0, duo 900000+, recurring NPC 200..299. */
function isNonCastSpeakerExempt(speakerId: number): boolean {
  return (
    speakerId <= NPC_OR_CHORUS_ID || speakerId >= DUO_SPEAKER_ID || isRecurringNpcId(speakerId)
  );
}

function lintNonCastSpeaker(
  state: LintState,
  beat: SayBeat,
  index: number,
  castIds: ReadonlySet<number>,
): void {
  if (isNonCastSpeakerExempt(beat.speakerId)) return;
  if (castIds.has(beat.speakerId)) return;
  pushDiagnostic(
    state,
    'VALID_ASSETS',
    'ERROR',
    `say speakerId ${beat.speakerId} ("${beat.displayName}") is not in appearCharacters (非参演角色)`,
    {
      beatId: beat.id,
      beatIndex: index,
      hint: `角色 ID ${beat.speakerId} 非参演角色，请加入 cast（appearCharacters）或改为旁白 speakerId 0`,
    },
  );
}

const HONORIFIC_SUFFIXES = [
  'ちゃん',
  'さん',
  'さま',
  'くん',
  'ちゃま',
  '君',
  '様',
  '酱',
  '桑',
] as const;

interface NonCastNameForms {
  readonly id: number;
  readonly label: string;
  readonly fullForms: readonly string[];
  readonly shortForms: readonly string[];
}

function cleanNameParts(raw: string): string[] {
  return raw
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

const NON_CAST_NAME_FORMS: readonly NonCastNameForms[] = CHARACTER_PROFILES.map((profile) => {
  const fullForms = new Set<string>();
  const shortForms = new Set<string>();
  for (const raw of [profile.name.cn, profile.name.jp]) {
    for (const part of cleanNameParts(raw)) {
      const compact = part.replace(/\s+/g, '');
      const codeLen = Array.from(compact).length;
      if (codeLen >= 3) fullForms.add(compact);
      const tokens = part.split(/\s+/).filter(Boolean);
      const given = tokens[tokens.length - 1] ?? '';
      if (given !== '' && Array.from(given).length <= 2) shortForms.add(given);
    }
  }
  return {
    id: profile.id,
    label: profile.name.cn.replace(/\s+/g, ''),
    fullForms: [...fullForms],
    shortForms: [...shortForms],
  };
});

function stripStageDirectionParens(body: string): string {
  return body.replace(/（[^（）]*）|\([^()]*\)/g, ' ');
}

function lintNonCastNameCall(
  state: LintState,
  beat: SayBeat,
  index: number,
  castIds: ReadonlySet<number>,
): void {
  const text = stripStageDirectionParens(beat.body);
  if (text.trim() === '') return;
  for (const entry of NON_CAST_NAME_FORMS) {
    if (entry.id === beat.speakerId) continue;
    if (castIds.has(entry.id)) continue;
    const hit = findCharacterHitInEntry(text, entry);
    if (hit === null) continue;
    pushDiagnostic(
      state,
      'VOICE_HONORIFICS',
      'WARN',
      `Body addresses non-cast character ${entry.label} (id ${entry.id}) via "${hit}"`,
      {
        beatId: beat.id,
        beatIndex: index,
        hint: `角色「${entry.label}」(id ${entry.id}) 未参演，正文呼唤未参演角色，建议改为代称或安排登场`,
      },
    );
    return;
  }
}

function findCharacterHitInEntry(text: string, entry: NonCastNameForms): string | null {
  const hanCharRe = /[\u3400-\u9fff]/u;
  for (const form of entry.fullForms) {
    if (text.includes(form)) return form;
  }
  for (const form of entry.shortForms) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(form, from);
      if (idx < 0) break;
      const end = idx + form.length;
      const hasHonorific = HONORIFIC_SUFFIXES.some((suffix) => text.startsWith(suffix, end));
      const prev = idx > 0 ? text.charAt(idx - 1) : '';
      const leftOk = prev === '' || !hanCharRe.test(prev) || prev === '小' || prev === '阿';
      if (hasHonorific && leftOk) return text.slice(idx, end + 2);
      from = end;
    }
  }
  return null;
}

const GLOBAL_HONORIFIC_ALLOWED = new Set<string>(
  VOICE_HONORIFIC_RULES.flatMap((rule) => [...rule.allowed]),
);

/** Official `allowed` forms for a speaker→target pair (Voice Bible table first, then profile honorifics). */
function officialAllowedForms(speakerId: number, targetId: number): readonly string[] {
  const rule = VOICE_HONORIFIC_RULES.find(
    (r) => r.speakerId === speakerId && r.targetId === targetId,
  );
  if (rule !== undefined && rule.allowed.length > 0) return rule.allowed;
  const profile = getCharacterProfile(speakerId);
  const note = profile?.honorifics.find((h) => h.targetId === targetId);
  if (note === undefined) return [];
  return note.form
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Exclusive honorific nickname forms belonging to exactly ONE target id across all
 * 45 profiles' honorific tables, excluding global `allowed` forms and full character
 * names and requiring >= 3 codepoints (never short/common words).
 */
const EXCLUSIVE_FORM_OWNER: ReadonlyMap<string, number> = (() => {
  const owners = new Map<string, Set<number>>();
  for (const profile of CHARACTER_PROFILES) {
    for (const note of profile.honorifics) {
      for (const part of note.form.split('/')) {
        const form = part.trim();
        if (form === '') continue;
        let set = owners.get(form);
        if (set === undefined) {
          set = new Set();
          owners.set(form, set);
        }
        set.add(note.targetId);
      }
    }
  }
  const fullNames = new Set<string>();
  for (const profile of CHARACTER_PROFILES) {
    for (const raw of [profile.name.cn, profile.name.jp]) {
      for (const part of cleanNameParts(raw)) {
        fullNames.add(part.replace(/\s+/g, ''));
      }
    }
  }
  const out = new Map<string, number>();
  for (const [form, targets] of owners) {
    if (targets.size !== 1) continue;
    if (Array.from(form).length < 3) continue;
    if (GLOBAL_HONORIFIC_ALLOWED.has(form)) continue;
    if (fullNames.has(form)) continue;
    const only = [...targets][0];
    if (only !== undefined) out.set(form, only);
  }
  return out;
})();

const VOCATIVE_LEADERS = new Set([
  '「',
  '『',
  '\n',
  '。',
  '！',
  '？',
  '!',
  '?',
  '、',
  ' ',
  '\u3000',
]);
const VOCATIVE_FOLLOWERS = new Set(['、', '，', ',', '！', '!', '：', ':']);

/**
 * Conservative high-confidence misname replacement on JP text:
 * form F uniquely belongs to another character X (X not in scene), Y IS in scene
 * (and is the unique possible addressee target for S in this cast), S has official
 * `allowed` forms for Y not containing F, and F appears in explicit vocative
 * position. Returns replaced string (unchanged when ambiguous).
 */
export function replaceMisplacedHonorific(
  text: string,
  speakerId: number,
  castIds: ReadonlySet<number>,
): string {
  if (text === '' || speakerId <= 0) return text;
  const candidates = [...EXCLUSIVE_FORM_OWNER.entries()]
    .filter(([, ownerX]) => {
      if (ownerX === speakerId) return false;
      if (castIds.has(ownerX)) return false; // owner X may be present -> ambiguous, never touch
      return true;
    })
    .map(([form]) => form)
    .sort((a, b) => Array.from(b).length - Array.from(a).length);

  if (candidates.length === 0) return text;
  const formsInText = candidates.filter((form) => text.includes(form));
  if (formsInText.length === 0) return text;

  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    let bestIdx = -1;
    let bestForm = '';
    for (const form of formsInText) {
      const idx = text.indexOf(form, cursor);
      if (idx < 0) continue;
      const prevChar = idx > 0 ? text.charAt(idx - 1) : '';
      const leadOk = prevChar === '' || VOCATIVE_LEADERS.has(prevChar);
      const afterPos = idx + form.length;
      const followerOk = afterPos >= text.length || VOCATIVE_FOLLOWERS.has(text.charAt(afterPos));
      if (!leadOk || !followerOk) continue;
      if (bestIdx < 0 || idx < bestIdx || (idx === bestIdx && form.length > bestForm.length)) {
        bestIdx = idx;
        bestForm = form;
      }
    }
    if (bestIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, bestIdx);
    const targetY = inferUnambiguousAddressee(bestForm, speakerId, castIds);
    if (targetY === null) {
      out += bestForm;
    } else {
      out += officialAllowedForms(speakerId, targetY)[0]!;
    }
    cursor = bestIdx + bestForm.length;
  }
  return out;
}

function inferUnambiguousAddressee(
  form: string,
  speakerId: number,
  castIds: ReadonlySet<number>,
): number | null {
  const ownerX = EXCLUSIVE_FORM_OWNER.get(form);
  if (ownerX === undefined || ownerX === speakerId) return null;
  const possibleY: number[] = [];
  for (const y of castIds) {
    if (y === speakerId || y === ownerX) continue;
    const allowed = officialAllowedForms(speakerId, y);
    if (allowed.length === 0) continue;
    if (allowed.includes(form)) continue;
    possibleY.push(y);
  }
  // Exactly one possible addressee target Y in cast — otherwise ambiguous, keep text as-is.
  if (possibleY.length !== 1) return null;
  return possibleY[0]!;
}

function lintDuoSentinel(state: LintState, beat: SayBeat, index: number): void {
  const parts = splitDisplayName(beat.displayName);
  if (parts.length === 2 && beat.speakerId !== DUO_SPEAKER_ID) {
    pushDiagnostic(
      state,
      'DUO_SENTINEL',
      'ERROR',
      `Duo display name "${beat.displayName}" must use speakerId 900000`,
      { beatId: beat.id, beatIndex: index, hint: 'Deterministic rewrite: speakerId = 900000.' },
    );
    return;
  }
  if (parts.length >= 3 && beat.speakerId !== NPC_OR_CHORUS_ID) {
    pushDiagnostic(
      state,
      'DUO_SENTINEL',
      'ERROR',
      `Chorus display name "${beat.displayName}" must use speakerId 0`,
      { beatId: beat.id, beatIndex: index, hint: 'Deterministic rewrite: speakerId = 0.' },
    );
    return;
  }
  if (beat.speakerId === DUO_SPEAKER_ID) {
    const actors = new Set(beat.motions.map((cue) => cue.characterId));
    if (actors.size < 2) {
      pushDiagnostic(
        state,
        'DUO_SENTINEL',
        'WARN',
        'Duo reaction (900000) should carry simultaneous motions for both actors',
        { beatId: beat.id, beatIndex: index, hint: 'Add one motion cue per onstage actor.' },
      );
    }
  }
}

function lintZeroGap(state: LintState, beat: SayBeat, index: number): void {
  const pending = state.pendingAction;
  if (pending === null) return;
  state.pendingAction = null;
  pushDiagnostic(
    state,
    'NO_ZERO_GAP_ACTION',
    'ERROR',
    `Say beat follows "${pending.beatId}" with no wait — needs >= ${pending.requiredSec}s before the line`,
    {
      beatId: beat.id,
      beatIndex: index,
      hint: `Insert a wait beat of ${pending.requiredSec}s (GBP progressType 1 blocking).`,
    },
  );
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function lintStoryAssets(
  state: LintState,
  story: StoryScript,
  options: BandoriLinterOptions,
): void {
  const validBg = options.validBgIds;
  const validBgm = options.validBgmIds;

  if (validBg !== undefined && !validBg.includes(story.initial.bgId)) {
    pushDiagnostic(
      state,
      'VALID_ASSETS',
      'ERROR',
      `initial.bgId "${story.initial.bgId}" is not in the resolved catalog`,
      { hint: 'Swap to the closest deterministic fallback from Stage 2.' },
    );
  }
  if (
    validBgm !== undefined &&
    story.initial.bgm !== null &&
    !validBgm.includes(story.initial.bgm)
  ) {
    pushDiagnostic(
      state,
      'VALID_ASSETS',
      'ERROR',
      `initial.bgm "${story.initial.bgm}" is not in the resolved catalog`,
      { hint: 'Use a catalog BGM id or null (00_Muon silence).' },
    );
  }

  for (const appear of story.appearCharacters) {
    if (!isKnownCharacterId(appear.characterId)) {
      pushDiagnostic(
        state,
        'VALID_ASSETS',
        'ERROR',
        `appearCharacters references unknown character ${appear.characterId}`,
        { hint: 'Use a canonical character id (1..40, 337..341) or recurring NPC (200..299).' },
      );
    }
    const costumes = options.validCostumes?.[appear.characterId];
    if (costumes !== undefined && !costumes.includes(appear.costumeType)) {
      pushDiagnostic(
        state,
        'VALID_ASSETS',
        'ERROR',
        `costumeType "${appear.costumeType}" is not available for character ${appear.characterId}`,
        { hint: 'Use a resolved outfit bundle key (e.g. 036_casual-2023).' },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/** Run all 19 `BandoriOfficialLinter` rules against a `StoryScript`. */
export function lintStoryScript(
  story: StoryScript,
  options: BandoriLinterOptions = {},
): LintReport {
  const state = makeState(story);
  const language: StoryLanguage = resolveLintLanguage(story, options);
  const era = options.era ?? story.meta.era;
  const modernEra = era !== 'classic';
  const bandIds = story.meta.bandIds;
  const allowEnsembleWide = story.meta.allowEnsembleWide;
  const beatIds = new Set(story.beats.map((beat) => beat.id));

  lintStoryAssets(state, story, options);
  const castIds = new Set(story.appearCharacters.map((actor) => actor.characterId));

  story.beats.forEach((beat, index) => {
    const context = { beatId: beat.id, beatIndex: index };

    if (isLayoutBeat(beat)) {
      const known = isKnownCharacterId(beat.characterId);
      if (!known) {
        pushDiagnostic(
          state,
          'VALID_ASSETS',
          'ERROR',
          `Layout references unknown character ${beat.characterId}`,
          context,
        );
      }
      if (beat.layoutType === 2) {
        state.onstage.set(beat.characterId, {
          slot: beat.sideTo,
          offsetX: beat.sideToOffsetX,
        });
      } else if (beat.layoutType === 3) {
        state.onstage.delete(beat.characterId);
      } else if (beat.layoutType === 1) {
        state.onstage.set(beat.characterId, {
          slot: beat.sideTo,
          offsetX: beat.sideToOffsetX,
        });
        if (beat.blocking !== false) {
          state.pendingAction = {
            beatId: beat.id,
            requiredSec: Math.max(
              ACTION_GAP_DEFAULT_SEC,
              modernEra && (bandIds.includes(45) || bandIds.includes(46)) ? MYGO_ACTION_GAP_SEC : 0,
            ),
          };
        }
      }
      lintMotionExprValidity(state, beat, index, options);
      lintCrowding(state, beat.id, index, { ...options, allowEnsembleWide });
      return;
    }

    if (isEffectBeat(beat)) {
      if (beat.effectType === 7) {
        const bgId = beat.stringValSub || beat.stringVal;
        if (options.validBgIds !== undefined && bgId !== '' && !options.validBgIds.includes(bgId)) {
          pushDiagnostic(
            state,
            'VALID_ASSETS',
            'ERROR',
            `ChangeBackground bgId "${bgId}" is not in the resolved catalog`,
            context,
          );
        }
        state.currentBg = bgId;
        state.linesOnCurrentBg = 0;
        state.pendingAction = {
          beatId: beat.id,
          requiredSec: transitionGapSec(beat, modernEra, bandIds),
        };
        return;
      }
      if (beat.effectType === 8) {
        state.telopCount += 1;
        return;
      }
      if (BLOCKING_EFFECT_TYPES.includes(beat.effectType)) {
        state.pendingAction = {
          beatId: beat.id,
          requiredSec: transitionGapSec(beat, modernEra, bandIds),
        };
      }
      return;
    }

    if (isSoundBeat(beat)) {
      if (beat.channel === 'bgm') {
        if (
          beat.bgm !== null &&
          !isSilenceBgm(beat.bgm) &&
          options.validBgmIds !== undefined &&
          !options.validBgmIds.includes(beat.bgm)
        ) {
          pushDiagnostic(
            state,
            'VALID_ASSETS',
            'ERROR',
            `BGM "${beat.bgm}" is not in the resolved catalog`,
            context,
          );
        }
        if (beat.bgm !== state.currentBgm) {
          state.bgmChangeCount += 1;
          state.currentBgm = beat.bgm;
        }
        return;
      }
      if (
        beat.se !== undefined &&
        options.validSe !== undefined &&
        !options.validSe.includes(beat.se)
      ) {
        pushDiagnostic(
          state,
          'VALID_ASSETS',
          'ERROR',
          `SE "${beat.se}" is not in the resolved catalog`,
          context,
        );
      }
      return;
    }

    if (beat.kind === 'wait') {
      state.waitCount += 1;
      const pending = state.pendingAction;
      if (pending !== null) {
        state.pendingAction = null;
        if (beat.durationSec + 1e-6 < pending.requiredSec) {
          pushDiagnostic(
            state,
            'NO_ZERO_GAP_ACTION',
            'ERROR',
            `Wait ${beat.durationSec}s after "${pending.beatId}" is shorter than the ${pending.requiredSec}s transition`,
            { ...context, hint: `Use durationSec >= ${pending.requiredSec}.` },
          );
        }
      }
      return;
    }

    if (beat.kind === 'telop') {
      state.telopCount += 1;
      return;
    }

    if (isChoiceBeat(beat)) {
      if (beat.selectedIndex < 0 || beat.selectedIndex >= beat.options.length) {
        pushDiagnostic(
          state,
          'BOUNDS_SELECTABLE',
          'ERROR',
          `choice.selectedIndex ${beat.selectedIndex} is out of range for ${beat.options.length} option(s)`,
          { ...context, hint: 'Clamp selectedIndex into [0, options.length).' },
        );
      }
      beat.options.forEach((option, optionIndex) => {
        if (option.targetBeatId !== undefined && !beatIds.has(option.targetBeatId)) {
          pushDiagnostic(
            state,
            'BOUNDS_SELECTABLE',
            'ERROR',
            `choice option ${optionIndex} targets unknown beat "${option.targetBeatId}"`,
            { ...context, hint: 'Strip the dangling snippet on export.' },
          );
        }
      });
      return;
    }

    if (!isSayBeat(beat)) return;

    // ---- say beat -----------------------------------------------------------
    state.sayCount += 1;
    state.linesOnCurrentBg += 1;
    state.maxLinesOnOneBg = Math.max(state.maxLinesOnOneBg, state.linesOnCurrentBg);

    lintLineLength(state, beat, index, language);
    lintLineBreaks(state, beat, index, language);
    lintMonologueLipSync(state, beat, index);
    lintSpeakerVisible(state, beat, index);
    lintCrowding(state, beat.id, index, { ...options, allowEnsembleWide });
    lintMotionConsecDedup(state, beat, index);
    lintMotionExprValidity(state, beat, index, options);
    lintMidlineMotionSafety(state, beat, index, language);
    lintPronouns(state, beat, index, language);
    lintHonorifics(state, beat, index, language);
    lintNonCastSpeaker(state, beat, index, castIds);
    lintNonCastNameCall(state, beat, index, castIds);
    lintDuoSentinel(state, beat, index);
    lintZeroGap(state, beat, index);

    if (beat.body.includes('…')) state.ellipsisCount += 1;
    if (
      beat.speakerId === DUO_SPEAKER_ID ||
      isSilenceBeat(beat.body) ||
      /えっ|ええっ|！？/.test(beat.body)
    ) {
      state.reactionCount += 1;
    }
    if (beat.closeWindow) state.closeWindowCount += 1;
  });

  lintScenePacing(state, options);
  lintEraMotionTone(state, { era, bandIds, options });
  lintExpressionDefaults(state, era);
  lintBandoriRhythm(state);

  const errorCount = state.diagnostics.filter((d) => d.severity === 'ERROR').length;
  const warnCount = state.diagnostics.filter((d) => d.severity === 'WARN').length;
  const infoCount = state.diagnostics.filter((d) => d.severity === 'INFO').length;
  const countsByRule: Partial<Record<BandoriLinterRuleId, number>> = {};
  for (const diagnostic of state.diagnostics) {
    countsByRule[diagnostic.ruleId] = (countsByRule[diagnostic.ruleId] ?? 0) + 1;
  }

  return {
    diagnostics: state.diagnostics,
    errorCount,
    warnCount,
    infoCount,
    ok: errorCount === 0,
    countsByRule,
  };
}

function transitionGapSec(
  beat: EffectBeat,
  modernEra: boolean,
  bandIds: readonly number[],
): number {
  const fallback =
    modernEra && (bandIds.includes(45) || bandIds.includes(46))
      ? MYGO_ACTION_GAP_SEC
      : ACTION_GAP_DEFAULT_SEC;
  const declared = beat.durationSec > 0 ? beat.durationSec : 0;
  const official =
    beat.effectType >= 1 && beat.effectType <= 16
      ? GBP_EFFECT_DEFAULT_DURATION[beat.effectType as GbpEffectType]
      : 0;
  const duration = declared > 0 ? declared : official;
  return Math.round(Math.max(duration, fallback) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Story-level rules
// ---------------------------------------------------------------------------

function lintScenePacing(state: LintState, options: BandoriLinterOptions): void {
  const fullEpisode = options.fullEpisode ?? state.sayCount >= 40;
  if (!fullEpisode) return;

  if (state.telopCount === 0) {
    pushDiagnostic(
      state,
      'SCENE_PACING',
      'WARN',
      'Full episode has no telop (official avg 2.12/ep)',
      {
        hint: 'Add a telop beat for the location / time banner.',
      },
    );
  }
  if (state.bgmChangeCount === 0) {
    pushDiagnostic(
      state,
      'SCENE_PACING',
      'WARN',
      'Full episode has no BGM transition (official avg 2.0/ep)',
      {
        hint: 'Add a 00_Muon silence drop before the climax.',
      },
    );
  }
  if (state.waitCount === 0 && state.closeWindowCount === 0) {
    pushDiagnostic(
      state,
      'SCENE_PACING',
      'WARN',
      'Full episode has neither a wait beat nor a closeWindow beat (official 4.5 waits/ep)',
      { hint: 'Insert a 0.8–2.0 s wait or closeWindow: true for breathing room.' },
    );
  }
  if (state.maxLinesOnOneBg > 45) {
    pushDiagnostic(
      state,
      'SCENE_PACING',
      'WARN',
      `${state.maxLinesOnOneBg} consecutive lines on one background (> 45)`,
      { hint: 'Add a scene break, BG swap or closeWindow.' },
    );
  }
}

function lintEraMotionTone(
  state: LintState,
  input: { era: string; bandIds: readonly number[]; options: BandoriLinterOptions },
): void {
  if (state.motionNames.length === 0) return;
  const { era, bandIds, options } = input;
  const modernCast = hasMygoCast(bandIds);
  if (!TENSE_ERAS.has(era) && !modernCast) return;

  if (options.nnfSupported !== undefined) {
    const anySupported = Object.values(options.nnfSupported).some((supported) => supported);
    if (!anySupported) return;
  }

  const subdued = state.motionNames.filter((name) => /^(nnf|sad|serious)/i.test(name)).length;
  const ratio = subdued / state.motionNames.length;
  if (ratio >= 0.2) return;
  pushDiagnostic(
    state,
    'ERA_MOTION_TONE',
    'WARN',
    `Only ${Math.round(ratio * 100)}% nnf*/sad*/serious* motions for a modern tense cast (< 20%)`,
    {
      hint: 'Re-weight the neutral motion picker toward nnf01..nnf05 (MyGO!!!!! prefers nnf* over nf*).',
    },
  );
}

function lintExpressionDefaults(state: LintState, era: string): void {
  const total = state.defaultExpressionCount + state.explicitExpressionCount;
  if (total === 0) return;
  if (state.defaultExpressionCount > 0) {
    pushDiagnostic(
      state,
      'EXPR_DEFAULTS_OK',
      'INFO',
      `${state.defaultExpressionCount}/${total} expressionName entries are "default" — expected (81.1% of official GBP)`,
      { hint: 'Expressions are baked into .mtn; never penalize "default".' },
    );
  }
  if (era === 'classic' && state.explicitExpressionCount > 0) {
    pushDiagnostic(
      state,
      'EXPR_DEFAULTS_OK',
      'INFO',
      `Classic era uses ${state.explicitExpressionCount} explicit expressionName override(s) (official: 0%)`,
      { hint: 'Only inject explicit expressions when the model ships separate .exp files.' },
    );
  }
}

function lintBandoriRhythm(state: LintState): void {
  if (state.sayCount < 40) return;
  const ellipsisRatio = state.ellipsisCount / state.sayCount;
  if (ellipsisRatio < 0.15) {
    pushDiagnostic(
      state,
      'BANDORI_RHYTHM',
      'INFO',
      `Ellipsis ratio ${Math.round(ellipsisRatio * 100)}% is below 15% (official 47.7%)`,
      { hint: 'Insert 1–2 beat silences (0.8–2.0 s) or 「……」 reaction beats.' },
    );
  }
  if (state.reactionCount === 0) {
    pushDiagnostic(
      state,
      'BANDORI_RHYTHM',
      'INFO',
      'No reaction beats (「……」, 「えっ？」, duo 900000) in a 40+ line episode',
      { hint: 'Add a joint reaction line (speakerId 900000) or a pure silence beat.' },
    );
  }
  if (state.closeWindowCount === 0) {
    pushDiagnostic(
      state,
      'BANDORI_RHYTHM',
      'INFO',
      'No closeWindow beat in a 40+ line episode (official 6.2% of lines)',
      { hint: 'Set closeWindow: true on a dramatic beat.' },
    );
  }
}

// ---------------------------------------------------------------------------
// Deterministic auto-repair (Stage 5, doc 05 §5.1)
// ---------------------------------------------------------------------------

export interface DeterministicRepairResult {
  readonly story: StoryScript;
  readonly applied: readonly string[];
}

function collapseNewlines(body: string, maxNewlines = LINE_LIMITS.maxNewlines): string {
  const parts = body.split('\n');
  if (parts.length - 1 <= maxNewlines) return body;
  const head = parts.slice(0, maxNewlines + 1).join('\n');
  const tail = parts.slice(maxNewlines + 1).join(' ');
  return `${head} ${tail}`.trim();
}

function normalizeMonologueLipSyncMode(body: string, mode: LipSyncMode): LipSyncMode {
  const wrapped = isWrappedMonologue(body);
  if (wrapped && mode !== 2) return 2;
  if (!wrapped && mode === 2) return 1;
  return mode;
}

const SENTENCE_END_CHARS = '。！？!?」』';

/** Split one visual row into segments of at most `width` codepoints without losing non-whitespace chars. */
function splitVisualRowByWidth(row: string, width: number): string[] {
  const chars = Array.from(row);
  const n = chars.length;
  if (n === 0) return [];
  if (n <= width) return row.trim() === '' ? [] : [row];

  const breakAfter: boolean[] = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i += 1) {
    const ch = chars[i]!;
    if (ch === '…') {
      if (chars[i + 1] !== '…') breakAfter[i] = true; // keep `……` cluster together
    } else if (SENTENCE_END_CHARS.includes(ch)) {
      breakAfter[i] = true;
    }
  }

  const out: string[] = [];
  let pos = 0;
  while (pos < n) {
    if (n - pos <= width) {
      const tail = chars.slice(pos).join('').trim();
      if (tail !== '') out.push(tail);
      break;
    }
    let cut = -1;
    const maxIdx = Math.min(n - 1, pos + width - 1);
    for (let i = pos; i <= maxIdx; i += 1) {
      if (breakAfter[i]) cut = i + 1;
    }
    if (cut <= pos) cut = Math.min(n, pos + width); // hard cut on unpunctuated overlong run
    const piece = chars.slice(pos, cut).join('').trim();
    if (piece !== '') out.push(piece);
    pos = cut;
  }
  return out;
}

function withoutTextOverride(voice: SayBeat['voice']): SayBeat['voice'] {
  if (voice === undefined || voice.textOverride === undefined) return voice;
  const copy = { ...voice };
  delete copy.textOverride;
  return copy;
}

/**
 * Deterministically split an over-long `say` beat into consecutive `say` beats:
 * - Each piece has no newline and `charCount(piece.body) <= LINE_LIMITS.{cn,jp}RowWarn`
 *   so it cannot re-trigger `LINE_BREAK_MAX` or `LINE_LEN_*` thresholds.
 * - Non-whitespace character sequence is 100% preserved (never deletes dialogue words).
 * - Piece 0 keeps `beat.id` (so `choice.targetBeatId` links stay valid) and `motions`;
 *   new pieces get `${beat.id}__p1`, `${beat.id}__p2`, ... deduped against `usedIds`.
 * - Only the last piece keeps original `waitAfterSec` (others get `0`).
 * - `textOverride` is cleared on all pieces so full-sentence JP audio is never replayed
 *   verbatim per piece (pieces enter `revise` dirty retranslation via new/changed beats).
 * - Returns `null` when no visual row exceeds width (caller keeps beat unchanged).
 */
export function splitOverlongSayBeat(
  beat: SayBeat,
  language: StoryLanguage,
  usedIds?: Set<string>,
): SayBeat[] | null {
  const width = language === 'jp' ? LINE_LIMITS.jpRowWarn : LINE_LIMITS.cnRowWarn;
  const rows = beat.body.split('\n');
  if (!rows.some((row) => charCount(row) > width)) return null;

  const segments: string[] = [];
  for (const row of rows) segments.push(...splitVisualRowByWidth(row, width));
  if (segments.length <= 1) return null;

  const idPool = usedIds ?? new Set<string>([beat.id]);
  const cleanVoice = withoutTextOverride(beat.voice);
  const pieces: SayBeat[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const segBody = segments[i]!;
    let segId = beat.id;
    if (i > 0) {
      segId = `${beat.id}__p${i}`;
      let bump = 0;
      while (idPool.has(segId)) {
        bump += 1;
        segId = `${beat.id}__p${i}_${bump}`;
      }
      idPool.add(segId);
    }
    const piece: SayBeat = {
      ...beat,
      id: segId,
      body: segBody,
      lipSyncMode: normalizeMonologueLipSyncMode(segBody, beat.lipSyncMode),
      motions: i === 0 ? beat.motions : [],
      ...(i < segments.length - 1
        ? { waitAfterSec: 0 }
        : beat.waitAfterSec !== undefined
          ? { waitAfterSec: beat.waitAfterSec }
          : {}),
    };
    if (cleanVoice === undefined) delete piece.voice;
    else piece.voice = cleanVoice;
    if (i > 0 && piece.inlineSound !== undefined) delete piece.inlineSound;
    pieces.push(piece);
  }
  return pieces;
}

// ---------------------------------------------------------------------------
// Typography hygiene (`♫` -> `♪` note normalization + ellipsis ratio cap)
// ---------------------------------------------------------------------------

const LEADING_PARENS_RE = /^(?:\s*(?:（[^（）]*）|\([^()]*\)))/;

function splitLeadingParens(body: string): { parens: string; rest: string } {
  let offset = 0;
  while (offset < body.length) {
    const m = body.slice(offset).match(LEADING_PARENS_RE);
    if (m === null || m[0].length === 0) break;
    offset += m[0].length;
  }
  return { parens: body.slice(0, offset), rest: body.slice(offset) };
}

function startsWithEllipsis(s: string): boolean {
  return s.startsWith('…') || s.startsWith('...');
}

function hasLeadingEllipsis(body: string): boolean {
  return startsWithEllipsis(splitLeadingParens(body).rest);
}

function hasAnyEllipsis(body: string): boolean {
  return body.includes('…') || body.includes('...');
}

function isProtectedEllipsisBeat(beat: SayBeat): boolean {
  if (isSilenceBeat(beat.body)) return true;
  const cueRe = /sad|cry|shame|fear|anx|worry|trembl/i;
  for (const m of beat.motions) {
    if (cueRe.test(m.expressionName) || cueRe.test(m.motionName)) return true;
  }
  const parenContent = (beat.body.match(/（[^（）]*）|\([^()]*\)/g) ?? []).join(' ');
  if (/小声|犹豫|迟疑|难过|伤心|哭|害怕|紧张|不安|害羞|怯|悲伤|怯场/.test(parenContent)) {
    return true;
  }
  const cap = beat.voice?.ttsCaption ?? '';
  if (/ためら|怯|震|泣|切な|不安/.test(cap)) return true;
  return false;
}

/**
 * Typography cleanup applied at the tail of deterministic repair:
 * 1. `♫` → `♪` normalization (`MUSIC_NOTE_SANITIZE`). B `ttsText.ts` treats `♪` as an
 *    intentional upbeat emotion cue, so canonical `♪` is preserved, never deleted.
 * 2. Ellipsis ratio cap (`ELLIPSIS_RATIO_CAP`): when >20% of `say` lines start with
 *    `……`/`...` (after leading parentheticals) or >25% contain ellipses, strip leading
 *    ellipsis clusters from non-hesitant/non-sad/non-anxious lines with spoken remainder
 *    until ratios fall within bounds. Idempotent by reaching a fixed point in one pass.
 */
export function sanitizeDialogueTypography(beats: readonly StoryBeat[]): {
  readonly beats: StoryBeat[];
  readonly musicNoteFixed: boolean;
  readonly ellipsisFixed: boolean;
} {
  const nextBeats = [...beats];
  let musicNoteFixed = false;
  let ellipsisFixed = false;

  const sayIndices: number[] = [];
  for (let i = 0; i < nextBeats.length; i += 1) {
    const b = nextBeats[i];
    if (b === undefined || b.kind !== 'say') continue;
    sayIndices.push(i);
    if (b.body.includes('♫')) {
      nextBeats[i] = { ...b, body: b.body.replace(/♫/g, '♪') };
      musicNoteFixed = true;
    }
  }

  const total = sayIndices.length;
  if (total === 0) {
    return { beats: [...beats], musicNoteFixed: false, ellipsisFixed: false };
  }

  const ratios = (): { lead: number; any: number } => {
    let lead = 0;
    let any = 0;
    for (const idx of sayIndices) {
      const b = nextBeats[idx] as SayBeat;
      if (hasLeadingEllipsis(b.body)) lead += 1;
      if (hasAnyEllipsis(b.body)) any += 1;
    }
    return { lead: lead / total, any: any / total };
  };

  let r = ratios();
  if (r.lead > 0.2 || r.any > 0.25) {
    // Candidates: non-protected say lines with leading ellipsis; single-ellipsis lines first.
    const decorated = sayIndices
      .map((beatIdx) => ({ beatIdx, b: nextBeats[beatIdx] as SayBeat }))
      .filter(({ b }) => !isProtectedEllipsisBeat(b) && hasLeadingEllipsis(b.body))
      .map(({ beatIdx, b }) => {
        const { rest } = splitLeadingParens(b.body);
        const afterLead = rest.replace(/^(?:…+|\.{3,})\s*/, '');
        const multi = hasAnyEllipsis(afterLead);
        return { beatIdx, multi };
      });
    decorated.sort((a, b) => Number(a.multi) - Number(b.multi) || a.beatIdx - b.beatIdx);

    const stripLeadingAt = (beatIdx: number): boolean => {
      const cur = nextBeats[beatIdx] as SayBeat;
      const { parens, rest } = splitLeadingParens(cur.body);
      const nextRest = rest.replace(/^(?:…+|\.{3,})\s*/, '');
      const nextBody = `${parens}${nextRest}`.trim();
      if (nextBody === '' || nextBody === cur.body) return false;
      // Preserve leading parenthetical spacing cleanly.
      nextBeats[beatIdx] = { ...cur, body: `${parens}${nextRest}` };
      return true;
    };

    for (const { beatIdx } of decorated) {
      r = ratios();
      if (r.lead <= 0.2 && r.any <= 0.25) break;
      if (stripLeadingAt(beatIdx)) ellipsisFixed = true;
    }

    // Fallback when any-ellipsis ratio still exceeds 0.25 (lines with multiple ellipses).
    r = ratios();
    if (r.any > 0.25) {
      for (const { beatIdx } of decorated) {
        r = ratios();
        if (r.any <= 0.25) break;
        const cur = nextBeats[beatIdx] as SayBeat;
        const stripped = cur.body.replace(/(?:…+|\.{3,})\s*/g, '').trim();
        if (stripped !== '' && stripped !== cur.body) {
          nextBeats[beatIdx] = { ...cur, body: stripped };
          ellipsisFixed = true;
        }
      }
    }
  }

  return { beats: nextBeats, musicNoteFixed, ellipsisFixed };
}

/**
 * Apply the deterministic (non-LLM) fixes named in the linter hints:
 * monologue lip-sync, newline collapse, motion dedup, zero-gap wait
 * insertion, choice bounds clamping, duo sentinel rewrite and missing-clip
 * fallback mapping. Never mutates the input.
 */
export function repairStoryScriptDeterministically(
  story: StoryScript,
  options: BandoriLinterOptions = {},
): DeterministicRepairResult {
  const applied: string[] = [];
  const beatIds = new Set(story.beats.map((beat) => beat.id));
  const language = resolveLintLanguage(story, options);
  const castIds = new Set(story.appearCharacters.map((actor) => actor.characterId));
  let idCounter = 0;
  const mintId = (base: string): string => {
    let candidate = `${base}-wait`;
    while (beatIds.has(candidate)) {
      idCounter += 1;
      candidate = `${base}-wait${idCounter}`;
    }
    beatIds.add(candidate);
    return candidate;
  };

  const repaired: StoryBeat[] = [];
  let pending: PendingAction | null = null;
  const lastMotionByChar = new Map<number, string>();
  const modernEra = (options.era ?? story.meta.era) !== 'classic';

  // Repair invalid initial BG / BGM / appearCharacter costumes deterministically.
  let nextInitial = story.initial;
  if (
    options.validBgIds !== undefined &&
    options.validBgIds.length > 0 &&
    !options.validBgIds.includes(story.initial.bgId)
  ) {
    applied.push(`VALID_ASSETS:initial.bgId:${story.initial.bgId}`);
    nextInitial = { ...nextInitial, bgId: options.validBgIds[0]! };
  }
  if (
    options.validBgmIds !== undefined &&
    options.validBgmIds.length > 0 &&
    story.initial.bgm !== null &&
    story.initial.bgm !== '' &&
    story.initial.bgm.toLowerCase() !== '00_muon' &&
    !options.validBgmIds.includes(story.initial.bgm)
  ) {
    applied.push(`VALID_ASSETS:initial.bgm:${story.initial.bgm}`);
    nextInitial = { ...nextInitial, bgm: options.validBgmIds[0]! };
  }
  const nextAppearCharacters = story.appearCharacters.map((actor) => {
    const allowedCostumes = options.validCostumes?.[actor.characterId];
    if (
      allowedCostumes !== undefined &&
      allowedCostumes.length > 0 &&
      !allowedCostumes.includes(actor.costumeType)
    ) {
      applied.push(`VALID_ASSETS:costume:${actor.characterId}:${actor.costumeType}`);
      return { ...actor, costumeType: allowedCostumes[0]! };
    }
    return actor;
  });

  const mapMotion = (characterId: number, motionName: string): string => {
    const allowed = options.allowedMotions?.[characterId];
    if (allowed === undefined || motionName === '' || allowed.includes(motionName))
      return motionName;
    const nnf = /^nnf(\d+)$/.exec(motionName);
    if (nnf !== null) {
      const nf = `nf0${nnf[1] ?? '1'}`;
      if (allowed.includes(nf)) return nf;
      if (allowed.includes('sad01')) return 'sad01';
    }
    if (/^chuni/.test(motionName)) {
      if (allowed.includes('kime01')) return 'kime01';
      if (allowed.includes('smile01')) return 'smile01';
    }
    if (allowed.includes('idle01')) return 'idle01';
    return allowed[0] ?? motionName;
  };

  for (const beat of story.beats) {
    if (isLayoutBeat(beat) && beat.layoutType === 1) {
      if (beat.blocking !== false) {
        pending = {
          beatId: beat.id,
          requiredSec: Math.max(ACTION_GAP_DEFAULT_SEC, modernEra ? MYGO_ACTION_GAP_SEC : 0),
        };
      }
      repaired.push(beat);
      continue;
    }

    if (
      isEffectBeat(beat) &&
      (beat.effectType === 1 ||
        beat.effectType === 2 ||
        beat.effectType === 3 ||
        beat.effectType === 4 ||
        beat.effectType === 7)
    ) {
      pending = {
        beatId: beat.id,
        requiredSec: transitionGapSec(beat, modernEra, story.meta.bandIds),
      };
      repaired.push(beat);
      continue;
    }

    if (beat.kind === 'wait') {
      if (pending !== null && beat.durationSec < pending.requiredSec) {
        applied.push(`NO_ZERO_GAP_ACTION:${beat.id}:extend`);
        repaired.push({ ...beat, durationSec: pending.requiredSec });
      } else {
        repaired.push(beat);
      }
      pending = null;
      continue;
    }

    if (isChoiceBeat(beat)) {
      const clamped = Math.min(
        Math.max(beat.selectedIndex, 0),
        Math.max(0, beat.options.length - 1),
      );
      if (clamped !== beat.selectedIndex) {
        applied.push(`BOUNDS_SELECTABLE:${beat.id}`);
        repaired.push({ ...beat, selectedIndex: clamped });
        continue;
      }
      repaired.push(beat);
      continue;
    }

    if (!isSayBeat(beat)) {
      repaired.push(beat);
      continue;
    }

    if (pending !== null) {
      applied.push(`NO_ZERO_GAP_ACTION:${beat.id}`);
      repaired.push({ kind: 'wait', id: mintId(pending.beatId), durationSec: pending.requiredSec });
      pending = null;
    }

    let next: SayBeat = { ...beat };

    const monoMode = normalizeMonologueLipSyncMode(next.body, next.lipSyncMode);
    if (monoMode !== next.lipSyncMode) {
      applied.push(`MONOLOGUE_LIPSYNC:${next.id}`);
      next = { ...next, lipSyncMode: monoMode };
    }

    const parts = splitDisplayName(next.displayName);
    if (parts.length === 2 && next.speakerId !== DUO_SPEAKER_ID) {
      applied.push(`DUO_SENTINEL:${next.id}`);
      next = { ...next, speakerId: DUO_SPEAKER_ID };
    } else if (parts.length >= 3 && next.speakerId !== NPC_OR_CHORUS_ID) {
      applied.push(`DUO_SENTINEL:${next.id}`);
      next = { ...next, speakerId: NPC_OR_CHORUS_ID };
    }

    if (next.motions.length > 0) {
      const motions = next.motions
        .map((cue) => {
          let mapped = mapMotion(cue.characterId, cue.motionName);
          if (mapped !== cue.motionName) {
            applied.push(`VALID_MOTION_EXPR:${next.id}:${cue.motionName}`);
          }
          // Consecutive duplicate non-idle motion dedup (prevents twitchy re-triggers).
          const prevMotion = lastMotionByChar.get(cue.characterId);
          if (prevMotion === mapped && !/^(idle|idle01|)$/i.test(mapped) && mapped !== '') {
            const allowed = options.allowedMotions?.[cue.characterId];
            const alt = allowed?.find(
              (m) => m !== mapped && !/^idle/i.test(m) && /^(nnf|nf)/i.test(m),
            );
            if (alt) {
              applied.push(`MOTION_CONSEC_DEDUP:${next.id}:${cue.characterId}:${mapped}->${alt}`);
              mapped = alt;
            } else {
              lastMotionByChar.set(cue.characterId, mapped);
              return null;
            }
          }
          lastMotionByChar.set(cue.characterId, mapped);
          return mapped === cue.motionName ? cue : { ...cue, motionName: mapped };
        })
        .filter((cue): cue is NonNullable<typeof cue> => cue !== null);
      next = { ...next, motions };
    }

    // Conservative misname repair on JP text only (never mangles CN subtitle bodies).
    const jpTarget = language === 'jp' ? next.body : (next.voice?.textOverride ?? '');
    if (jpTarget !== '') {
      const replacedText = replaceMisplacedHonorific(jpTarget, next.speakerId, castIds);
      if (replacedText !== jpTarget) {
        applied.push(`VOICE_HONORIFICS:misname:${next.id}`);
        if (language === 'jp') {
          next = { ...next, body: replacedText };
        } else if (next.voice !== undefined) {
          next = { ...next, voice: { ...next.voice, textOverride: replacedText } };
        }
      }
    }

    const pieces = splitOverlongSayBeat(next, language, beatIds);
    if (pieces !== null && pieces.length > 1) {
      applied.push(`LINE_BREAK_SPLIT:${next.id}`);
      for (const piece of pieces) repaired.push(piece);
    } else {
      const collapsed = collapseNewlines(next.body);
      if (collapsed !== next.body) {
        applied.push(`LINE_BREAK_MAX:${next.id}`);
        next = { ...next, body: collapsed };
      }
      repaired.push(next);
    }
  }

  const typo = sanitizeDialogueTypography(repaired);
  if (typo.musicNoteFixed) applied.push('MUSIC_NOTE_SANITIZE');
  if (typo.ellipsisFixed) applied.push('ELLIPSIS_RATIO_CAP');

  // Cheap fixed-point early return: when nothing was repaired return original story reference.
  if (applied.length === 0) {
    return { story, applied };
  }

  return {
    story: {
      ...story,
      initial: nextInitial,
      appearCharacters: nextAppearCharacters,
      beats: typo.beats,
    },
    applied,
  };
}

/** Render a lint report as a compact human-readable string. */
export function formatLintReport(report: LintReport): string {
  if (report.diagnostics.length === 0) return 'BandoriOfficialLinter: clean (0 diagnostics)';
  const lines = report.diagnostics.map(
    (diagnostic) =>
      `[${diagnostic.severity}] ${diagnostic.ruleId}${diagnostic.beatId === undefined ? '' : ` @${diagnostic.beatId}`}: ${diagnostic.message}`,
  );
  return [
    `BandoriOfficialLinter: ${report.errorCount} ERROR, ${report.warnCount} WARN, ${report.infoCount} INFO`,
    ...lines,
  ].join('\n');
}
