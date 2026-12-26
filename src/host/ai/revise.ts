/**
 * Story revision helper (`POST /api/v1/story/revise`).
 *
 * Applies a targeted natural-language instruction to an existing `StoryScript`
 * while preserving the BandoriTheater invariants (no camera beats, deterministic
 * repair, 19-rule official linter diagnostics).
 */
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
import { LlmAbortError, type LlmClient, type LlmMessage } from './llmClient.js';
import { dialoguePersonaPrompt, type PersonaEntry } from './personas.js';
import { canonicalizeSayBeat } from './speakerIdentity.js';

export interface ReviseStoryOptions {
  readonly story: StoryScript;
  readonly instruction: string;
  readonly llm: LlmClient;
  readonly personas?: readonly PersonaEntry[];
  readonly lintOptions?: BandoriLinterOptions;
  readonly signal?: AbortSignal;
}

export interface ReviseStoryResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly repairsApplied: readonly string[];
  readonly model: string;
}

function buildReviseMessages(
  story: StoryScript,
  instruction: string,
  personas?: readonly PersonaEntry[],
): LlmMessage[] {
  const personaBlock =
    personas !== undefined && personas.length > 0
      ? dialoguePersonaPrompt(
          personas,
          story.appearCharacters.map((c) => c.characterId),
          { maxCharsPerChar: 900, era: story.meta.era, contextText: story.meta.prompt },
        )
      : '';
  const system = [
    'You are a BanG Dream! GBP script editor revising an existing `bandori.story-script/1` JSON.',
    'Apply ONLY the requested changes while preserving untouched scenes, asset IDs, character IDs, and beat IDs.',
    'HARD RULES:',
    '- Return ONE valid JSON object: { "title"?: "...", "beats": [ ...full updated beats array... ] }.',
    '- NEVER emit `kind: "camera"` beats (camera is disabled; keep full 1.0× framing).',
    '- Keep at most 2 characters simultaneously onstage (solo slot 4, duo slots 3 and 7).',
    '- Keep `lipSyncMode: 2` on parenthetical inner monologues `（……）` and `bgm: null` for silence.',
    '- Preserve existing `voice.textOverride` / `ttsCaption` on unchanged `say` beats.',
    personaBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const user = [
    `Revision instruction:\n${instruction.trim()}`,
    `Current script (${story.id}, title="${story.title}", lang=${story.language}, ${story.beats.length} beats):`,
    JSON.stringify({ title: story.title, beats: story.beats }),
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function normalizeRevisedBeats(
  rawBeats: unknown,
  fallback: readonly StoryBeat[],
): { beats: StoryBeat[]; preservedCount: number } {
  const original = fallback.filter((b) => b.kind !== 'camera');
  if (!Array.isArray(rawBeats) || rawBeats.length === 0) {
    return { beats: original.length > 0 ? original : [...fallback], preservedCount: 0 };
  }
  const originalById = new Map(original.map((b) => [b.id, b]));
  const seen = new Set<string>();
  const out: StoryBeat[] = [];
  let seq = 0;
  let preservedCount = 0;

  for (const entry of rawBeats) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec['kind'] === 'camera') continue;
    const rawId = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    if (rawId !== '' && seen.has(rawId)) continue;

    if (rawId !== '' && originalById.has(rawId)) {
      const originalBeat = originalById.get(rawId)!;
      const parsed = StoryBeatSchema.safeParse({ ...rec, id: rawId });
      seen.add(rawId);
      if (parsed.success) {
        out.push(parsed.data.kind === 'say' ? canonicalizeSayBeat(parsed.data) : parsed.data);
      } else {
        out.push(originalBeat);
        preservedCount += 1;
      }
      continue;
    }

    let id = rawId;
    while (id === '' || seen.has(id)) {
      seq += 1;
      id = `rev_${String(seq).padStart(3, '0')}`;
    }
    const parsed = StoryBeatSchema.safeParse({ ...rec, id });
    if (parsed.success) {
      seen.add(id);
      out.push(parsed.data.kind === 'say' ? canonicalizeSayBeat(parsed.data) : parsed.data);
    }
  }

  // Re-insert omitted original non-camera beats near their original positions rather than
  // silently losing lines when the model accidentally returns a partial array.
  original.forEach((orig, origIndex) => {
    if (seen.has(orig.id)) return;
    out.splice(Math.min(origIndex, out.length), 0, orig);
    seen.add(orig.id);
    preservedCount += 1;
  });

  const beats = out.length > 0 ? out : original.length > 0 ? original : [...fallback];
  return { beats, preservedCount };
}

/** Revise a `StoryScript` via LLM, drop camera beats, repair, and re-lint. */
export async function reviseBandoriStory(options: ReviseStoryOptions): Promise<ReviseStoryResult> {
  const { story, instruction, llm } = options;
  if (options.signal?.aborted) throw new LlmAbortError();
  const messages = buildReviseMessages(story, instruction, options.personas);
  const { data, response } = await llm.completeJson<{ title?: unknown; beats?: unknown }>({
    messages,
    stage: 'revise',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (options.signal?.aborted) throw new LlmAbortError();

  const nextTitle =
    typeof data?.title === 'string' && data.title.trim() !== '' ? data.title.trim() : story.title;
  const normalized = normalizeRevisedBeats(data?.beats, story.beats);

  let candidate = StoryScriptSchema.safeParse({
    ...story,
    title: nextTitle,
    beats: normalized.beats,
  });
  if (!candidate.success) {
    const originalNonCamera = story.beats.filter((b) => b.kind !== 'camera');
    candidate = StoryScriptSchema.safeParse({
      ...story,
      title: nextTitle,
      beats: originalNonCamera.length > 0 ? originalNonCamera : story.beats,
    });
  }
  if (!candidate.success) {
    throw new Error(
      `Revised story failed schema validation: ${candidate.error.issues[0]?.message ?? 'invalid'}`,
    );
  }

  const lintOptions: BandoriLinterOptions = {
    language: candidate.data.language,
    era: candidate.data.meta.era,
    maxOnStage: 2,
    allowEnsembleWide: false,
    ...options.lintOptions,
  };

  let finalStory = candidate.data;
  let lint = lintStoryScript(finalStory, lintOptions);
  let repairsApplied: string[] =
    normalized.preservedCount > 0
      ? [`Preserved ${normalized.preservedCount} omitted or malformed original beat(s)`]
      : [];
  if (!lint.ok) {
    const repaired = repairStoryScriptDeterministically(finalStory, lintOptions);
    if (repaired.applied.length > 0) {
      finalStory = repaired.story;
      repairsApplied = [...repairsApplied, ...repaired.applied];
      lint = lintStoryScript(finalStory, lintOptions);
    }
  }

  return {
    story: finalStory,
    lint,
    repairsApplied,
    model: response.model,
  };
}
