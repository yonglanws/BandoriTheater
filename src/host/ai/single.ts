/**
 * Fast single-pass story generator (`ai.pipeline === 'single'`).
 *
 * Uses one LLM call with persona cards + compact RAG exemplars, then strips
 * any `camera` beats and runs deterministic repair + the 19-rule linter.
 */
import { getCharacterProfile, listCharactersByBand } from '../../common/bandori/characters.js';
import {
  StoryBeatSchema,
  StoryScriptSchema,
  type StoryBeat,
  type StoryScript,
} from '../../common/storySchema.js';
import {
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
import type { FullAssetCatalog } from './longStory.js';
import type { LlmClient } from './llmClient.js';
import { dialoguePersonaPrompt, type PersonaEntry } from './personas.js';
import { buildVoiceBible, type StoryLanguage } from './prompts.js';
import { canonicalSpeakerLabel, canonicalizeSayBeat } from './speakerIdentity.js';
import { extractPromptMentionedModels } from './staged.js';
import { formatRagSectionsForPrompt, type BandoriRagRetriever } from '../rag/retriever.js';

export interface SingleStoryOptions {
  readonly prompt: string;
  readonly llm: LlmClient;
  readonly catalog: FullAssetCatalog;
  readonly personas?: readonly PersonaEntry[];
  readonly ragRetriever?: BandoriRagRetriever;
  readonly language?: StoryLanguage;
  readonly bandIds?: readonly number[];
  readonly targetDurationSec?: number;
  readonly storyId?: string;
  readonly signal?: AbortSignal;
}

export interface SingleStoryResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly model: string;
  readonly repairs: readonly string[];
  readonly warnings: readonly string[];
}

export async function generateSingleBandoriStory(
  options: SingleStoryOptions,
): Promise<SingleStoryResult> {
  const language: StoryLanguage = options.language ?? 'cn';
  const mentions = extractPromptMentionedModels(options.prompt);
  const absent = new Set(mentions.absentCharacterIds);
  const mentionedIds = [...new Set(mentions.characterIds)].filter(
    (id) => !absent.has(id) && getCharacterProfile(id) !== undefined,
  );
  const mentionedBandIds = [...new Set(mentionedIds.map((id) => getCharacterProfile(id)!.bandId))];
  const bandIds =
    options.bandIds !== undefined && options.bandIds.length > 0
      ? [...options.bandIds]
      : mentionedBandIds.length > 0
        ? mentionedBandIds
        : [45];

  const candidateIds: number[] = [];
  const pushCandidate = (id: number): void => {
    if (candidateIds.length >= 16 || candidateIds.includes(id) || !getCharacterProfile(id)) return;
    candidateIds.push(id);
  };
  for (const id of mentionedIds) pushCandidate(id);
  for (const bandId of bandIds) {
    for (const profile of listCharactersByBand(bandId)) pushCandidate(profile.id);
  }
  if (candidateIds.length === 0) {
    for (const o of options.catalog.outfits) pushCandidate(o.characterId);
  }
  if (candidateIds.length === 0) pushCandidate(36);

  const castProfiles = candidateIds.map((id) => {
    const profile = getCharacterProfile(id)!;
    const outfit = options.catalog.outfits.find((o) => o.characterId === id);
    return {
      id,
      name: profile.name.cn,
      costume: outfit?.bundleKey ?? `${String(id).padStart(3, '0')}_casual-2023`,
    };
  });
  const castIds = castProfiles.map((c) => c.id);
  const warnings: string[] = [];

  let ragText = '';
  if (options.ragRetriever !== undefined) {
    const retrieved = await options.ragRetriever.retrieve({
      prompt: options.prompt,
      stage: 'script',
      characterIds: mentionedIds.length > 0 ? mentionedIds : castIds,
      bandIds,
      maxChunks: 4,
      maxCharBudget: 2000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    ragText = formatRagSectionsForPrompt(retrieved.sections, { maxCharsPerSection: 900 });
  }

  const personaBlock =
    options.personas !== undefined && options.personas.length > 0
      ? dialoguePersonaPrompt(options.personas, castIds, {
          maxCharsPerChar: 1000,
          contextText: options.prompt,
        })
      : '';

  const bgChoices = options.catalog.backgrounds.slice(0, 12).map((b) => `${b.bgId} (${b.labelCn})`);
  const bgmChoices = options.catalog.bgm
    .slice(0, 10)
    .map((b) => `${b.id} (${b.title.cn ?? b.title.jp})`);
  const targetDuration =
    options.targetDurationSec !== undefined &&
    Number.isFinite(options.targetDurationSec) &&
    options.targetDurationSec > 0
      ? Math.round(options.targetDurationSec)
      : undefined;

  const system = [
    'Generate ONE complete `bandori.story-script/1` JSON object in a single pass.',
    'HARD RULES: NO `camera` beats, max 2 characters onstage simultaneously (solo slot 4, duo slots 3 & 7), use `lipSyncMode: 2` on parenthetical inner monologues `（……）`.',
    buildVoiceBible(castIds),
    personaBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  const user = [
    `Request: ${options.prompt}`,
    `Language: ${language}`,
    targetDuration === undefined
      ? ''
      : `Target duration: ~${targetDuration} seconds (size scene pacing and line count accordingly).`,
    `Cast candidates: ${JSON.stringify(castProfiles)}`,
    `Backgrounds: ${bgChoices.join(', ')}`,
    `BGM: ${bgmChoices.join(', ')} (or null for silence)`,
    ragText !== '' ? `\nOfficial Reference:\n${ragText}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const { data, response } = await options.llm.completeJson<Record<string, unknown>>({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    stage: 'single',
    temperature: 0.72,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const rawBeats = Array.isArray(data?.['beats']) ? data['beats'] : [];
  const safeBeats: StoryBeat[] = [];
  const seenBeatIds = new Set<string>();
  let droppedCount = 0;
  for (const b of rawBeats) {
    if (typeof b !== 'object' || b === null) continue;
    if ((b as Record<string, unknown>)['kind'] === 'camera') continue;
    const parsed = StoryBeatSchema.safeParse(b);
    if (!parsed.success || seenBeatIds.has(parsed.data.id)) {
      droppedCount += 1;
      continue;
    }
    seenBeatIds.add(parsed.data.id);
    safeBeats.push(parsed.data.kind === 'say' ? canonicalizeSayBeat(parsed.data) : parsed.data);
  }
  if (droppedCount > 0) {
    warnings.push(`Dropped ${droppedCount} malformed or duplicate non-camera beat(s).`);
  }
  if (!safeBeats.some((b) => b.kind === 'say')) {
    throw new Error('Single-pass story generation produced zero valid non-camera `say` beats');
  }

  const fallbackAppear = castProfiles.map((c) => ({
    characterId: c.id,
    costumeType: c.costume,
    displayName: canonicalSpeakerLabel(c.id),
  }));
  const fallbackInitial = {
    bgId: options.catalog.backgrounds[0]?.bgId ?? 'bg00001',
    bgBundle: options.catalog.backgrounds[0]?.bundleKey ?? 'bg/scenario0',
    bgm: options.catalog.bgm[0]?.id ?? null,
    bgmVolume: 1,
  };
  const rawCandidate = {
    format: 'bandori.story-script/1',
    id: options.storyId ?? `single-${Date.now().toString(36)}`,
    title:
      typeof data?.['title'] === 'string' && data['title'].trim() !== ''
        ? data['title'].trim()
        : options.prompt.slice(0, 28) || 'Bandori Story',
    language,
    meta: {
      bandIds: [...bandIds],
      era: bandIds.some((id) => id >= 45) ? 'modern_s3' : 'classic',
      source: 'ai',
      allowEnsembleWide: false,
      prompt: options.prompt,
    },
    appearCharacters:
      Array.isArray(data?.['appearCharacters']) && data['appearCharacters'].length > 0
        ? data['appearCharacters']
        : fallbackAppear,
    initial:
      typeof data?.['initial'] === 'object' && data['initial'] !== null
        ? data['initial']
        : fallbackInitial,
    beats: safeBeats,
  };

  let candidateResult = StoryScriptSchema.safeParse(rawCandidate);
  if (!candidateResult.success) {
    warnings.push('Fell back to deterministic appearCharacters/initial metadata.');
    candidateResult = StoryScriptSchema.safeParse({
      ...rawCandidate,
      appearCharacters: fallbackAppear,
      initial: fallbackInitial,
    });
  }
  if (!candidateResult.success) {
    throw new Error(
      `Single-pass story failed schema validation: ${candidateResult.error.issues[0]?.message ?? 'invalid'}`,
    );
  }
  const candidate = candidateResult.data;

  const lintOptions: BandoriLinterOptions = {
    language,
    era: candidate.meta.era,
    maxOnStage: 2,
    allowEnsembleWide: false,
  };
  let finalStory = candidate;
  let lint = lintStoryScript(finalStory, lintOptions);
  let repairs: string[] = [];
  // Deterministic repair runs unconditionally (fixes WARN hygiene too); lint refreshed after.
  const fixed = repairStoryScriptDeterministically(finalStory, lintOptions);
  if (fixed.applied.length > 0) {
    finalStory = fixed.story;
    repairs = [...fixed.applied];
    lint = lintStoryScript(finalStory, lintOptions);
  }
  return { story: finalStory, lint, model: response.model, repairs, warnings };
}
