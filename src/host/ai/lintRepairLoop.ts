/**
 * Bounded LLM lint-error repair loop shared by host story generators.
 *
 * Runs ONLY while remaining lint has ERROR diagnostics (pure WARNs never trigger
 * LLM calls). Each candidate round must pass `StoryScriptSchema`, preserve the
 * `appearCharacters` character-id multiset and lose no more than 25% of `say`
 * dialogue lines; rejected rounds keep the prior story. Accepted rounds run
 * deterministic repair + relint before the next round.
 */
import { StoryScriptSchema, type StoryScript } from '../../common/storySchema.js';
import {
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintDiagnostic,
  type LintReport,
} from './bandoriLinter.js';
import { isAbortError, LlmAbortError, type LlmClient, type LlmMessage } from './llmClient.js';

export interface LlmLintRepairLoopOptions {
  readonly story: StoryScript;
  readonly lintOptions: BandoriLinterOptions;
  readonly llm: LlmClient;
  readonly prompt?: string;
  readonly maxRounds?: number;
  readonly stage?: string;
  readonly signal?: AbortSignal;
}

export interface LlmLintRepairLoopResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly roundsRun: number;
  readonly appliedRounds: number;
  readonly rejectedRounds: number;
  readonly model: string;
  readonly chars: number;
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function castFingerprint(story: StoryScript): string {
  const ids = story.appearCharacters.map((a) => a.characterId).sort((a, b) => a - b);
  return JSON.stringify(ids);
}

function sayLineCount(story: StoryScript): number {
  let count = 0;
  for (const beat of story.beats) {
    if (beat.kind === 'say') count += 1;
  }
  return count;
}

const PRIORITY_WARN_RULES = new Set([
  'LINE_BREAK_MAX',
  'LINE_LEN_CN',
  'LINE_LEN_JP',
  'VOICE_HONORIFICS',
]);

function formatDiagnosticsForPrompt(diagnostics: readonly LintDiagnostic[]): string {
  return diagnostics
    .slice(0, 40)
    .map((d) => {
      const where = d.beatId !== undefined ? ` @${d.beatId}` : '';
      const hint = d.hint !== undefined ? ` | hint: ${d.hint}` : '';
      return `- [${d.severity}] ${d.ruleId}${where}: ${d.message}${hint}`;
    })
    .join('\n');
}

function buildLoopMessages(
  story: StoryScript,
  lint: LintReport,
  prompt: string | undefined,
): LlmMessage[] {
  const errors = lint.diagnostics.filter((d) => d.severity === 'ERROR');
  const priorityWarns = lint.diagnostics
    .filter((d) => d.severity === 'WARN' && PRIORITY_WARN_RULES.has(d.ruleId))
    .slice(0, 8);

  const system = [
    'You are the Bandori story script lint repair editor.',
    'Fix ONLY the listed lint problems in the given StoryScript JSON.',
    'Hard rules:',
    '- Keep all story beats and beat ids; never delete more than 25% of `say` lines.',
    '- Keep `appearCharacters` and `initial` unchanged.',
    '- Keep `language` and every speakerId valid (speaker must be in `appearCharacters`, or 0 for narrator/NPC, or 900000 for duo).',
    '- Return ONE JSON object: `{ "story": { ...full revised StoryScript... } }` (returning `{ "beats": [...] }` is also accepted).',
  ].join('\n');

  const user = [
    prompt !== undefined && prompt !== '' ? `Original user prompt: ${prompt}` : '',
    'Lint problems to fix:',
    formatDiagnosticsForPrompt(errors),
    priorityWarns.length > 0 ? 'Also tidy these hygiene warnings if touched:' : '',
    formatDiagnosticsForPrompt(priorityWarns),
    'Current StoryScript JSON:',
    JSON.stringify(story),
  ]
    .filter(Boolean)
    .join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** Run up to `maxRounds` (default 2) LLM lint-ERROR repair rounds. */
export async function runLlmLintRepairLoop(
  options: LlmLintRepairLoopOptions,
): Promise<LlmLintRepairLoopResult> {
  const maxRounds = Math.max(0, Math.floor(options.maxRounds ?? 2));
  const stage = options.stage ?? 'lint-repair';
  let story = options.story;
  let lint = lintStoryScript(story, options.lintOptions);
  let roundsRun = 0;
  let appliedRounds = 0;
  let rejectedRounds = 0;
  let lastModel = 'llm';
  let lastChars = 0;
  const warnings: string[] = [];

  while (roundsRun < maxRounds) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new LlmAbortError();
    }
    lint = lintStoryScript(story, options.lintOptions);
    if (lint.errorCount === 0) break; // pure WARN or clean -> deterministic repair only

    const beforeStory = story;
    const beforeLint = lint;
    const beforeSayCount = sayLineCount(beforeStory);
    const beforeCast = castFingerprint(beforeStory);
    const messages = buildLoopMessages(beforeStory, beforeLint, options.prompt);
    roundsRun += 1;

    let data: unknown;
    let responseModel = '';
    let responseChars = 0;
    try {
      const res = await options.llm.completeJson<unknown>({
        messages,
        stage,
        json: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      data = res.data;
      responseModel = res.response.model;
      responseChars = res.response.content.length;
    } catch (error) {
      if (isAbortError(error, options.signal) || options.signal?.aborted) {
        throw options.signal?.reason instanceof Error ? options.signal.reason : error;
      }
      rejectedRounds += 1;
      warnings.push(
        `LLM lint repair round ${roundsRun} failed and kept prior draft: ${error instanceof Error ? error.message : String(error)}`,
      );
      break;
    }

    lastModel = responseModel || lastModel;
    lastChars = responseChars;

    const root = isRecord(data) ? data : null;
    let rawCandidate: unknown = isRecord(root?.['story']) ? root['story'] : root;
    if (
      isRecord(rawCandidate) &&
      rawCandidate['appearCharacters'] === undefined &&
      Array.isArray(rawCandidate['beats'])
    ) {
      rawCandidate = { ...beforeStory, beats: rawCandidate['beats'] };
    }

    const parsed = StoryScriptSchema.safeParse(rawCandidate);
    if (!parsed.success) {
      rejectedRounds += 1;
      warnings.push(
        `LLM lint repair round ${roundsRun} rejected: response failed StoryScriptSchema validation`,
      );
      break;
    }
    const candidate = parsed.data;

    if (castFingerprint(candidate) !== beforeCast) {
      rejectedRounds += 1;
      warnings.push(
        `LLM lint repair round ${roundsRun} rejected: appearCharacters cast was modified`,
      );
      break;
    }

    const afterSayCount = sayLineCount(candidate);
    const lossRatio = beforeSayCount > 0 ? (beforeSayCount - afterSayCount) / beforeSayCount : 0;
    if (lossRatio > 0.25 + 1e-9) {
      rejectedRounds += 1;
      warnings.push(
        `LLM lint repair round ${roundsRun} rejected: dialogue line loss ${(lossRatio * 100).toFixed(1)}% exceeds 25%`,
      );
      break;
    }

    const det = repairStoryScriptDeterministically(candidate, options.lintOptions);
    const nextLint = lintStoryScript(det.story, options.lintOptions);
    if (nextLint.errorCount > beforeLint.errorCount) {
      rejectedRounds += 1;
      warnings.push(
        `LLM lint repair round ${roundsRun} rejected: lint ERROR count increased (${beforeLint.errorCount} -> ${nextLint.errorCount})`,
      );
      break;
    }

    story = det.story;
    lint = nextLint;
    appliedRounds += 1;
  }

  return {
    story,
    lint,
    roundsRun,
    appliedRounds,
    rejectedRounds,
    model: lastModel,
    chars: lastChars,
    warnings,
  };
}
