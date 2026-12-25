/**
 * Bandori-specific prompt builders for the staged AI harness.
 *
 * Every number in this file comes from the 26-episode official GBP corpus
 * (`docs/research/05-bandori-official-story-grammar.md` §3–§5): CN avg 18.4 /
 * JP avg 23.4 chars per line, max 2 `\n` (0 / 2,775 lines have 3+), `nnf*`
 * overtaking `nf*` in Season 3 / MyGO!!!!!, 50.3% duo `(3,7)` vs 43.4% solo
 * `(4,)` staging, and the additive smooth-camera layer with explicit `0`
 * hard-cut preservation.
 *
 * The Voice Bible tables (`VOICE_PRONOUN_RULES`, `VOICE_HONORIFIC_RULES`,
 * `BAND_TONE_NOTES`) are also the single source of truth for the
 * `VOICE_PRONOUN_JP` / `VOICE_HONORIFICS` linter rules.
 */
import { getBandProfile } from '../../common/bandori/bands.js';
import { getCharacterProfile, type CharacterProfile } from '../../common/bandori/characters.js';
import { CAMERA_DURATIONS } from '../../common/storySchema.js';
import type { LlmMessage } from './llmClient.js';
import type { RagExemplar, StagedPlan } from './staged.js';

export type StoryLanguage = 'cn' | 'jp' | 'en';

// ---------------------------------------------------------------------------
// Measured official corpus targets
// ---------------------------------------------------------------------------

/** Real-game pacing stats (26 official episodes, 1,510 JP / 1,265 CN lines). */
export const OFFICIAL_PACING = {
  talkLinesPerEpisode: { min: 43, p50: 58, avg: 58.1, p90: 71, max: 75 },
  jp: { avg: 23.4, p50: 21, p75: 33, p90: 45, p95: 52, max: 79 },
  cn: { avg: 18.4, p50: 16, p75: 26, p90: 36, p95: 42, max: 77 },
  /** CN is 21% shorter than JP. */
  cnJpRatio: 0.79,
  newlines: { zero: 0.536, one: 0.368, two: 0.096, threePlus: 0 },
  maxNewlines: 2,
  ellipsisLineRatio: 0.477,
  pureSilenceRatio: 0.056,
  closeWindowRatio: 0.062,
  bgChangesPerEpisode: 2.15,
  telopsPerEpisode: 2.12,
  bgmChangesPerEpisode: 2.0,
  sePerEpisode: 2.27,
  waitsPerEpisode: 4.5,
  /** Formation share: duo (3,7) 50.3%, solo (4) 43.4%, trio 0.07%, 4+ 0%. */
  duoShare: 0.503,
  soloShare: 0.434,
  trioShare: 0.0007,
  ensembleShare: 0,
  speakerVisibleShare: 0.99,
  backToBackMotionRepeat: 0.039,
  /** Non-`default` expressionName share: classic 0%, S3/MyGO 13.6%. */
  modernExpressionOverrideShare: 0.136,
  /** `nnf*` share of motions: classic 0%, modern S3/MyGO 13.6%+. */
  nnfModernShare: 0.136,
} as const;

/** Hard/soft line-length thresholds shared by prompts and the linter. */
export const LINE_LIMITS = {
  cnWarn: 42,
  cnError: 65,
  jpWarn: 52,
  jpError: 75,
  /** Rana (38) / Mutsumi (338) brevity: `WARN` above these. */
  cnShortWarn: 18,
  jpShortWarn: 22,
  /** Single visual row without a break: `WARN` above these. */
  cnRowWarn: 20,
  jpRowWarn: 26,
  maxNewlines: 2,
} as const;

/** Character ids that speak in clipped, minimal lines (Rana / Mutsumi). */
export const TERSE_CHARACTER_IDS: readonly number[] = [38, 338];

/** Default on-stage cap: GBP renders 1–2 actors 94% of the time. */
export const DEFAULT_MAX_ON_STAGE = 3;

/** Smooth camera transition defaults (NotesTheater-calibrated, 16:9). */
export const SMOOTH_CAMERA_DEFAULTS: Readonly<Record<string, number>> = {
  FOCUS_MOVE: CAMERA_DURATIONS.FOCUS_MOVE,
  FOCUS_PUSH: CAMERA_DURATIONS.FOCUS_PUSH,
  FOCUS_RETURN: CAMERA_DURATIONS.FOCUS_RETURN,
  FOCUS_PAN: CAMERA_DURATIONS.FOCUS_PAN,
  FOCUS_CLOSE_PAN: CAMERA_DURATIONS.FOCUS_CLOSE_PAN,
  TRACK_DEFAULT: CAMERA_DURATIONS.TRACK_DEFAULT,
  DOLLY_DEFAULT: CAMERA_DURATIONS.DOLLY_DEFAULT,
  SHAKE_DEFAULT: CAMERA_DURATIONS.SHAKE_DEFAULT,
};

// ---------------------------------------------------------------------------
// Voice Bible — pronouns (doc 05 §4, also used by VOICE_PRONOUN_JP)
// ---------------------------------------------------------------------------

export interface PronounRule {
  readonly characterId: number;
  readonly label: string;
  /** Tokens that prove the canonical pronoun is in use. */
  readonly required: readonly string[];
  /** Tokens that drift when `required` is absent from the line. */
  readonly forbidden: readonly string[];
  /** Casual line endings that break the character's register. */
  readonly forbiddenEndings?: readonly string[];
  readonly note: string;
}

/**
 * JP pronoun / register constraints.
 *
 * Almost everyone uses `私` — only the documented exceptions are listed here.
 * Sakiko (`341`) speaks `わたくし` in audio while official GBP subtitles write
 * kanji `私`, so kanji `私` is explicitly ALLOWED (only hiragana `わたし` drifts).
 */
export const VOICE_PRONOUN_RULES: readonly PronounRule[] = [
  {
    characterId: 35,
    label: 'CHU² (35)',
    required: ['ワタシ'],
    forbidden: ['あたし', '僕', 'わたし'],
    note: 'CHU² uses katakana ワタシ (never あたし / 僕) and code-switches English.',
  },
  {
    characterId: 19,
    label: 'Maya (19)',
    required: ['ジブン'],
    forbidden: ['あたし', '私', 'わたし', '僕'],
    note: 'Maya uses katakana ジブン.',
  },
  {
    characterId: 23,
    label: 'Lisa (23)',
    required: ['アタシ'],
    forbidden: ['あたし', 'わたし', '私'],
    note: 'Lisa uses katakana アタシ.',
  },
  {
    characterId: 24,
    label: 'Ako (24)',
    required: ['あこ'],
    forbidden: ['私', 'わたし', 'あたし'],
    note: 'Ako refers to herself in the third person (あこ).',
  },
  {
    characterId: 13,
    label: 'Hagumi (13)',
    required: ['はぐみ'],
    forbidden: ['私', 'わたし', 'あたし'],
    note: 'Hagumi refers to herself in the third person (はぐみ).',
  },
  {
    characterId: 341,
    label: 'Sakiko (341)',
    required: ['私'],
    forbidden: ['わたし'],
    forbiddenEndings: ['だよ', 'じゃん', 'だね', 'だろ'],
    note: 'Spoken わたくし; official GBP subtitles write kanji 私 (allowed). Endings ですわ / ますの / でしょう？ / ちょうだい.',
  },
  {
    characterId: 7,
    label: 'Moca (7)',
    required: ['あたし'],
    forbidden: ['わたし'],
    note: 'Moca uses あたし and drawls 〜っしょー / 〜～.',
  },
  {
    characterId: 11,
    label: 'Kokoro (11)',
    required: ['あたし'],
    forbidden: ['わたし'],
    note: 'Kokoro uses あたし and 〜かしらっ.',
  },
  {
    characterId: 17,
    label: 'Hina (17)',
    required: ['あたし'],
    forbidden: ['わたし'],
    note: 'Hina uses あたし and 〜だよねー / 〜じゃん.',
  },
  {
    characterId: 340,
    label: 'Nyamu (340)',
    required: ['あたし'],
    forbidden: ['わたし'],
    note: 'Nyamu uses あたし / にゃむち.',
  },
];

// ---------------------------------------------------------------------------
// Voice Bible — honorifics (also used by VOICE_HONORIFICS)
// ---------------------------------------------------------------------------

export interface HonorificRule {
  readonly speakerId: number;
  readonly targetId: number;
  /** Correct call-names for this speaker → target pair. */
  readonly allowed: readonly string[];
  /** Drifted call-names (flagged only when no `allowed` form is present). */
  readonly drifted: readonly string[];
  readonly note: string;
}

export const VOICE_HONORIFIC_RULES: readonly HonorificRule[] = [
  {
    speakerId: 7,
    targetId: 8,
    allowed: ['ひーちゃん'],
    drifted: ['ひまり', 'ひまりちゃん'],
    note: 'Moca calls Himari ひーちゃん.',
  },
  {
    speakerId: 13,
    targetId: 11,
    allowed: ['こころん'],
    drifted: ['こころ', 'こころちゃん'],
    note: 'Hagumi calls Kokoro こころん.',
  },
  {
    speakerId: 13,
    targetId: 12,
    allowed: ['かーくん'],
    drifted: ['薫', 'かおる', '薫さん'],
    note: 'Hagumi calls Kaoru かーくん.',
  },
  {
    speakerId: 13,
    targetId: 15,
    allowed: ['みーくん'],
    drifted: ['美咲', 'みさき', '美咲さん'],
    note: 'Hagumi calls Misaki みーくん.',
  },
  {
    speakerId: 34,
    targetId: 35,
    allowed: ['チュチュ様'],
    drifted: ['チュチュ', 'チュチュさん', 'ちゆ'],
    note: 'PAREO calls CHU² チュチュ様.',
  },
  {
    speakerId: 337,
    targetId: 341,
    allowed: ['さきちゃん'],
    drifted: ['祥子', '祥子さん', 'さきこ'],
    note: 'Uika calls Sakiko さきちゃん.',
  },
  {
    speakerId: 37,
    targetId: 36,
    allowed: ['ともりん'],
    drifted: ['燈', '灯', '燈ちゃん', 'ともり'],
    note: 'Anon calls Tomori ともりん.',
  },
  {
    speakerId: 30,
    targetId: 26,
    allowed: ['倉田さん'],
    drifted: ['ましろ', 'ましろちゃん'],
    note: 'Rui uses surname + さん (倉田さん).',
  },
  {
    speakerId: 30,
    targetId: 27,
    allowed: ['桐ヶ谷さん'],
    drifted: ['透子', '透子ちゃん'],
    note: 'Rui uses surname + さん (桐ヶ谷さん).',
  },
  {
    speakerId: 30,
    targetId: 28,
    allowed: ['広町さん'],
    drifted: ['七深', '七深ちゃん'],
    note: 'Rui uses surname + さん (広町さん).',
  },
  {
    speakerId: 30,
    targetId: 29,
    allowed: ['二葉さん'],
    drifted: ['つくし', 'つくしちゃん'],
    note: 'Rui uses surname + さん (二葉さん).',
  },
  {
    speakerId: 32,
    targetId: 1,
    allowed: ['ポピパさん'],
    drifted: ['ポピパ', 'Poppin'],
    note: 'Rokka calls Poppin’Party ポピパさん (Gifu dialect: でら / 〜ってまった).',
  },
];

// ---------------------------------------------------------------------------
// Voice Bible — band tone
// ---------------------------------------------------------------------------

/** Writing guidance per band (derived from `BAND_PROFILES[].theme`). */
export const BAND_TONE_NOTES: Readonly<Record<number, string>> = {
  1: 'Poppin’Party — warm, starry-eyed, impulsive; Kasumi bursts with 〜っ！！; classic episodes average ~33 JP chars/line.',
  2: 'Afterglow — childhood-friend banter, unpretentious teasing, 「いつも通り」; Moca drawls, Ran is terse.',
  3: 'Hello, Happy World! — theatrical chaos, long poetic Kaoru speeches, Kokoro whimsy, Misaki the exhausted straight-man.',
  4: 'Pastel＊Palettes — earnest idol-industry contrast; polite です/ます, flustered exclamations, ブシドー！',
  5: 'Roselia — stoic gothic devotion; clipped formal-cool lines, 〜わ / 〜の, no wasted words.',
  18: 'RAISE A SUILEN — pro ambition and sharp contrasts; CHU² code-switches English (Sweet / Perfect / No, thank you.).',
  21: 'Morfonica — Tsukinomori elegance, insecurity and growth; poetic inner monologues (`lipSyncMode: 2`).',
  45: 'MyGO!!!!! — raw emotional friction, silence and brevity; lines run ~35% shorter, heavy `……`, `nnf*` overtakes `nf*`.',
  46: 'Ave Mujica — masked gothic aristocracy, psychological tension; Sakiko ですわ / ますの, Mutsumi economy of words.',
};

// ---------------------------------------------------------------------------
// Voice Bible text rendering
// ---------------------------------------------------------------------------

const VOICE_BIBLE_PRINCIPLES: readonly string[] = [
  'Almost every GBP character uses 私 (わたし) as the default first-person pronoun — never invent artificial quirks.',
  'Sakiko Togawa (341) speaks わたくし in audio but official GBP subtitles write kanji 私 — kanji 私 is ALLOWED for her.',
  'Documented exceptions only: CHU² (35) ワタシ, Maya (19) ジブン, Lisa (23) アタシ, Ako (24) あこ, Hagumi (13) はぐみ, Moca (7) / Kokoro (11) / Hina (17) / Nyamu (340) あたし.',
  'Honorifics follow the official Voice Bible (ひーちゃん, こころん, チュチュ様, さきちゃん, ともりん …) — never blanket-add さん.',
  'MyGO!!!!! / Ave Mujica speak short and hesitant; Roselia is clipped and formal; HHW / Kaoru speak long and theatrical.',
  'Inner monologues are wrapped in full-width （…） and use lipSyncMode 2 (voice plays, mouth stays closed).',
];

function describeCharacter(profile: CharacterProfile): string {
  const band = getBandProfile(profile.bandId);
  const honorifics = profile.honorifics
    .map(
      (note) => `${note.targetId}→${note.form}${note.note === undefined ? '' : ` (${note.note})`}`,
    )
    .join(', ');
  const parts = [
    `- ${profile.name.cn} / ${profile.name.jp} (${profile.id} · ${band?.name.en ?? profile.bandId})`,
    `一人称: ${profile.firstPerson}${profile.firstPersonAlt === undefined ? '' : ` / ${profile.firstPersonAlt}`}`,
    `口調: ${profile.speakingStyle}`,
    profile.catchphrases.length > 0 ? `口癖: ${profile.catchphrases.join(' / ')}` : '',
    honorifics !== '' ? `呼び方: ${honorifics}` : '',
    `例: ${profile.voiceSample}`,
  ].filter((part) => part !== '');
  return parts.join(' · ');
}

/** Render the Voice Bible block for a cast (all 45 characters when omitted). */
export function buildVoiceBible(characterIds?: readonly number[]): string {
  const lines: string[] = ['## Bandori Voice Bible (official GBP corpus)'];
  lines.push(...VOICE_BIBLE_PRINCIPLES.map((principle) => `- ${principle}`));

  const ids = characterIds !== undefined && characterIds.length > 0 ? characterIds : undefined;
  const profiles: CharacterProfile[] = [];
  if (ids !== undefined) {
    for (const id of ids) {
      const profile = getCharacterProfile(id);
      if (profile !== undefined) profiles.push(profile);
    }
  } else {
    for (const id of [...Array(40).keys()].map((i) => i + 1).concat([337, 338, 339, 340, 341])) {
      const profile = getCharacterProfile(id);
      if (profile !== undefined) profiles.push(profile);
    }
  }

  if (profiles.length > 0) {
    lines.push('', '### Cast voice cards');
    for (const profile of profiles) lines.push(describeCharacter(profile));
  }

  const bandIds = [...new Set(profiles.map((profile) => profile.bandId))];
  if (bandIds.length > 0) {
    lines.push('', '### Band tone');
    for (const bandId of bandIds) {
      const tone = BAND_TONE_NOTES[bandId];
      if (tone !== undefined) lines.push(`- ${tone}`);
    }
  }

  const pronounRules = VOICE_PRONOUN_RULES.filter(
    (rule) => ids === undefined || ids.includes(rule.characterId),
  );
  if (pronounRules.length > 0) {
    lines.push('', '### JP pronoun locks');
    for (const rule of pronounRules) {
      const ending =
        rule.forbiddenEndings === undefined
          ? ''
          : ` · endings: ${rule.forbiddenEndings.join(' / ')}`;
      lines.push(`- ${rule.label}: ${rule.note}${ending}`);
    }
  }

  const honorificRules = VOICE_HONORIFIC_RULES.filter(
    (rule) => ids === undefined || ids.includes(rule.speakerId),
  );
  if (honorificRules.length > 0) {
    lines.push('', '### Call-name locks');
    for (const rule of honorificRules) {
      lines.push(
        `- ${rule.speakerId} → ${rule.targetId}: ${rule.allowed.join(' / ')} (never ${rule.drifted.join(' / ')})`,
      );
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Shared prompt blocks
// ---------------------------------------------------------------------------

/** Pacing / formatting rules derived from the corpus (CN + JP). */
export function buildPacingRules(language: StoryLanguage): string {
  const jp = OFFICIAL_PACING.jp;
  const cn = OFFICIAL_PACING.cn;
  return [
    '## Official GBP pacing (measured, do not drift)',
    `- Line length: CN avg ${cn.avg} chars (p90 ${cn.p90}, p95 ${cn.p95}); JP avg ${jp.avg} chars (p90 ${jp.p90}, p95 ${jp.p95}). CN is ${Math.round(OFFICIAL_PACING.cnJpRatio * 100)}% of JP.`,
    `- Hard newline cap: at most ${OFFICIAL_PACING.maxNewlines} \\n per line (3 visual rows). 0 / 2,775 official lines ever had 3+.`,
    `- Break a single visual row at ${LINE_LIMITS.cnRowWarn} CN / ${LINE_LIMITS.jpRowWarn} JP chars using 。！？……，、.`,
    `- WARN thresholds: >${LINE_LIMITS.cnWarn} CN chars or >${LINE_LIMITS.jpWarn} JP chars; ERROR above ${LINE_LIMITS.cnError} / ${LINE_LIMITS.jpError}.`,
    `- Rana (38) and Mutsumi (338) are terser: keep them under ${LINE_LIMITS.cnShortWarn} CN / ${LINE_LIMITS.jpShortWarn} JP chars unless climactic.`,
    `- Rhythm: ${Math.round(OFFICIAL_PACING.ellipsisLineRatio * 100)}% of lines carry ……, ${Math.round(OFFICIAL_PACING.pureSilenceRatio * 100)}% are pure silence (…………), ${Math.round(OFFICIAL_PACING.closeWindowRatio * 100)}% close the window (closeWindow: true).`,
    `- Episode shape: ${OFFICIAL_PACING.talkLinesPerEpisode.avg} talk lines (p50 ${OFFICIAL_PACING.talkLinesPerEpisode.p50}, p90 ${OFFICIAL_PACING.talkLinesPerEpisode.p90}), ~${OFFICIAL_PACING.bgChangesPerEpisode} BG swaps, ~${OFFICIAL_PACING.telopsPerEpisode} telops, ~${OFFICIAL_PACING.bgmChangesPerEpisode} BGM changes (incl. 00_Muon), ~${OFFICIAL_PACING.waitsPerEpisode} wait beats.`,
    `- Staging: duo (3,7) ${Math.round(OFFICIAL_PACING.duoShare * 100)}%, solo (4) ${Math.round(OFFICIAL_PACING.soloShare * 100)}%, trio (3,4,7) ${OFFICIAL_PACING.trioShare}%, 4+ ${OFFICIAL_PACING.ensembleShare}%. Speakers are onstage ${Math.round(OFFICIAL_PACING.speakerVisibleShare * 100)}% of the time.`,
    `- Language: ${language.toUpperCase()} dialogue only; keep full-width punctuation for CN/JP.`,
  ].join('\n');
}

/** Motion / expression guidance (era-aware `nnf*` preference). */
export function buildMotionRules(era: string): string {
  const modern = era !== 'classic';
  return [
    '## Motion & expression rules',
    modern
      ? '- Season 3 / MyGO!!!!! / Ave Mujica: prefer `nnf01`–`nnf05` over `nf01`–`nf05` for subdued or tense beats (nnf* literally overtakes nf* in MyGO!!!!!).'
      : '- Classic 2017 era: `nnf*` never appears — use `nf01`–`nf05`, `smile01`–`smile03`, `surprised01`, `serious01`, `sad01`.',
    '- `expressionName: "default"` is expected (81.1% of official GBP entries; expressions are baked into the `.mtn` clip).',
    '- Only use motion / expression names from the per-character allowed list provided — never invent clip names.',
    '- Never repeat the same motionName on two consecutive lines by the same speaker (official back-to-back repeat rate 3.90%).',
    '- Mid-line motion swaps must land before the voice ends: `delaySec < estimatedVoiceSec - 0.5`.',
    '- Unvoiced narration / NPC lines use `lipSyncMode: 0`; `（…）` inner monologue MUST use `lipSyncMode: 2`.',
  ].join('\n');
}

/** Smooth camera defaults + explicit `0` hard-cut semantics. */
export function buildCameraRules(): string {
  const defaults = Object.entries(SMOOTH_CAMERA_DEFAULTS)
    .map(([name, seconds]) => `${name} ${seconds}s`)
    .join(', ');
  return [
    '## Additive camera layer (BandoriTheater extension)',
    `- Smooth defaults: ${defaults}.`,
    '- `durationSec: undefined` means "use the smooth default above".',
    '- `durationSec: 0` is an explicit HARD CUT and must be preserved verbatim — never substitute a smooth default for it.',
    '- Keep camera restrained: at most one camera beat every 3–4 say beats; never pan away from an off-frame speaker.',
    '- Prefer FOCUS_PUSH on a solo line, FOCUS_PAN on a duo line, FOCUS_RETURN when the scene widens.',
  ].join('\n');
}

/** BGM / BG / silence pacing rules. */
export function buildScenePacingRules(): string {
  return [
    '## Scene, BGM and silence',
    '- Every scene needs an explicit `bgId` from the locked list and an optional `telop` (location/time banner).',
    '- Use `00_Muon` (silence) for the dramatic drop before the climax; average ~2 BGM changes per episode.',
    '- Never leave more than 45 talk lines on one background without a beat break or BG swap.',
    '- Include at least one `wait` beat and one `closeWindow: true` beat in a full episode.',
    '- Duo reaction lines (`speakerId: 900000`) carry simultaneous motions for both actors; 3–4 person chorus lines use `speakerId: 0`.',
  ].join('\n');
}

/** JSON output contract reminder. */
export function buildJsonContract(): string {
  return [
    '## Output contract',
    '- Reply with ONE JSON object and nothing else (no markdown fences, no commentary).',
    '- Use the exact keys requested by the stage; omit optional keys instead of guessing.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Stage 1 — Planner / outline (isolated from raw asset lists)
// ---------------------------------------------------------------------------

export interface PlannerPromptInput {
  readonly prompt: string;
  readonly language: StoryLanguage;
  readonly bandIds: readonly number[];
  readonly castIds: readonly number[];
  readonly era: string;
  readonly targetDurationSec?: number;
  readonly targetLineCount: number;
  readonly maxOnStage: number;
  readonly moodHint?: string;
}

/** Estimated talk lines for a requested video length (~3.5 s per say beat). */
export function estimateLineCountForDuration(targetDurationSec: number): number {
  if (!Number.isFinite(targetDurationSec) || targetDurationSec <= 0) {
    return OFFICIAL_PACING.talkLinesPerEpisode.p50;
  }
  return Math.min(
    OFFICIAL_PACING.talkLinesPerEpisode.max,
    Math.max(12, Math.round(targetDurationSec / 3.5)),
  );
}

/**
 * Stage 1 system + user messages.
 *
 * Deliberately isolated from raw asset lists (no bgIds, no motion names, no
 * bgm ids): the planner only decides story shape — the deterministic resolver
 * in Stage 2 fills every id afterwards.
 */
export function buildPlannerMessages(input: PlannerPromptInput): LlmMessage[] {
  const bandNames = input.bandIds
    .map((bandId) => getBandProfile(bandId)?.name.en ?? `band ${bandId}`)
    .join(', ');
  const castLines = input.castIds
    .map((characterId) => {
      const profile = getCharacterProfile(characterId);
      if (profile === undefined) return `- ${characterId}`;
      return `- ${profile.id} ${profile.name.cn} / ${profile.name.jp} — ${profile.speakingStyle}`;
    })
    .join('\n');

  const system = [
    'You are the outline planner for a BanG Dream! Girls Band Party! (GBP) story video generator.',
    'You decide episode shape only: title, 1–3 scenes, mood arc, beat list and cast. You NEVER output asset ids.',
    '',
    buildPacingRules(input.language),
    '',
    buildJsonContract(),
    '',
    '## Planner JSON schema',
    JSON.stringify(
      {
        title: 'string',
        logline: 'string',
        moodArc: ['string'],
        castIds: [input.castIds[0] ?? 1],
        scenes: [
          {
            title: 'string',
            mood: 'tense | melancholy | everyday | comedy | live | inspirational',
            locationHint: 'string (plain text, no id)',
            beats: ['opening telop', 'banter', 'dramatic pause', 'climax', 'closing beat'],
            lineBudget: 20,
            characterIds: [input.castIds[0] ?? 1],
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');

  const user = [
    `User request: ${input.prompt}`,
    '',
    `Language: ${input.language}`,
    `Era: ${input.era}`,
    `Bands: ${bandNames === '' ? '(unspecified)' : bandNames}`,
    `Target talk lines: ${input.targetLineCount}${
      input.targetDurationSec === undefined
        ? ''
        : ` (~${Math.round(input.targetDurationSec)}s video)`
    }`,
    `Max characters on stage at once: ${input.maxOnStage}`,
    input.moodHint === undefined ? '' : `Mood hint: ${input.moodHint}`,
    '',
    'Cast:',
    castLines === '' ? '(planner picks from the requested bands)' : castLines,
    '',
    'Plan 1–3 scenes that fit the requested length. Include an opening telop beat, one dramatic silence (00_Muon) beat before the climax, and a closing beat.',
  ]
    .filter((line, index, all) => line !== '' || all[index - 1] !== '')
    .join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ---------------------------------------------------------------------------
// Stage 3 — Directed script writer (plan + locked assets + RAG exemplars)
// ---------------------------------------------------------------------------

export interface ScriptPromptInput {
  readonly prompt: string;
  readonly language: StoryLanguage;
  readonly plan: StagedPlan;
  readonly exemplars: readonly RagExemplar[];
  readonly allowedMotions: Readonly<Record<number, readonly string[]>>;
  readonly allowedExpressions: Readonly<Record<number, readonly string[]>>;
  readonly backgroundIds: readonly string[];
  readonly bgmIds: readonly string[];
  readonly voiceBible?: string;
}

function renderExemplars(exemplars: readonly RagExemplar[]): string {
  if (exemplars.length === 0) return '(no corpus exemplars available)';
  return exemplars
    .map(
      (exemplar, index) =>
        `### Exemplar ${index + 1} (${exemplar.kind}, score ${exemplar.score.toFixed(2)})\n${exemplar.text}`,
    )
    .join('\n\n');
}

function renderAllowedAssets(input: ScriptPromptInput): string {
  const lines: string[] = ['## Locked assets (use ONLY these)'];
  lines.push(`- Backgrounds: ${input.backgroundIds.join(', ') || '(none)'}`);
  lines.push(`- BGM: ${input.bgmIds.join(', ') || '(none)'} (plus 00_Muon silence)`);
  for (const member of input.plan.cast) {
    const motions = input.allowedMotions[member.characterId] ?? [];
    const expressions = input.allowedExpressions[member.characterId] ?? [];
    lines.push(
      `- ${member.characterId} ${member.displayName} · costume ${member.costumeType} · slot ${member.slot}\n` +
        `  motions: ${motions.join(', ') || '(idle01 only)'}\n` +
        `  expressions: ${expressions.join(', ') || 'default'}`,
    );
  }
  return lines.join('\n');
}

/** Stage 3 system + user messages (directed script with RAG exemplars). */
export function buildScriptMessages(input: ScriptPromptInput): LlmMessage[] {
  const planJson = JSON.stringify(
    {
      title: input.plan.title,
      language: input.plan.language,
      era: input.plan.era,
      bandIds: input.plan.bandIds,
      allowEnsembleWide: input.plan.allowEnsembleWide,
      noBgm: input.plan.noBgm,
      targetLineCount: input.plan.targetLineCount,
      cast: input.plan.cast,
      scenes: input.plan.scenes,
      locks: input.plan.locks,
    },
    null,
    2,
  );

  const system = [
    'You are a BanG Dream! Girls Band Party! scenario writer and director.',
    'You write the final StoryScript beats for one episode, following the locked plan and locked asset lists exactly.',
    '',
    buildPacingRules(input.language),
    '',
    buildMotionRules(input.plan.era),
    '',
    buildCameraRules(),
    '',
    buildScenePacingRules(),
    '',
    input.voiceBible ?? buildVoiceBible(input.plan.cast.map((member) => member.characterId)),
    '',
    '## Beat JSON schema (StoryScript IR)',
    JSON.stringify(
      {
        scenes: [
          {
            bgId: input.backgroundIds[0] ?? 'bg00001',
            telop: 'optional location banner',
            bgm: input.bgmIds[0] ?? '00_Muon',
            beats: [
              {
                kind: 'say',
                speakerId: 36,
                displayName: '灯',
                body: '……',
                lipSyncMode: 1,
                motions: [{ characterId: 36, motionName: 'nnf03', expressionName: 'default' }],
                closeWindow: false,
              },
              { kind: 'wait', durationSec: 0.8 },
              {
                kind: 'camera',
                command: 'Focus',
                targetCharacterId: 36,
                distance: 4,
                durationSec: 0.35,
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
    '',
    buildJsonContract(),
  ].join('\n');

  const user = [
    `User request: ${input.prompt}`,
    '',
    '## Locked plan (do not change cast, costumes, scenes or locks)',
    planJson,
    '',
    renderAllowedAssets(input),
    '',
    '## Official corpus exemplars (match this voice, rhythm and directing grammar)',
    renderExemplars(input.exemplars),
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ---------------------------------------------------------------------------
// Stage 5 — Targeted repair prompt
// ---------------------------------------------------------------------------

export interface RepairPromptInput {
  readonly prompt: string;
  readonly language: StoryLanguage;
  readonly plan: StagedPlan;
  readonly beats: readonly unknown[];
  readonly diagnostics: readonly {
    ruleId: string;
    severity: string;
    beatId?: string;
    message: string;
    hint?: string;
  }[];
}

/** Repair prompt: only ERROR-flagged beats are re-written. */
export function buildRepairMessages(input: RepairPromptInput): LlmMessage[] {
  const system = [
    'You repair a BanG Dream! Girls Band Party! StoryScript that failed the BandoriOfficialLinter.',
    'Return the corrected beats array as ONE JSON object `{ "beats": [...] }`.',
    'Only touch the beats named in the diagnostics; keep every other beat verbatim (same ids, same order).',
    '',
    buildPacingRules(input.language),
    '',
    buildMotionRules(input.plan.era),
    '',
    buildCameraRules(),
    '',
    buildVoiceBible(input.plan.cast.map((member) => member.characterId)),
    '',
    buildJsonContract(),
  ].join('\n');

  const user = [
    `Original request: ${input.prompt}`,
    '',
    '## Diagnostics (ERROR only)',
    ...input.diagnostics.map(
      (diagnostic) =>
        `- [${diagnostic.ruleId}] ${diagnostic.beatId ?? '(story)'}: ${diagnostic.message}${
          diagnostic.hint === undefined ? '' : ` → ${diagnostic.hint}`
        }`,
    ),
    '',
    '## Current beats',
    JSON.stringify(input.beats, null, 2),
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
