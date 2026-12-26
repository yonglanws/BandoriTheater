/**
 * Iterative tool-calling Agent story harness for BandoriTheater.
 *
 * Uses a JSON ReAct action envelope over `llm.completeJson` so it works
 * identically across OpenAI-compatible proxies, Gemini, DeepSeek, Kimi, and
 * deterministic mock tests. Enforces all BandoriTheater invariants:
 *   - NO `camera` beats (fixed 1.0× full stage)
 *   - Max 2 simultaneous onstage characters (solo slot 4 / duo slots 3, 7)
 *   - 19-rule `BandoriOfficialLinter` + deterministic repair before finalize
 */
import { getBandProfile } from '../../common/bandori/bands.js';
import { CHARACTER_PROFILES, getCharacterProfile } from '../../common/bandori/characters.js';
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
import { isAbortError, LlmJsonError, type LlmClient, type LlmMessage } from './llmClient.js';
import {
  actingPersonaPrompt,
  dialoguePersonaPrompt,
  personaForCharacter,
  type PersonaEntry,
} from './personas.js';
import { reviewBandoriStory } from './polish.js';
import type { StoryLanguage } from './prompts.js';
import { canonicalSpeakerLabel, canonicalizeSayBeat } from './speakerIdentity.js';
import { extractPromptMentionedModels } from './staged.js';
import { formatRagSectionsForPrompt, type BandoriRagRetriever } from '../rag/retriever.js';

export interface AgentToolSpec {
  readonly name: string;
  readonly description: string;
}

export const BANDORI_AGENT_TOOLS: readonly AgentToolSpec[] = [
  {
    name: 'lookup_character',
    description:
      'Find Bandori characters (45 canonical) and inspect their persona card & acting note.',
  },
  {
    name: 'inspect_character_expressions',
    description: 'Inspect valid Live2D motions and expressions for a character/costume.',
  },
  {
    name: 'recommend_acting_for_lines',
    description:
      'Recommend restrained/classic motion & expression pairings for sample dialogue lines.',
  },
  {
    name: 'search_assets',
    description: 'Search backgrounds, bgm, se, or outfits in the loaded catalog.',
  },
  {
    name: 'search_official_corpus',
    description:
      'Query BandoriTheater RAG (mode=search|expand|list_stories; search returns items[] with scenarioId + global ordinal for expand) for canon scenes, dialogue, lore, and directing precedents.',
  },
  {
    name: 'save_story_draft',
    description:
      'Store a complete `bandori.story-script/1` JSON draft (camera beats stripped automatically).',
  },
  {
    name: 'inspect_story_draft',
    description: 'Inspect a compact summary of the current saved draft.',
  },
  {
    name: 'patch_story_draft',
    description: 'Patch title or specific beats by id inside the saved draft.',
  },
  {
    name: 'validate_story_draft',
    description:
      'Run the 19-rule BandoriOfficialLinter + optional deterministic repair on the saved draft.',
  },
  {
    name: 'submit_director_review',
    description: 'Run an independent Live2D director review pass over the saved draft.',
  },
  {
    name: 'finalize_story_draft',
    description: 'Finalize the validated draft and end the agent loop (requires clean lint).',
  },
];

export interface AgentTraceStep {
  readonly step: number;
  readonly tool: string;
  readonly ok: boolean;
  readonly summary: string;
}

export interface AgentStoryOptions {
  readonly prompt: string;
  readonly llm: LlmClient;
  readonly catalog: FullAssetCatalog;
  readonly personas?: readonly PersonaEntry[];
  readonly ragRetriever?: BandoriRagRetriever;
  readonly language?: StoryLanguage;
  readonly bandIds?: readonly number[];
  readonly targetDurationSec?: number;
  readonly cacheRoot?: string;
  readonly maxSteps?: number;
  readonly storyId?: string;
  readonly signal?: AbortSignal;
}

export interface AgentStoryResult {
  readonly story: StoryScript;
  readonly lint: LintReport;
  readonly trace: readonly AgentTraceStep[];
  readonly warnings: readonly string[];
  readonly steps: number;
}

interface AgentActionEnvelope {
  readonly thought?: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  readonly done?: boolean;
  readonly story?: unknown;
}

function finiteIntArg(value: unknown, fallback: number, min: number, max: number): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function stripCameraAndRepair(
  raw: unknown,
  lintOptions: BandoriLinterOptions,
  resolveLintOptions?: (story: StoryScript) => BandoriLinterOptions,
): {
  story: StoryScript;
  lint: LintReport;
  repairs: string[];
  droppedNonCamera: number;
} | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawBeats = Array.isArray(obj['beats']) ? obj['beats'] : [];
  const filteredBeats: StoryBeat[] = [];
  let droppedNonCamera = 0;
  for (const b of rawBeats) {
    if (typeof b !== 'object' || b === null) {
      droppedNonCamera += 1;
      continue;
    }
    const rec = b as Record<string, unknown>;
    if (rec['kind'] === 'camera') continue;
    const parsed = StoryBeatSchema.safeParse(rec);
    if (parsed.success) {
      filteredBeats.push(
        parsed.data.kind === 'say' ? canonicalizeSayBeat(parsed.data) : parsed.data,
      );
    } else {
      droppedNonCamera += 1;
    }
  }
  // A story draft must contain dialogue — never treat a lone `wait` beat as a valid story.
  if (!filteredBeats.some((b) => b.kind === 'say')) return null;

  const parsedStory = StoryScriptSchema.safeParse({
    ...obj,
    beats: filteredBeats,
  });
  if (!parsedStory.success) return null;
  let story = parsedStory.data;
  const effectiveLint = resolveLintOptions ? resolveLintOptions(story) : lintOptions;
  let lint = lintStoryScript(story, effectiveLint);
  let repairs: string[] = [];
  if (!lint.ok) {
    const fixed = repairStoryScriptDeterministically(story, effectiveLint);
    story = fixed.story;
    repairs = [...fixed.applied];
    lint = lintStoryScript(story, effectiveLint);
  }
  return { story, lint, repairs, droppedNonCamera };
}

export async function generateAgentBandoriStory(
  options: AgentStoryOptions,
): Promise<AgentStoryResult> {
  const maxSteps =
    options.maxSteps !== undefined && Number.isFinite(options.maxSteps)
      ? Math.max(2, Math.min(20, Math.floor(options.maxSteps)))
      : 10;
  const language: StoryLanguage = options.language ?? 'cn';
  const personas = options.personas ?? [];
  const trace: AgentTraceStep[] = [];
  const warnings: string[] = [];
  const lintOptions: BandoriLinterOptions = {
    language,
    maxOnStage: 2,
    allowEnsembleWide: false,
    ...(options.catalog.backgrounds.length > 0
      ? { validBgIds: options.catalog.backgrounds.map((b) => b.bgId) }
      : {}),
    ...(options.catalog.bgm.length > 0
      ? { validBgmIds: options.catalog.bgm.map((b) => b.id) }
      : {}),
  };

  const lintOptionsForStory = (story: StoryScript): BandoriLinterOptions => {
    const validCostumes: Record<number, readonly string[]> = {};
    const allowedMotions: Record<number, readonly string[]> = {};
    const allowedExpressions: Record<number, readonly string[]> = {};
    const allModels = Object.values(options.catalog.models ?? {});
    for (const c of story.appearCharacters) {
      const costumes = options.catalog.outfits
        .filter((o) => o.characterId === c.characterId)
        .map((o) => o.bundleKey);
      if (costumes.length > 0) validCostumes[c.characterId] = costumes;
      const manifest =
        options.catalog.models?.[c.costumeType] ??
        allModels.find((m) => m.characterId === c.characterId && m.bundleKey === c.costumeType);
      if (manifest !== undefined) {
        allowedMotions[c.characterId] = manifest.motions;
        allowedExpressions[c.characterId] = manifest.expressions.includes('default')
          ? manifest.expressions
          : ['default', ...manifest.expressions];
      }
    }
    return {
      ...lintOptions,
      ...(Object.keys(validCostumes).length > 0 ? { validCostumes } : {}),
      ...(Object.keys(allowedMotions).length > 0 ? { allowedMotions } : {}),
      ...(Object.keys(allowedExpressions).length > 0 ? { allowedExpressions } : {}),
    };
  };

  const ensureLintClean = (story: StoryScript): { story: StoryScript; lint: LintReport } => {
    const effective = lintOptionsForStory(story);
    let lint = lintStoryScript(story, effective);
    if (!lint.ok) {
      const fixed = repairStoryScriptDeterministically(story, effective);
      story = fixed.story;
      lint = lintStoryScript(story, effective);
    }
    return { story, lint };
  };

  const validateDraft = (raw: unknown) =>
    stripCameraAndRepair(raw, lintOptions, lintOptionsForStory);

  let draft: StoryScript | null = null;
  let finalized = false;

  const executeTool = async (
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; result: unknown; summary: string }> => {
    switch (tool) {
      case 'lookup_character': {
        const q = String(args['query'] ?? '')
          .trim()
          .toLowerCase();
        const limit = finiteIntArg(args['limit'], 6, 1, 12);
        const matches = CHARACTER_PROFILES.filter(
          (p) =>
            q === '' ||
            p.name.cn.replace(/\s+/g, '').toLowerCase().includes(q) ||
            p.name.jp.replace(/\s+/g, '').toLowerCase().includes(q) ||
            p.name.en.toLowerCase().includes(q) ||
            (getBandProfile(p.bandId)?.name.en.toLowerCase().includes(q) ?? false),
        ).slice(0, limit);
        const contextText = `${String(args['query'] ?? '')} ${options.prompt}`;
        const rows = matches.map((p) => {
          const card = personaForCharacter(personas, p.id, { contextText });
          return {
            id: p.id,
            name: p.name.cn,
            band: getBandProfile(p.bandId)?.name.cn ?? String(p.bandId),
            personaSummary: card?.summary ?? p.speakingStyle,
            acting: card?.structured.actingProfile,
            briefPrompt:
              card !== undefined
                ? dialoguePersonaPrompt(personas, [p.id], {
                    maxCharsPerChar: 700,
                    contextText,
                  })
                : undefined,
          };
        });
        return { ok: true, result: rows, summary: `matched ${rows.length} character(s)` };
      }
      case 'inspect_character_expressions': {
        const costume = String(args['costumeType'] ?? '').trim();
        const manifest = costume !== '' ? options.catalog.models?.[costume] : undefined;
        return {
          ok: true,
          result: {
            costumeType: costume,
            motions: manifest?.motions ?? [
              'idle01',
              'nf01',
              'nf02',
              'nnf01',
              'nnf02',
              'smile01',
              'sad01',
              'serious01',
            ],
            expressions: manifest?.expressions ?? [
              'default',
              'smile01',
              'sad01',
              'serious01',
              'surprised01',
            ],
          },
          summary: manifest
            ? `manifest loaded (${manifest.motions.length} motions)`
            : 'default clip list',
        };
      }
      case 'recommend_acting_for_lines': {
        const items = Array.isArray(args['items']) ? args['items'] : [];
        const out = items.slice(0, 12).map((raw) => {
          const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
          const cid = finiteIntArg(r['characterId'], 36, 1, 1000);
          const text = String(r['text'] ?? '');
          const isModern = cid >= 36 && cid <= 40 ? true : cid >= 337;
          const motion = /[？?]|……/.test(text)
            ? isModern
              ? 'nnf02'
              : 'nf04'
            : /！|!|笑|开心|高兴/.test(text)
              ? 'smile01'
              : /难过|对不起|哭/.test(text)
                ? 'sad01'
                : isModern
                  ? 'nnf01'
                  : 'nf01';
          const expr = /难过|哭/.test(text) ? 'sad01' : /！|!/.test(text) ? 'smile01' : 'default';
          return { characterId: cid, motionName: motion, expressionName: expr };
        });
        return { ok: true, result: out, summary: `recommended ${out.length} acting cue(s)` };
      }
      case 'search_assets': {
        const kind = String(args['kind'] ?? 'backgrounds');
        const q = String(args['query'] ?? '')
          .trim()
          .toLowerCase();
        const limit = finiteIntArg(args['limit'], 10, 1, 20);
        if (kind === 'bgm') {
          const items = options.catalog.bgm
            .filter(
              (b) =>
                q === '' ||
                b.id.toLowerCase().includes(q) ||
                (b.title.cn ?? b.title.jp).toLowerCase().includes(q),
            )
            .slice(0, limit);
          return { ok: true, result: items, summary: `${items.length} bgm` };
        }
        if (kind === 'se') {
          const items = options.catalog.se
            .filter(
              (s) =>
                q === '' ||
                s.id.toLowerCase().includes(q) ||
                s.descriptionCn.toLowerCase().includes(q),
            )
            .slice(0, limit);
          return { ok: true, result: items, summary: `${items.length} se` };
        }
        if (kind === 'outfits') {
          const cid = finiteIntArg(args['characterId'], 0, 0, 1000);
          const items = options.catalog.outfits
            .filter(
              (o) =>
                (cid <= 0 || o.characterId === cid) &&
                (q === '' || o.bundleKey.toLowerCase().includes(q)),
            )
            .slice(0, limit);
          return { ok: true, result: items, summary: `${items.length} outfits` };
        }
        const items = options.catalog.backgrounds
          .filter(
            (b) =>
              q === '' || b.bgId.toLowerCase().includes(q) || b.labelCn.toLowerCase().includes(q),
          )
          .slice(0, limit);
        return { ok: true, result: items, summary: `${items.length} backgrounds` };
      }
      case 'search_official_corpus': {
        if (options.ragRetriever === undefined) {
          return { ok: false, result: { error: 'RAG retriever unavailable' }, summary: 'rag off' };
        }
        const mode = String(args['mode'] ?? 'search');
        if (mode === 'list_stories') {
          const stories = options.ragRetriever.listStories({
            query: String(args['query'] ?? ''),
            limit: finiteIntArg(args['limit'], 15, 1, 100),
          });
          return { ok: true, result: stories, summary: `${stories.length} stories` };
        }
        if (mode === 'expand') {
          const scenarioId = String(args['scenarioId'] ?? '').trim();
          const ordinal = finiteIntArg(args['ordinal'], -1, 0, 100_000_000);
          if (scenarioId === '' || ordinal < 0) {
            return {
              ok: false,
              result: { error: 'expand requires scenarioId and a non-negative integer ordinal' },
              summary: 'invalid expand args',
            };
          }
          const records = options.ragRetriever.expandScenario(scenarioId, ordinal, 1);
          return {
            ok: true,
            result: records.map((r) => ({
              id: r.id,
              scenarioId: r.metadata.scenarioId ?? scenarioId,
              ordinal: r.ordinal,
              text: r.text.slice(0, 600),
            })),
            summary: `expanded ${records.length} chunk(s)`,
          };
        }
        const retrieved = await options.ragRetriever.retrieve({
          prompt: String(args['query'] ?? options.prompt),
          stage: 'script',
          maxChunks: finiteIntArg(args['topK'], 5, 1, 8),
          maxCharBudget: 3000,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        return {
          ok: true,
          result: {
            mode: retrieved.mode,
            rerankMode: retrieved.rerankMode,
            items: retrieved.items.slice(0, 12).map((item) => ({
              id: item.id,
              scenarioId: item.scenarioId,
              ordinal: item.ordinal,
              sourceKind: item.sourceKind,
              score: item.score,
              text: item.text.slice(0, 500),
            })),
            formatted: formatRagSectionsForPrompt(retrieved.sections, { maxCharsPerSection: 1000 }),
          },
          summary: `${retrieved.selectedCount} hits (${retrieved.mode})`,
        };
      }
      case 'save_story_draft': {
        const res = validateDraft(args['story']);
        if (res === null) {
          return {
            ok: false,
            result: { error: 'Invalid StoryScript JSON or draft contains no valid say beats' },
            summary: 'invalid draft',
          };
        }
        if (res.droppedNonCamera > 0) {
          warnings.push(
            `Draft dropped ${res.droppedNonCamera} malformed non-camera beat(s) on save.`,
          );
        }
        draft = res.story;
        return {
          ok: true,
          result: {
            id: draft.id,
            title: draft.title,
            beatCount: draft.beats.length,
            droppedNonCameraBeats: res.droppedNonCamera,
            errors: res.lint.errorCount,
            warnings: res.lint.warnCount,
            repairs: res.repairs,
          },
          summary: `saved ${draft.beats.length} beats (${res.lint.errorCount} err)`,
        };
      }
      case 'inspect_story_draft': {
        if (draft === null)
          return { ok: false, result: { error: 'No draft saved' }, summary: 'no draft' };
        return {
          ok: true,
          result: {
            id: draft.id,
            title: draft.title,
            cast: draft.appearCharacters.map((c) => `${c.characterId}:${c.displayName ?? ''}`),
            beats: draft.beats.slice(0, 60).map((b) => ({
              id: b.id,
              kind: b.kind,
              ...(b.kind === 'say' ? { speaker: b.displayName, body: b.body } : {}),
            })),
          },
          summary: `inspected ${draft.beats.length} beats`,
        };
      }
      case 'patch_story_draft': {
        if (draft === null)
          return { ok: false, result: { error: 'No draft saved' }, summary: 'no draft' };
        const patchMap = new Map<string, Record<string, unknown>>();
        if (Array.isArray(args['patches'])) {
          for (const p of args['patches']) {
            if (
              typeof p === 'object' &&
              p !== null &&
              typeof (p as Record<string, unknown>)['id'] === 'string'
            ) {
              patchMap.set(
                String((p as Record<string, unknown>)['id']),
                p as Record<string, unknown>,
              );
            }
          }
        }
        let patched = 0;
        const nextBeats = draft.beats.map((b) => {
          const patch = patchMap.get(b.id);
          if (patch === undefined || patch['kind'] === 'camera') return b;
          const parsed = StoryBeatSchema.safeParse({ ...b, ...patch, id: b.id });
          if (parsed.success) {
            patched += 1;
            return parsed.data.kind === 'say' ? canonicalizeSayBeat(parsed.data) : parsed.data;
          }
          return b;
        });
        draft = {
          ...draft,
          ...(typeof args['title'] === 'string' && args['title'].trim() !== ''
            ? { title: args['title'].trim() }
            : {}),
          beats: nextBeats,
        };
        return { ok: true, result: { patched }, summary: `patched ${patched} beat(s)` };
      }
      case 'validate_story_draft': {
        if (draft === null)
          return { ok: false, result: { error: 'No draft saved' }, summary: 'no draft' };
        const effective = lintOptionsForStory(draft);
        let lint = lintStoryScript(draft, effective);
        if (!lint.ok && args['repair'] !== false) {
          const fixed = repairStoryScriptDeterministically(draft, effective);
          draft = fixed.story;
          lint = lintStoryScript(draft, effective);
        }
        return {
          ok: lint.ok,
          result: {
            ok: lint.ok,
            errorCount: lint.errorCount,
            warningCount: lint.warnCount,
            diagnostics: lint.diagnostics.slice(0, 15),
          },
          summary: `${lint.errorCount} errors, ${lint.warnCount} warnings`,
        };
      }
      case 'submit_director_review': {
        if (draft === null)
          return { ok: false, result: { error: 'No draft saved' }, summary: 'no draft' };
        const rev = await reviewBandoriStory({
          story: draft,
          personas,
          lintOptions: lintOptionsForStory(draft),
          contextText: options.prompt,
          ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
          llm: options.llm,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        draft = rev.story;
        return {
          ok: rev.lint.ok,
          result: {
            appliedPatches: rev.appliedPatches,
            note: rev.note,
            errors: rev.lint.errorCount,
          },
          summary: `director patched ${rev.appliedPatches}`,
        };
      }
      case 'finalize_story_draft': {
        if (draft === null)
          return { ok: false, result: { error: 'No draft saved' }, summary: 'no draft' };
        const checked = ensureLintClean(draft);
        draft = checked.story;
        if (!checked.lint.ok) {
          return {
            ok: false,
            result: {
              error: 'Draft still has unresolved lint ERRORs; fix or re-save it before finalizing',
              errorCount: checked.lint.errorCount,
              diagnostics: checked.lint.diagnostics
                .filter((d) => d.severity === 'ERROR')
                .slice(0, 10),
            },
            summary: `finalize blocked (${checked.lint.errorCount} err)`,
          };
        }
        finalized = true;
        return { ok: true, result: { id: draft.id }, summary: 'finalized' };
      }
      default:
        return {
          ok: false,
          result: { error: `Unknown tool: ${tool}` },
          summary: `unknown ${tool}`,
        };
    }
  };

  const actingHint =
    options.bandIds !== undefined && options.bandIds.length > 0 && personas.length > 0
      ? actingPersonaPrompt(
          personas,
          CHARACTER_PROFILES.filter((c) => options.bandIds!.includes(c.bandId)).map((c) => c.id),
          { contextText: options.prompt },
        )
      : '';

  const targetDuration =
    options.targetDurationSec !== undefined &&
    Number.isFinite(options.targetDurationSec) &&
    options.targetDurationSec > 0
      ? Math.round(options.targetDurationSec)
      : undefined;

  const toolMenu = BANDORI_AGENT_TOOLS.map((t) => `- ${t.name}: ${t.description}`).join('\n');
  const system = [
    'You are the autonomous BandoriTheater script agent.',
    'On each turn, respond with ONE JSON object:',
    '- Tool call: `{ "thought": "...", "tool": "<name>", "args": { ... } }`',
    '- Finish: `{ "done": true, "story": { ...valid bandori.story-script/1 JSON... } }` (also gated by clean lint)',
    '',
    'INVARIANTS:',
    '- NEVER emit `kind: "camera"` beats (fixed 1.0× full stage).',
    '- Max 2 characters simultaneously onstage (solo slot 4, duo slots 3 & 7).',
    '- Always inspect characters/assets/corpus before drafting, save draft, validate, and finalize.',
    ...(targetDuration === undefined ? [] : [`- Target duration ~${targetDuration} seconds.`]),
    '',
    'TOOLS:',
    toolMenu,
    actingHint,
  ]
    .filter(Boolean)
    .join('\n');

  const messages: LlmMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: `Language: ${language}\nUser request: ${options.prompt}` },
  ];

  for (let step = 1; step <= maxSteps; step += 1) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('Agent aborted');
    let data: AgentActionEnvelope;
    try {
      const completed = await options.llm.completeJson<AgentActionEnvelope>({
        messages,
        stage: 'agent',
        temperature: 0.45,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      data = completed.data;
    } catch (error) {
      if (isAbortError(error, options.signal)) throw error;
      if (!(error instanceof LlmJsonError) && (error as Error | null)?.name !== 'LlmJsonError') {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Agent step ${step} LLM JSON invalid: ${message.slice(0, 100)}`);
      trace.push({
        step,
        tool: 'llm_response',
        ok: false,
        summary: `invalid LLM response: ${message.slice(0, 80)}`,
      });
      messages.push({
        role: 'user',
        content:
          'Your previous response was not a valid JSON action. Reply with ONE JSON object containing either `tool` and `args`, or `done: true`.',
      });
      continue;
    }

    if (data !== null && typeof data === 'object' && data.done === true) {
      const candidate =
        data.story !== undefined ? (validateDraft(data.story)?.story ?? null) : draft;
      if (candidate !== null) {
        const checked = ensureLintClean(candidate);
        if (checked.lint.ok) {
          draft = checked.story;
          trace.push({ step, tool: 'done', ok: true, summary: 'completed via done envelope' });
          finalized = true;
          break;
        }
        draft = checked.story;
        trace.push({ step, tool: 'done', ok: false, summary: 'done rejected by lint gate' });
        messages.push({ role: 'assistant', content: JSON.stringify({ done: true }) });
        messages.push({
          role: 'user',
          content: `TOOL_RESULT(done): ${JSON.stringify({
            ok: false,
            error: 'Draft still has lint ERRORs; fix or save a corrected draft first',
            errorCount: checked.lint.errorCount,
            diagnostics: checked.lint.diagnostics
              .filter((d) => d.severity === 'ERROR')
              .slice(0, 10),
          })}`,
        });
        continue;
      }
      trace.push({ step, tool: 'done', ok: false, summary: 'done had no valid draft' });
      messages.push({
        role: 'user',
        content:
          'TOOL_RESULT(done): {"ok":false,"error":"Provide a valid story via save_story_draft or done.story before finishing."}',
      });
      continue;
    }

    const tool = typeof data?.tool === 'string' ? data.tool.trim() : '';
    const args =
      typeof data?.args === 'object' && data.args !== null
        ? (data.args as Record<string, unknown>)
        : {};
    if (tool === '') {
      warnings.push(`Agent step ${step} returned no tool name.`);
      trace.push({ step, tool: 'none', ok: false, summary: 'missing tool name' });
      messages.push({
        role: 'user',
        content:
          'TOOL_RESULT(none): {"ok":false,"error":"Missing tool name. Return one of the listed tools in `tool`."}',
      });
      continue;
    }

    const exec = await executeTool(tool, args);
    trace.push({ step, tool, ok: exec.ok, summary: exec.summary });
    if (finalized) break;

    messages.push({ role: 'assistant', content: JSON.stringify({ tool, args }) });
    messages.push({
      role: 'user',
      content: `TOOL_RESULT(${tool}): ${JSON.stringify(exec.result).slice(0, 3200)}`,
    });
  }

  if (draft === null) {
    // Deterministic fallback with the speaker actually placed onstage first.
    const mentions = extractPromptMentionedModels(options.prompt);
    const mentioned = mentions.characterIds.find(
      (id) => !mentions.absentCharacterIds.includes(id) && getCharacterProfile(id) !== undefined,
    );
    const defaultChar =
      (mentioned !== undefined ? getCharacterProfile(mentioned) : undefined) ??
      CHARACTER_PROFILES.find((p) => options.bandIds?.includes(p.bandId)) ??
      CHARACTER_PROFILES[0]!;
    const bg = options.catalog.backgrounds[0];
    const costumeType =
      options.catalog.outfits.find((o) => o.characterId === defaultChar.id)?.bundleKey ??
      `${String(defaultChar.id).padStart(3, '0')}_casual-2023`;
    const fallbackCandidate = parseFallback(defaultChar.id, costumeType, bg, options, language);
    const checked = ensureLintClean(fallbackCandidate);
    warnings.push('Agent exited without a valid draft; returned minimal fallback script.');
    return {
      story: checked.story,
      lint: checked.lint,
      trace,
      warnings,
      steps: trace.length,
    };
  }

  const checked = ensureLintClean(draft);
  draft = checked.story;
  const lint = checked.lint;
  if (!lint.ok) {
    warnings.push(`Agent finished with ${lint.errorCount} unresolved lint error(s).`);
  }
  return { story: draft, lint, trace, warnings, steps: trace.length };
}

function parseFallback(
  characterId: number,
  costumeType: string,
  bg: FullAssetCatalog['backgrounds'][number] | undefined,
  options: AgentStoryOptions,
  language: StoryLanguage,
): StoryScript {
  const profile = getCharacterProfile(characterId)!;
  return StoryScriptSchema.parse({
    format: 'bandori.story-script/1',
    id: options.storyId ?? `agent-${Date.now().toString(36)}`,
    title: options.prompt.slice(0, 28) || 'Bandori Story',
    language,
    meta: {
      bandIds: [profile.bandId],
      era: profile.bandId >= 45 ? 'modern_s3' : 'classic',
      source: 'ai',
      allowEnsembleWide: false,
      prompt: options.prompt,
    },
    appearCharacters: [
      {
        characterId: profile.id,
        costumeType,
        displayName: canonicalSpeakerLabel(profile.id),
      },
    ],
    initial: {
      bgId: bg?.bgId ?? 'bg00001',
      bgBundle: bg?.bundleKey ?? 'bg/scenario0',
      bgm: null,
      bgmVolume: 1,
    },
    beats: [
      {
        kind: 'layout',
        id: 'fallback-layout-1',
        layoutType: 2,
        characterId: profile.id,
        costumeType,
        sideFrom: 4,
        sideTo: 4,
      },
      {
        kind: 'say',
        id: 'say-1',
        speakerId: profile.id,
        displayName: canonicalSpeakerLabel(profile.id),
        body: '……准备好了。',
        lipSyncMode: 1,
        motions: [{ characterId: profile.id, motionName: 'idle01', expressionName: 'default' }],
      },
    ],
  });
}
