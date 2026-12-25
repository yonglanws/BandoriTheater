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
import type { LlmClient, LlmMessage } from './llmClient.js';

export interface ReviseStoryOptions {
  readonly story: StoryScript;
  readonly instruction: string;
  readonly llm: LlmClient;
  readonly lintOptions?: BandoriLinterOptions;
  readonly signal?: AbortSignal;
}

export interface ReviseStoryResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly repairsApplied: readonly string[];
  readonly model: string;
}

function buildReviseMessages(story: StoryScript, instruction: string): LlmMessage[] {
  const system = [
    'You are a BanG Dream! GBP script editor revising an existing `bandori.story-script/1` JSON.',
    'Apply ONLY the requested changes while preserving untouched scenes, asset IDs, character IDs, and beat IDs.',
    'HARD RULES:',
    '- Return ONE valid JSON object: { "title"?: "...", "beats": [ ...full updated beats array... ] }.',
    '- NEVER emit `kind: "camera"` beats (camera is disabled; keep full 1.0× framing).',
    '- Keep at most 2 characters simultaneously onstage (solo slot 4, duo slots 3 and 7).',
    '- Keep `lipSyncMode: 2` on parenthetical inner monologues `（……）` and `bgm: null` for silence.',
    '- Preserve existing `voice.textOverride` / `ttsCaption` on unchanged `say` beats.',
  ].join('\n');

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

function normalizeRevisedBeats(rawBeats: unknown, fallback: readonly StoryBeat[]): StoryBeat[] {
  if (!Array.isArray(rawBeats) || rawBeats.length === 0) return [...fallback];
  const seen = new Set<string>();
  const out: StoryBeat[] = [];
  let seq = 0;
  for (const entry of rawBeats) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec['kind'] === 'camera') continue;
    let id = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : '';
    while (id === '' || seen.has(id)) {
      seq += 1;
      id = `rev_${String(seq).padStart(3, '0')}`;
    }
    const parsed = StoryBeatSchema.safeParse({ ...rec, id });
    if (parsed.success) {
      seen.add(id);
      out.push(parsed.data);
    }
  }
  return out.length > 0 ? out : [...fallback];
}

/** Revise a `StoryScript` via LLM, drop camera beats, repair, and re-lint. */
export async function reviseBandoriStory(options: ReviseStoryOptions): Promise<ReviseStoryResult> {
  const { story, instruction, llm } = options;
  const messages = buildReviseMessages(story, instruction);
  const { data, response } = await llm.completeJson<{ title?: unknown; beats?: unknown }>({
    messages,
    stage: 'revise',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const nextTitle =
    typeof data?.title === 'string' && data.title.trim() !== '' ? data.title.trim() : story.title;
  const nextBeats = normalizeRevisedBeats(data?.beats, story.beats);

  const candidate = StoryScriptSchema.parse({
    ...story,
    title: nextTitle,
    beats: nextBeats,
  });

  const lintOptions: BandoriLinterOptions = {
    language: candidate.language,
    era: candidate.meta.era,
    maxOnStage: 2,
    allowEnsembleWide: false,
    ...options.lintOptions,
  };

  let finalStory = candidate;
  let lint = lintStoryScript(finalStory, lintOptions);
  let repairsApplied: string[] = [];
  if (!lint.ok) {
    const repaired = repairStoryScriptDeterministically(finalStory, lintOptions);
    if (repaired.applied.length > 0) {
      finalStory = repaired.story;
      repairsApplied = [...repaired.applied];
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
