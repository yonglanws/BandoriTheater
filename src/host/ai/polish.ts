/**
 * Post-draft AI quality passes for BandoriTheater:
 *
 * 1. `polishBandoriDialogue` — independent `dialogue-polish` pass that sharpens
 *    subtext, rhythm, silences, and character voice while preserving exact line
 *    IDs, speakers, monologues, and user-quoted lines.
 * 2. `directBandoriVoices` — independent `voice-direction` pass that attaches
 *    concise emotional delivery captions (`voice.ttsCaption`) for Irodori /
 *    GPT-SoVITS synthesis without touching `lipSyncMode: 2` closed-mouth rules.
 * 3. `reviewBandoriStory` — independent `director-review` pass that audits
 *    Live2D motions, expressions, SE/BGM pacing, and dramatic pauses, applying
 *    surgical validated patches (strictly forbidding `camera` beats and >2
 *    simultaneous onstage actors).
 */
import type { StoryBeat, StoryScript } from '../../common/storySchema.js';
import {
  estimateVoiceDurationSec,
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
import { formatCurveVerifiedExpressions, loadCostumeLive2dSemantics } from './live2dSemantics.js';
import type { LlmClient, LlmMessage } from './llmClient.js';
import { actingPersonaPrompt, dialoguePersonaPrompt, type PersonaEntry } from './personas.js';
import { LINE_LIMITS, TERSE_CHARACTER_IDS, type StoryLanguage } from './prompts.js';
import { inferEmotionFromBeat, sanitizeTtsCaption } from './ttsText.js';
import {
  DEFAULT_V5_CLARITY_STYLE_CAPTION,
  isIrodoriV5,
  V5_MF_VOICE_DIRECTION_RULES,
} from '../tts/irodoriV5.js';

export interface PolishDialogueLine {
  readonly id: string;
  readonly sceneId: string;
  readonly speakerId: number;
  readonly displayName: string;
  readonly text: string;
  readonly monologue: boolean;
  readonly reaction: boolean;
}

export interface PolishDialogueOptions {
  readonly dialogue: readonly PolishDialogueLine[];
  readonly language: StoryLanguage;
  readonly era: string;
  readonly castIds: readonly number[];
  readonly quotedLines?: readonly string[];
  readonly contextText?: string;
  readonly personas?: readonly PersonaEntry[];
  readonly llm: LlmClient;
  readonly signal?: AbortSignal;
}

export interface PolishDialogueResult {
  readonly dialogue: readonly PolishDialogueLine[];
  readonly changedCount: number;
  readonly model: string;
  readonly durationMs: number;
}

const WRAPPED_MONOLOGUE_RE = /^[（(].+[）)]$/s;

export async function polishBandoriDialogue(
  options: PolishDialogueOptions,
): Promise<PolishDialogueResult> {
  const startedAt = Date.now();
  if (options.dialogue.length === 0) {
    return { dialogue: options.dialogue, changedCount: 0, model: 'skipped', durationMs: 0 };
  }

  const personaBlock =
    options.personas !== undefined && options.personas.length > 0
      ? dialoguePersonaPrompt(options.personas, options.castIds, {
          era: options.era,
          contextText: options.contextText,
          maxCharsPerChar: 1400,
        })
      : '';

  const system = [
    'You are the senior dialogue editor for BanG Dream! Girls Band Party!.',
    'Polish the supplied dialogue lines for natural spoken rhythm, subtext, and unmistakable character voice.',
    'STRICT RULES:',
    '- Return ONE JSON object: `{ "lines": [{ "id": "l1", "text": "..." }, ...] }`.',
    '- Keep every line id intact and do NOT add, drop, or reorder speakers.',
    `- Keep CN avg 16–22 chars (soft ≤${LINE_LIMITS.cnWarn}, hard ≤${LINE_LIMITS.cnError}, max 2 line breaks); keep terse speakers (${TERSE_CHARACTER_IDS.join('/')}) clipped (≤${LINE_LIMITS.cnShortWarn} chars).`,
    '- Remove AI clichés / therapy-speak ("这一刻终于明白了", "我们都会越来越好", "心里暖暖的", "不是……而是……").',
    '- Check prop, time-of-day, and call-name continuity across lines (e.g., never switch pencil → ink or afternoon → midnight mid-scene; keep Anon calling Tomori 小灯/灯酱 in CN instead of bare 灯).',
    '- Preserve full-width parentheses `（……）` on inner monologues and keep requested verbatim quotes untouched.',
    options.quotedLines && options.quotedLines.length > 0
      ? `MUST KEEP VERBATIM: ${options.quotedLines.join(' | ')}`
      : '',
    personaBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const compactSheet = options.dialogue
    .map(
      (line) =>
        `${line.id} ${line.displayName}(${line.speakerId})${line.monologue ? ' [独白]' : ''}: ${line.text}`,
    )
    .join('\n');

  const messages: LlmMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: `Language: ${options.language}\n\n${compactSheet}` },
  ];

  const { data, response } = await options.llm.completeJson<{
    lines?: { id?: unknown; text?: unknown }[];
  }>({
    messages,
    stage: 'dialogue-polish',
    temperature: 0.45,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const patchMap = new Map<string, string>();
  if (Array.isArray(data?.lines)) {
    for (const row of data.lines) {
      if (typeof row?.id === 'string' && typeof row?.text === 'string' && row.text.trim() !== '') {
        patchMap.set(row.id.trim(), row.text.trim());
      }
    }
  }

  const requiredQuotes = (options.quotedLines ?? []).map((q) => q.trim()).filter((q) => q !== '');
  let changedCount = 0;
  const nextDialogue = options.dialogue.map((line) => {
    const updated = patchMap.get(line.id);
    if (updated === undefined || updated === line.text) return line;
    // Never change spoken ↔ parenthetical inner-monologue status in either direction.
    const wasMonologue = line.monologue || WRAPPED_MONOLOGUE_RE.test(line.text.trim());
    if (wasMonologue !== WRAPPED_MONOLOGUE_RE.test(updated)) return line;
    // Enforce verbatim quotes deterministically whenever the line carries one.
    if (requiredQuotes.some((q) => line.text.includes(q) && !updated.includes(q))) return line;
    changedCount += 1;
    return { ...line, text: updated };
  });

  return {
    dialogue: nextDialogue,
    changedCount,
    model: response.model,
    durationMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// Voice Direction (`voice-direction`)
// ---------------------------------------------------------------------------

export interface VoiceDirectionOptions {
  readonly story: StoryScript;
  readonly personas?: readonly PersonaEntry[];
  readonly contextText?: string;
  readonly llm: LlmClient;
  readonly signal?: AbortSignal;
  readonly ttsVariant?: string;
}

export interface VoiceDirectionResult {
  readonly story: StoryScript;
  readonly directedCount: number;
  readonly model: string;
  readonly durationMs: number;
}

export async function directBandoriVoices(
  options: VoiceDirectionOptions,
): Promise<VoiceDirectionResult> {
  const startedAt = Date.now();
  const sayBeats = options.story.beats.filter(
    (b): b is Extract<StoryBeat, { kind: 'say' }> => b.kind === 'say' && b.lipSyncMode !== 0,
  );
  if (sayBeats.length === 0) {
    return { story: options.story, directedCount: 0, model: 'skipped', durationMs: 0 };
  }

  const actingBlock =
    options.personas !== undefined && options.personas.length > 0
      ? actingPersonaPrompt(
          options.personas,
          options.story.appearCharacters.map((c) => c.characterId),
          {
            era: options.story.meta.era,
            contextText: options.contextText ?? options.story.meta.prompt,
          },
        )
      : '';

  const hasJpVoice = sayBeats.some((b) => /[\u3040-\u30ff]/.test(b.voice?.textOverride ?? ''));
  const v5 = isIrodoriV5(options.ttsVariant);
  const system = [
    'You are the voice recording director for BanG Dream! TTS synthesis.',
    ...(v5
      ? [
          V5_MF_VOICE_DIRECTION_RULES,
          'Every `ttsCaption` MUST be concise natural English for `style_caption` with clear articulation (never Japanese-only prosody or Chinese).',
        ]
      : [
          hasJpVoice
            ? 'For each `say` beat, return a concise JAPANESE prosody/delivery caption (2–3 short phrases, e.g. "少し早口で、明るく" / "落ち着いたトーンで、間を置いて", never age/gender/voice identity).'
            : 'For each `say` beat, return a concise JAPANESE prosody/delivery caption (2–3 short phrases with kana, e.g. "少し落ち着いて、柔らかく", never age/gender/voice identity).',
          'Every `ttsCaption` MUST be natural Japanese with kana (never Chinese or romaji-only).',
        ]),
    'Return ONE JSON object: `{ "directions": [{ "id": "beat_id", "ttsCaption": "..." }] }`.',
    'Skip beats that need no special note.',
    actingBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const sheet = sayBeats
    .slice(0, 120)
    .map(
      (b) =>
        `${b.id} ${b.displayName}(${b.speakerId})${b.lipSyncMode === 2 ? ' [独白]' : ''}: ${b.body.replace(/\n/g, ' / ')}`,
    )
    .join('\n');

  const { data, response } = await options.llm.completeJson<{
    directions?: { id?: unknown; ttsCaption?: unknown }[];
  }>({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: sheet },
    ],
    stage: 'voice-direction',
    temperature: 0.35,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const dirMap = new Map<string, string>();
  if (Array.isArray(data?.directions)) {
    for (const row of data.directions) {
      if (
        typeof row?.id === 'string' &&
        typeof row?.ttsCaption === 'string' &&
        row.ttsCaption.trim() !== ''
      ) {
        const id = row.id.trim();
        const targetBeat = sayBeats.find((b) => b.id === id);
        const emotion = targetBeat !== undefined ? inferEmotionFromBeat(targetBeat) : undefined;
        // Route v4 through JP caption hygiene; v5 style_caption is English.
        const compact = row.ttsCaption.replace(/\s+/g, ' ').trim();
        const cleaned = v5
          ? /^[\x20-\x7e]+$/.test(compact)
            ? compact.slice(0, 120)
            : DEFAULT_V5_CLARITY_STYLE_CAPTION
          : sanitizeTtsCaption(row.ttsCaption, emotion);
        if (cleaned !== '') dirMap.set(id, cleaned);
      }
    }
  }

  let directedCount = 0;
  const beats = options.story.beats.map((beat) => {
    if (beat.kind !== 'say') return beat;
    const caption = dirMap.get(beat.id);
    if (caption === undefined) return beat;
    directedCount += 1;
    return {
      ...beat,
      voice: {
        characterId: beat.voice?.characterId ?? beat.speakerId,
        voiceId: beat.voice?.voiceId ?? `${beat.speakerId}_${beat.id}`,
        volume: beat.voice?.volume ?? 1,
        ...(beat.voice?.textOverride === undefined
          ? {}
          : { textOverride: beat.voice.textOverride }),
        ...(beat.voice?.ttsSpeed === undefined ? {} : { ttsSpeed: beat.voice.ttsSpeed }),
        ...(beat.voice?.ttsSpecialScene === undefined
          ? {}
          : { ttsSpecialScene: beat.voice.ttsSpecialScene }),
        ...(beat.voice?.emotion === undefined ? {} : { emotion: beat.voice.emotion }),
        ttsCaption: caption,
      },
    };
  });

  return {
    story: directedCount > 0 ? { ...options.story, beats } : options.story,
    directedCount,
    model: response.model,
    durationMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// Director Review (`director-review`)
// ---------------------------------------------------------------------------

export interface DirectorPatchMotion {
  readonly characterId?: number;
  readonly motionName?: string;
  readonly expressionName?: string;
  readonly delaySec?: number;
}

export interface DirectorPatch {
  readonly id: string;
  readonly motionName?: string;
  readonly expressionName?: string;
  readonly motions?: readonly DirectorPatchMotion[];
  readonly closeWindow?: boolean;
  readonly characterId?: number;
  readonly waitBeforeSec?: number;
  readonly shake?: 'window' | 'screen';
}

export function auditBandoriDirecting(story: StoryScript): string[] {
  const issues: string[] = [];
  const onstage = new Set<number>();
  const idleTurns = new Map<number, number>();
  let sayCount = 0;
  let midLineSwapCount = 0;
  let longSayCount = 0;
  let nonDefaultExprCount = 0;
  let soloToDuo = 0;
  let duoToSolo = 0;
  let prevSize = 0;
  let frozenFlagged = 0;
  let hasOpeningFade = false;
  let hasClosingFade = false;

  for (let i = 0; i < story.beats.length; i += 1) {
    const beat = story.beats[i]!;
    if (beat.kind === 'effect' && (beat.effectType === 1 || beat.effectType === 3) && i <= 6) {
      hasOpeningFade = true;
    }
    if (
      beat.kind === 'effect' &&
      (beat.effectType === 2 || beat.effectType === 4) &&
      i >= story.beats.length - 6
    ) {
      hasClosingFade = true;
    }
    if (beat.kind === 'layout') {
      if (beat.layoutType === 2 || beat.layoutType === 1) {
        onstage.add(beat.characterId);
        if (!idleTurns.has(beat.characterId)) idleTurns.set(beat.characterId, 0);
      } else if (beat.layoutType === 3) {
        onstage.delete(beat.characterId);
        idleTurns.delete(beat.characterId);
      }
      if (sayCount > 0) {
        if (prevSize === 1 && onstage.size === 2) soloToDuo += 1;
        if (prevSize === 2 && onstage.size === 1) duoToSolo += 1;
      }
      prevSize = onstage.size;
      continue;
    }
    if (beat.kind !== 'say') continue;
    sayCount += 1;
    const flatLen = beat.body.replace(/\n/g, '').length;
    if (flatLen >= 16) longSayCount += 1;
    if (beat.motions.some((m) => (m.delaySec ?? 0) > 0.05)) midLineSwapCount += 1;
    const movedIds = new Set<number>();
    for (const m of beat.motions) {
      movedIds.add(m.characterId);
      if (m.expressionName && m.expressionName !== 'default') nonDefaultExprCount += 1;
    }
    if (onstage.size >= 2) {
      for (const cid of onstage) {
        if (movedIds.has(cid)) {
          idleTurns.set(cid, 0);
        } else {
          const turns = (idleTurns.get(cid) ?? 0) + 1;
          idleTurns.set(cid, turns);
          if (turns === 4) {
            frozenFlagged += 1;
            issues.push(`listener_frozen: char ${cid} static >=4 lines around ${beat.id}`);
          }
        }
      }
    }
  }

  if (longSayCount >= 6 && midLineSwapCount / longSayCount < 0.25) {
    issues.push(
      `missing_midline_motions: only ${midLineSwapCount}/${longSayCount} lines>=16ch have delaySec>0 swaps (official GBP avg 48%)`,
    );
  }
  if (sayCount >= 16 && soloToDuo + duoToSolo === 0 && story.appearCharacters.length >= 2) {
    issues.push('static_stage_formation: 0 solo<->duo cuts across the episode');
  }
  if (sayCount >= 16 && nonDefaultExprCount === 0) {
    issues.push('monotonous_expressions: 0 non-default expression overrides across the episode');
  }
  if (sayCount >= 12 && !hasOpeningFade) issues.push('missing_opening_fade');
  if (sayCount >= 12 && !hasClosingFade) issues.push('missing_closing_fade');
  if (frozenFlagged > 4) issues.push(`listener_frozen_total: ${frozenFlagged}`);
  return issues;
}

export interface DirectorReviewOptions {
  readonly story: StoryScript;
  readonly personas?: readonly PersonaEntry[];
  readonly lintOptions?: BandoriLinterOptions;
  readonly contextText?: string;
  readonly cacheRoot?: string;
  readonly llm: LlmClient;
  readonly signal?: AbortSignal;
}

export interface DirectorReviewResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly appliedPatches: number;
  readonly note: string;
  readonly model: string;
  readonly durationMs: number;
}

export async function reviewBandoriStory(
  options: DirectorReviewOptions,
): Promise<DirectorReviewResult> {
  const startedAt = Date.now();
  const lintOptions: BandoriLinterOptions = {
    language: options.story.language,
    era: options.story.meta.era,
    maxOnStage: 2,
    allowEnsembleWide: false,
    ...options.lintOptions,
  };
  const beforeLint = lintStoryScript(options.story, lintOptions);
  const directingAudit = auditBandoriDirecting(options.story);
  const actingBlock =
    options.personas !== undefined && options.personas.length > 0
      ? actingPersonaPrompt(
          options.personas,
          options.story.appearCharacters.map((c) => c.characterId),
          {
            era: options.story.meta.era,
            contextText: options.contextText ?? options.story.meta.prompt,
          },
        )
      : '';
  const curveLines = options.story.appearCharacters
    .map((c) => {
      const sem = loadCostumeLive2dSemantics(c.costumeType, options.cacheRoot);
      const exprs = lintOptions.allowedExpressions?.[c.characterId] ?? [];
      const desc = formatCurveVerifiedExpressions(exprs, sem, 14);
      return desc ? `- ${c.displayName}(${c.characterId}): ${desc}` : '';
    })
    .filter(Boolean)
    .join('\n');

  const system = [
    'You are the final Live2D director reviewing a completed BandoriTheater script against official 144-episode GBP standards.',
    'Suggest surgical directing patches on existing `say` beats ONLY (NEVER add `camera` beats, NEVER change dialogue text, NEVER exceed 2 onstage characters).',
    'You MAY:',
    '- Add calm mid-line async motion swaps (`motions: [{characterId, motionName, expressionName, delaySec: 0}, {characterId, motionName, expressionName, delaySec: 2.2..3.2}]`) on longer lines >=22 chars.',
    '- Add subtle listener reaction motions (`characterId: partner, delaySec: 0`) to fix `listener_frozen`.',
    '- Upgrade key emotional beats from `"default"` to curve-verified `expressionName`s.',
    '- Add subtle `shake` ("window"|"screen"), `waitBeforeSec` (0.5..1.5), or `closeWindow: true` (floating emotionIcon stickers are DISABLED).',
    'Return ONE JSON object:',
    '`{ "note": "brief summary", "patches": [{ "id": "say_id", "motions": [...], "closeWindow": false, "waitBeforeSec": 0, "shake": null }] }`.',
    actingBlock,
    curveLines ? `Curve-verified expressions:\n${curveLines}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const compactBeats = options.story.beats
    .filter((b): b is Extract<StoryBeat, { kind: 'say' }> => b.kind === 'say')
    .slice(0, 120)
    .map((b) => {
      const ms = b.motions
        .map(
          (m) =>
            `${m.characterId}:${m.motionName}/${m.expressionName}${m.delaySec ? `@${m.delaySec}s` : ''}`,
        )
        .join(', ');
      return `${b.id} ${b.displayName}(${b.speakerId}) [${ms || '-'}]: ${b.body.replace(/\n/g, ' / ')}`;
    })
    .join('\n');

  const diagnosticsText = beforeLint.diagnostics
    .slice(0, 20)
    .map((d) => `- [${d.severity}/${d.ruleId}] ${d.beatId ?? ''}: ${d.message}`)
    .join('\n');

  const auditText =
    directingAudit.length > 0 ? directingAudit.map((x) => `- ${x}`).join('\n') : '(clean)';

  const { data, response } = await options.llm.completeJson<{
    note?: unknown;
    patches?: unknown;
  }>({
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: `Lint summary (${beforeLint.errorCount} errors, ${beforeLint.warnCount} warnings):\n${diagnosticsText || '(clean)'}\n\nDirecting audit:\n${auditText}\n\nBeats:\n${compactBeats}`,
      },
    ],
    stage: 'director-review',
    temperature: 0.35,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const patchMap = new Map<string, DirectorPatch>();
  if (Array.isArray(data?.patches)) {
    for (const raw of data.patches) {
      if (typeof raw !== 'object' || raw === null) continue;
      const r = raw as Record<string, unknown>;
      if (typeof r['id'] !== 'string' || r['id'].trim() === '') continue;
      const parsedMotions: DirectorPatchMotion[] = [];
      if (Array.isArray(r['motions'])) {
        for (const mRaw of r['motions']) {
          if (typeof mRaw !== 'object' || mRaw === null) continue;
          const m = mRaw as Record<string, unknown>;
          parsedMotions.push({
            ...(typeof m['characterId'] === 'number' && Number.isFinite(m['characterId'])
              ? { characterId: m['characterId'] }
              : {}),
            ...(typeof m['motionName'] === 'string' && m['motionName'].trim() !== ''
              ? { motionName: m['motionName'].trim() }
              : {}),
            ...(typeof m['expressionName'] === 'string' && m['expressionName'].trim() !== ''
              ? { expressionName: m['expressionName'].trim() }
              : {}),
            ...(typeof m['delaySec'] === 'number' && Number.isFinite(m['delaySec'])
              ? { delaySec: m['delaySec'] }
              : {}),
          });
        }
      }
      const shakeRaw = typeof r['shake'] === 'string' ? r['shake'].trim() : '';
      patchMap.set(r['id'].trim(), {
        id: r['id'].trim(),
        ...(typeof r['motionName'] === 'string' && r['motionName'].trim() !== ''
          ? { motionName: r['motionName'].trim() }
          : {}),
        ...(typeof r['expressionName'] === 'string' && r['expressionName'].trim() !== ''
          ? { expressionName: r['expressionName'].trim() }
          : {}),
        ...(parsedMotions.length > 0 ? { motions: parsedMotions } : {}),
        ...(typeof r['closeWindow'] === 'boolean' ? { closeWindow: r['closeWindow'] } : {}),
        ...(typeof r['characterId'] === 'number' && Number.isFinite(r['characterId'])
          ? { characterId: r['characterId'] }
          : {}),
        ...(typeof r['waitBeforeSec'] === 'number' &&
        Number.isFinite(r['waitBeforeSec']) &&
        r['waitBeforeSec'] >= 0.3 &&
        r['waitBeforeSec'] <= 2.5
          ? { waitBeforeSec: r['waitBeforeSec'] }
          : {}),
        ...(shakeRaw === 'window' || shakeRaw === 'screen' ? { shake: shakeRaw } : {}),
      });
    }
  }

  let appliedPatches = 0;
  let auxSeq = 0;
  const onstage = new Set<number>();
  const nextBeats: StoryBeat[] = [];
  for (const beat of options.story.beats) {
    if (beat.kind === 'layout') {
      if (beat.layoutType === 2 || beat.layoutType === 1) onstage.add(beat.characterId);
      else if (beat.layoutType === 3) onstage.delete(beat.characterId);
      nextBeats.push(beat);
      continue;
    }
    if (beat.kind !== 'say') {
      nextBeats.push(beat);
      continue;
    }
    const patch = patchMap.get(beat.id);
    if (patch === undefined) {
      nextBeats.push(beat);
      continue;
    }

    let touched = false;
    const voiceSec = estimateVoiceDurationSec(beat.body, options.story.language);
    const tailKinds = new Set(nextBeats.slice(-3).map((b) => b.kind));
    const tailHasShake = nextBeats
      .slice(-3)
      .some((b) => b.kind === 'effect' && (b.effectType === 5 || b.effectType === 6));

    if (patch.waitBeforeSec !== undefined && !tailKinds.has('wait')) {
      nextBeats.push({
        kind: 'wait',
        id: `rev-wait-${++auxSeq}`,
        durationSec: Math.round(patch.waitBeforeSec * 100) / 100,
      });
      touched = true;
    }
    if (patch.shake !== undefined && !tailHasShake) {
      nextBeats.push({
        kind: 'effect',
        id: `rev-fx-${++auxSeq}`,
        effectType: patch.shake === 'screen' ? 5 : 6,
        stringVal: '',
        stringValSub: '',
        animationTriggerName: '',
        durationSec: 0.5,
        blocking: false,
      });
      touched = true;
    }
    let nextMotions = beat.motions;
    if (patch.motions !== undefined && patch.motions.length > 0) {
      const rebuilt: typeof beat.motions = [];
      for (const pm of patch.motions.slice(0, 3)) {
        const targetId = pm.characterId ?? beat.speakerId;
        if (
          targetId <= 0 ||
          !Number.isFinite(targetId) ||
          (onstage.size > 0 && !onstage.has(targetId))
        ) {
          continue;
        }
        const allowedM = lintOptions.allowedMotions?.[targetId];
        const allowedE = lintOptions.allowedExpressions?.[targetId];
        const requestedMotion = pm.motionName?.trim() ?? '';
        const existingForTarget = beat.motions.find((m) => m.characterId === targetId);
        const fallbackMotion =
          existingForTarget?.motionName ??
          (targetId === beat.speakerId ? beat.motions[0]?.motionName : undefined);
        const motionAllowed =
          requestedMotion !== '' && (allowedM === undefined || allowedM.includes(requestedMotion));
        const resolvedMotion = motionAllowed ? requestedMotion : fallbackMotion;
        if (resolvedMotion === undefined || resolvedMotion === '') continue;
        const rawExpr = pm.expressionName ?? 'default';
        const exprAllowed =
          rawExpr === 'default' || allowedE === undefined || allowedE.includes(rawExpr);
        const expr =
          exprAllowed && rawExpr !== 'default'
            ? rawExpr
            : (existingForTarget?.expressionName ?? 'default');
        const rawDelay =
          pm.delaySec !== undefined && Number.isFinite(pm.delaySec) ? Math.max(0, pm.delaySec) : 0;
        const maxDelay = Math.max(0, Math.round((voiceSec - 0.55) * 100) / 100);
        if (rawDelay > 0.05 && maxDelay < 0.8) continue;
        const safeDelay = rawDelay > 0.05 ? Math.min(rawDelay, maxDelay) : 0;
        const cleanedExpr = expr === 'nf01' ? 'default' : expr;
        rebuilt.push({
          characterId: targetId,
          motionName: resolvedMotion,
          expressionName: cleanedExpr,
          timingSyncValue: 0,
          delaySec: safeDelay,
        });
      }
      if (rebuilt.length > 0) {
        nextMotions = rebuilt;
        touched = true;
      }
    } else if (patch.motionName !== undefined || patch.expressionName !== undefined) {
      const targetId = patch.characterId ?? beat.motions[0]?.characterId ?? beat.speakerId;
      if (targetId > 0 && (onstage.size === 0 || onstage.has(targetId))) {
        const allowedM = lintOptions.allowedMotions?.[targetId];
        const allowedE = lintOptions.allowedExpressions?.[targetId];
        const existingForTarget = beat.motions.find((m) => m.characterId === targetId);
        const fallbackMotion =
          existingForTarget?.motionName ??
          (targetId === beat.speakerId ? beat.motions[0]?.motionName : undefined);
        const motionAllowed =
          patch.motionName !== undefined &&
          (allowedM === undefined || allowedM.includes(patch.motionName));
        const safeMotion = motionAllowed ? patch.motionName : fallbackMotion;
        const exprAllowed =
          patch.expressionName !== undefined &&
          (allowedE === undefined || allowedE.includes(patch.expressionName));
        const safeExpr =
          exprAllowed && patch.expressionName !== undefined
            ? patch.expressionName
            : (existingForTarget?.expressionName ?? 'default');
        if (safeMotion !== undefined) {
          const rest = beat.motions.filter((m) => m.characterId !== targetId);
          nextMotions = [
            {
              characterId: targetId,
              motionName: safeMotion,
              expressionName: safeExpr,
              timingSyncValue: existingForTarget?.timingSyncValue ?? 0,
              delaySec: existingForTarget?.delaySec ?? 0,
            },
            ...rest,
          ];
          touched = true;
        }
      }
    }

    const nextClose = patch.closeWindow ?? beat.closeWindow;
    if (patch.closeWindow !== undefined && patch.closeWindow !== beat.closeWindow) touched = true;
    if (touched) appliedPatches += 1;
    nextBeats.push(touched ? { ...beat, motions: nextMotions, closeWindow: nextClose } : beat);
  }

  let finalStory: StoryScript =
    appliedPatches > 0 ? { ...options.story, beats: nextBeats } : options.story;
  let lint = lintStoryScript(finalStory, lintOptions);
  // Deterministic repair runs unconditionally (fixes WARN hygiene too); lint refreshed after.
  const repaired = repairStoryScriptDeterministically(finalStory, lintOptions);
  if (repaired.applied.length > 0) {
    finalStory = repaired.story;
    lint = lintStoryScript(finalStory, lintOptions);
  }

  return {
    story: finalStory,
    lint,
    appliedPatches,
    note: typeof data?.note === 'string' ? data.note.trim() : '',
    model: response.model,
    durationMs: Date.now() - startedAt,
  };
}
