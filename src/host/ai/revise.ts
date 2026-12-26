/**
 * Story revision helper (`POST /api/v1/story/revise`).
 *
 * Applies an LLM-produced incremental beat-ID operation list to an existing
 * `StoryScript` while preserving untouched beats verbatim (including `voice`
 * and `motions` references). Supports explicit `delete`, `insertAfter` and
 * `replace` operations plus legacy `{ beats, deletedBeatIds }` responses.
 * Dirty `say` beats (new or changed `body`/`speakerId`) have stale voice text
 * stripped and are re-translated into Japanese `textOverride`.
 */
import {
  StoryBeatSchema,
  StoryScriptSchema,
  type StoryBeat,
  type StoryScript,
} from '../../common/storySchema.js';
import {
  isSilenceBeat,
  lintStoryScript,
  repairStoryScriptDeterministically,
  type BandoriLinterOptions,
  type LintReport,
} from './bandoriLinter.js';
import { LlmAbortError, type LlmClient, type LlmMessage } from './llmClient.js';
import { dialoguePersonaPrompt, type PersonaEntry } from './personas.js';
import { canonicalizeSayBeat } from './speakerIdentity.js';
import { attachJapaneseTtsDirection } from './ttsText.js';

export interface TranslateDirtyRequest {
  readonly story: StoryScript;
  readonly beatIds: readonly string[];
  readonly signal?: AbortSignal;
  readonly ttsVariant?: string;
}

export interface ReviseStoryOptions {
  readonly story: StoryScript;
  readonly instruction: string;
  readonly llm: LlmClient;
  readonly personas?: readonly PersonaEntry[];
  readonly lintOptions?: BandoriLinterOptions;
  readonly signal?: AbortSignal;
  readonly ttsVariant?: string;
  /**
   * Optional injected translator for dirty `say` beats. Defaults to B's
   * `attachJapaneseTtsDirection` (`ttsText.ts`, same function Pass 5 of
   * `longStory` uses) filtered to `beatIds`.
   */
  readonly translateDirtyLines?: (
    request: TranslateDirtyRequest,
  ) => Promise<{ story: StoryScript; failedBeatIds?: readonly string[] }>;
}

export interface ReviseStoryResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly repairsApplied: readonly string[];
  readonly model: string;
  readonly warnings: readonly string[];
  readonly ttsUntranslatedBeatIds: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    'Apply ONLY the requested changes. Never re-emit unchanged beats.',
    'HARD RULES:',
    '- Return ONE valid JSON object: { "title"?: "...", "ops": [ ...atomic ops... ] }.',
    '- Supported ops (use `id` beat IDs from the input, never positional indices):',
    '  * { "op": "replace", "id": "<existing beat id>", "patch": { "body"?: "...", "motions"?: [...], "speakerId"?: number, "displayName"?: "...", "lipSyncMode"?: 0|1|2, "closeWindow"?: bool, "waitAfterSec"?: number } }',
    '  * { "op": "delete", "ids": ["<beat id>", ...] } — ONLY list beats the user explicitly asked to remove or that are replaced by new insertions.',
    '  * { "op": "insertAfter", "afterId": "<existing beat id or null for beginning>", "beats": [ <full new beat objects with a new unique id> ] }',
    '- Unlisted beats are ALWAYS kept untouched. Do not omit beats as a way to delete them — use `delete`.',
    '- NEVER emit `kind: "camera"` beats (camera is disabled; keep full 1.0× framing).',
    '- Keep at most 2 characters simultaneously onstage (solo slot 4, duo slots 3 and 7).',
    '- Keep `lipSyncMode: 2` on parenthetical inner monologues `（……）` and `bgm: null` for silence.',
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

function mintUniqueId(preferred: string, allIds: Set<string>, counter: { seq: number }): string {
  const clean = preferred.trim();
  if (clean !== '' && !allIds.has(clean)) {
    allIds.add(clean);
    return clean;
  }
  let candidate = '';
  do {
    counter.seq += 1;
    candidate = `rev_${String(counter.seq).padStart(3, '0')}`;
  } while (allIds.has(candidate));
  allIds.add(candidate);
  return candidate;
}

function canonicalizeBeat(beat: StoryBeat): StoryBeat {
  return beat.kind === 'say' ? canonicalizeSayBeat(beat) : beat;
}

/** Apply incremental `ops` deterministically by beat `id`. */
function applyRevisionOps(
  original: readonly StoryBeat[],
  rawOps: readonly unknown[],
  warnings: string[],
): StoryBeat[] {
  let byId = new Map<string, StoryBeat>();
  const allIds = new Set<string>();
  for (const beat of original) {
    if (beat.kind === 'camera') continue;
    if (!byId.has(beat.id)) byId.set(beat.id, beat);
    allIds.add(beat.id);
  }
  const counter = { seq: 0 };
  const unknownWarned = new Set<string>();

  const warnUnknownId = (kind: string, id: string): void => {
    warnings.push(`Revise ${kind} referenced unknown beat id "${id}" (ignored)`);
    unknownWarned.add(id);
  };

  for (const rawOp of rawOps) {
    if (!isRecord(rawOp)) {
      warnings.push('Revise ignored non-object op entry');
      continue;
    }
    const opName = rawOp['op'];
    if (opName === 'replace') {
      const id = typeof rawOp['id'] === 'string' ? rawOp['id'].trim() : '';
      const orig = id !== '' ? byId.get(id) : undefined;
      if (orig === undefined) {
        warnUnknownId('replace', id);
        continue;
      }
      const patchRaw = rawOp['patch'];
      if (!isRecord(patchRaw)) {
        warnings.push(`Revise replace on "${id}" had non-object patch (kept original)`);
        continue;
      }
      const { id: _ignoreId, kind: _ignoreKind, ...safePatch } = patchRaw;
      const parsed = StoryBeatSchema.safeParse({
        ...orig,
        ...safePatch,
        id: orig.id,
        kind: orig.kind,
      });
      if (parsed.success) {
        byId.set(orig.id, canonicalizeBeat(parsed.data));
      } else {
        warnings.push(`Revise replace on "${orig.id}" failed schema validation (kept original)`);
      }
    } else if (opName === 'delete') {
      const ids = Array.isArray(rawOp['ids'])
        ? rawOp['ids'].filter((x): x is string => typeof x === 'string')
        : [];
      for (const rawId of ids) {
        const id = rawId.trim();
        if (byId.delete(id)) continue;
        // Only warn once per unknown id even if listed repeatedly.
        if (!unknownWarned.has(id)) warnUnknownId('delete', id);
      }
    } else if (opName === 'insertAfter') {
      const afterId =
        rawOp['afterId'] === null
          ? null
          : typeof rawOp['afterId'] === 'string'
            ? rawOp['afterId'].trim()
            : '';
      const rawBeats = Array.isArray(rawOp['beats']) ? rawOp['beats'] : [];
      const newEntries: Array<[string, StoryBeat]> = [];
      const batchIds = new Set<string>();
      for (const rawBeat of rawBeats) {
        if (!isRecord(rawBeat)) {
          warnings.push('Revise insertAfter skipped a non-object beat');
          continue;
        }
        if (rawBeat['kind'] === 'camera') continue;
        const preferredId = typeof rawBeat['id'] === 'string' ? rawBeat['id'].trim() : '';
        let id = mintUniqueId(preferredId, allIds, counter);
        while (batchIds.has(id)) {
          id = mintUniqueId('', allIds, counter);
        }
        const parsed = StoryBeatSchema.safeParse({ ...rawBeat, id });
        if (!parsed.success) {
          warnings.push(`Revise insertAfter skipped invalid beat (requested id "${preferredId}")`);
          continue;
        }
        batchIds.add(id);
        newEntries.push([id, canonicalizeBeat(parsed.data)]);
      }
      if (newEntries.length === 0) continue;

      const entries = Array.from(byId.entries());
      let insertAt = entries.length;
      if (afterId === null) {
        insertAt = 0;
      } else if (afterId !== '') {
        const foundIdx = entries.findIndex(([key]) => key === afterId);
        if (foundIdx >= 0) {
          insertAt = foundIdx + 1;
        } else {
          warnings.push(`Revise insertAfter unknown afterId "${afterId}" (appended at end)`);
        }
      }
      entries.splice(insertAt, 0, ...newEntries);
      byId = new Map(entries);
    } else {
      warnings.push(`Revise ignored unsupported op "${String(opName)}"`);
    }
  }

  return Array.from(byId.values());
}

/** Legacy full-array response with explicit `deletedBeatIds` deletions honored. */
function applyLegacyRevisionBeats(
  original: readonly StoryBeat[],
  rawBeats: unknown,
  rawDeletedIds: unknown,
): { beats: StoryBeat[]; preservedCount: number } {
  const originalNonCamera = original.filter((b) => b.kind !== 'camera');
  const explicitDeleted = new Set(
    Array.isArray(rawDeletedIds)
      ? rawDeletedIds
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter((s) => s !== '')
      : [],
  );
  if (!Array.isArray(rawBeats) || rawBeats.length === 0) {
    if (explicitDeleted.size > 0) {
      return {
        beats: originalNonCamera.filter((b) => !explicitDeleted.has(b.id)),
        preservedCount: 0,
      };
    }
    return { beats: [...originalNonCamera], preservedCount: 0 };
  }

  const originalById = new Map(originalNonCamera.map((b) => [b.id, b]));
  const allIds = new Set(original.map((b) => b.id));
  const counter = { seq: 0 };
  const seen = new Set<string>();
  const out: StoryBeat[] = [];
  let preservedCount = 0;

  for (const entry of rawBeats) {
    if (!isRecord(entry)) continue;
    if (entry['kind'] === 'camera') continue;
    const rawId = typeof entry['id'] === 'string' ? entry['id'].trim() : '';
    if (rawId !== '' && explicitDeleted.has(rawId)) {
      // Explicitly deleted: never splice back even if present in `beats`.
      seen.add(rawId);
      continue;
    }
    if (rawId !== '' && seen.has(rawId)) continue;

    if (rawId !== '' && originalById.has(rawId)) {
      const orig = originalById.get(rawId);
      if (orig === undefined) continue;
      const parsed = StoryBeatSchema.safeParse({ ...entry, id: rawId });
      seen.add(rawId);
      if (parsed.success) {
        const canonical = canonicalizeBeat(parsed.data);
        // Keep the exact original object (and `voice` reference) when unchanged.
        out.push(JSON.stringify(canonical) === JSON.stringify(orig) ? orig : canonical);
      } else {
        out.push(orig);
        preservedCount += 1;
      }
      continue;
    }

    const id = mintUniqueId(rawId, allIds, counter);
    const parsed = StoryBeatSchema.safeParse({ ...entry, id });
    if (parsed.success) {
      seen.add(id);
      out.push(canonicalizeBeat(parsed.data));
    }
  }

  // Re-insert omitted originals EXCEPT explicitly deleted ids.
  for (const orig of originalNonCamera) {
    if (seen.has(orig.id) || explicitDeleted.has(orig.id)) continue;
    out.push(orig);
    seen.add(orig.id);
    preservedCount += 1;
  }

  const beats = out.length > 0 ? out : originalNonCamera.filter((b) => !explicitDeleted.has(b.id));
  return { beats, preservedCount };
}

function stripDerivedVoiceFields(beat: StoryBeat): StoryBeat {
  if (beat.kind !== 'say') return beat;
  const v = beat.voice;
  if (v === undefined) return beat;
  const {
    textOverride: _textOverride,
    ttsCaption: _ttsCaption,
    ttsSpeed: _ttsSpeed,
    ttsSpecialScene: _ttsSpecialScene,
    ...baseVoice
  } = v;
  return { ...beat, voice: baseVoice };
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  return error instanceof LlmAbortError || (error instanceof Error && error.name === 'AbortError');
}

/** Revise a `StoryScript` via LLM incremental ops, strip camera beats, repair, re-translate dirty lines, re-lint. */
export async function reviseBandoriStory(options: ReviseStoryOptions): Promise<ReviseStoryResult> {
  const { story, instruction, llm } = options;
  if (options.signal?.aborted) throw new LlmAbortError();
  const messages = buildReviseMessages(story, instruction, options.personas);
  const { data, response } = await llm.completeJson<{
    title?: unknown;
    ops?: unknown;
    beats?: unknown;
    deletedBeatIds?: unknown;
  }>({
    messages,
    stage: 'revise',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (options.signal?.aborted) throw new LlmAbortError();

  const nextTitle =
    typeof data?.title === 'string' && data.title.trim() !== '' ? data.title.trim() : story.title;
  const warnings: string[] = [];
  const originalNonCamera = story.beats.filter((b) => b.kind !== 'camera');
  const originalById = new Map(originalNonCamera.map((b) => [b.id, b]));

  let candidateBeats: StoryBeat[];
  let preservedCount = 0;
  if (Array.isArray(data?.ops)) {
    candidateBeats = applyRevisionOps(originalNonCamera, data.ops, warnings);
  } else {
    const legacy = applyLegacyRevisionBeats(originalNonCamera, data?.beats, data?.deletedBeatIds);
    candidateBeats = legacy.beats;
    preservedCount = legacy.preservedCount;
  }

  const candidate = StoryScriptSchema.safeParse({
    ...story,
    title: nextTitle,
    beats: candidateBeats,
  });
  if (!candidate.success) {
    warnings.push(
      `Revised story failed schema validation (${candidate.error.issues[0]?.message ?? 'invalid'}); kept original beats`,
    );
  }
  const validatedRoot = candidate.success ? candidate.data : { ...story, title: nextTitle };
  let finalStory: StoryScript = {
    ...validatedRoot,
    title: nextTitle,
    beats: candidate.success ? candidateBeats : originalNonCamera,
  };

  const lintOptions: BandoriLinterOptions = {
    language: finalStory.language,
    era: finalStory.meta.era,
    maxOnStage: 2,
    allowEnsembleWide: false,
    ...options.lintOptions,
  };

  const repairsApplied: string[] =
    preservedCount > 0 ? [`Preserved ${preservedCount} omitted or malformed original beat(s)`] : [];
  // Deterministic repair runs regardless of lint.ok (also fixes WARN-level rules),
  // iterating to a fixed point so a second repair pass is a clean no-op.
  for (let pass = 0; pass < 4; pass += 1) {
    const before = JSON.stringify(finalStory);
    const repaired = repairStoryScriptDeterministically(finalStory, lintOptions);
    if (repaired.applied.length === 0) break;
    repairsApplied.push(...repaired.applied);
    finalStory = repaired.story;
    if (JSON.stringify(finalStory) === before) break;
  }

  // Dirty `say` beats: newly inserted or `body` / `speakerId` changed vs original.
  const dirtyIds: string[] = [];
  for (const beat of finalStory.beats) {
    if (beat.kind !== 'say') continue;
    const orig = originalById.get(beat.id);
    // Include split pieces / cleared overrides: any piece that lost a previously-present
    // `textOverride` (or is new after split) is retranslated in this same post-repair pass.
    const lostOverride =
      (beat.voice?.textOverride ?? '').trim() === '' &&
      orig !== undefined &&
      orig.kind === 'say' &&
      (orig.voice?.textOverride ?? '').trim() !== '' &&
      !isSilenceBeat(beat.body);
    const dirty =
      orig === undefined ||
      orig.kind !== 'say' ||
      orig.body !== beat.body ||
      orig.speakerId !== beat.speakerId ||
      lostOverride;
    if (dirty) dirtyIds.push(beat.id);
  }

  const ttsUntranslatedBeatIds: string[] = [];
  let mergedStory = finalStory;
  if (dirtyIds.length > 0) {
    if (options.signal?.aborted) throw new LlmAbortError();
    const dirtySet = new Set(dirtyIds);
    // Strip stale `textOverride` / text-derived direction on dirty beats FIRST so
    // a failed translation can never read old Japanese over new Chinese text.
    const strippedStory: StoryScript = {
      ...finalStory,
      beats: finalStory.beats.map((b) => (dirtySet.has(b.id) ? stripDerivedVoiceFields(b) : b)),
    };

    let translatedMap = new Map<string, StoryBeat>();
    let reportedFailed = new Set<string>();
    try {
      const translated = options.translateDirtyLines
        ? await options.translateDirtyLines({
            story: strippedStory,
            beatIds: dirtyIds,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.ttsVariant === undefined ? {} : { ttsVariant: options.ttsVariant }),
          })
        : await attachJapaneseTtsDirection({
            llm,
            story: strippedStory,
            onlyBeatIds: dirtyIds,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.ttsVariant === undefined ? {} : { ttsVariant: options.ttsVariant }),
          }).then((res) => ({ story: res.story, failedBeatIds: res.failedBeatIds }));

      for (const b of translated.story.beats) {
        if (b.kind === 'say') translatedMap.set(b.id, b);
      }
      reportedFailed = new Set(translated.failedBeatIds ?? []);
    } catch (error) {
      if (isAbortLike(error, options.signal)) {
        throw options.signal?.reason instanceof Error ? options.signal.reason : error;
      }
      warnings.push(
        `Revised line translation threw (${error instanceof Error ? error.message : String(error)}); affected lines left untranslated`,
      );
      reportedFailed = new Set(dirtyIds);
      translatedMap = new Map();
    }

    const mergedBeats = strippedStory.beats.map((beat) => {
      if (!dirtySet.has(beat.id) || beat.kind !== 'say') return beat;
      const found = translatedMap.get(beat.id);
      const candidateText =
        found !== undefined && found.kind === 'say' ? (found.voice?.textOverride ?? '').trim() : '';
      if (
        candidateText !== '' &&
        !reportedFailed.has(beat.id) &&
        found !== undefined &&
        found.kind === 'say' &&
        found.voice !== undefined
      ) {
        return { ...beat, voice: { ...found.voice, textOverride: candidateText } };
      }
      ttsUntranslatedBeatIds.push(beat.id);
      return beat;
    });
    mergedStory = { ...finalStory, beats: mergedBeats };
  }

  for (const beatId of ttsUntranslatedBeatIds) {
    warnings.push(
      `TTS untranslated for revised beat ${beatId}: left textOverride empty (no stale audio)`,
    );
  }

  const lint = lintStoryScript(mergedStory, lintOptions);

  return {
    story: mergedStory,
    lint,
    repairsApplied,
    model: response.model,
    warnings,
    ttsUntranslatedBeatIds,
  };
}
