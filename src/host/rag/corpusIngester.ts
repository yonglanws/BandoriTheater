/**
 * Official GBP scenario → RAG corpus chunker (doc 05 §5.2).
 *
 * Ships its own minimal, tolerant parser for the 19-key Unity `Base` scenario
 * JSON (also accepts the flat object) so ingestion never races with the
 * native `gbpImporter`/exporter module.
 *
 * Two chunk families are emitted per episode:
 *
 * - **scene** chunks — split on `specialEffectData.effectType == 7` (BG swap)
 *   and `8` (telop); each captures the full directing arc (`bg`, `bgm` incl.
 *   `00_Muon`, `effectTags`, `nnfRatio`, `avgLineChars`).
 * - **banter** chunks — sliding 6–8 `talkData` windows (stride 3) capturing
 *   character-to-character voice, honorifics and MyGO silence rhythms.
 *
 * Every chunk text is prefixed with structured tags
 * (`[band:…] [loc:…] [bgm:…] [mood:…] [chars:…]`) so the embedding carries both
 * plot and directing grammar.
 */
import { promises as fs } from 'node:fs';
import { getBandProfile } from '../../common/bandori/bands.js';
import { getCharacterProfile } from '../../common/bandori/characters.js';
import { gbpEffectKind, type GbpEffectType } from '../../common/storySchema.js';
import type { ChunkMetadata, RagMoodBucket, RagStoryType, VectorChunk } from './vectorIndex.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_BANTER_WINDOW = 7;
export const DEFAULT_BANTER_STRIDE = 3;
export const MAX_SCENE_CHUNK_LINES = 32;
export const MIN_CHUNK_CHARS = 8;

/** Sentinel speaker ids that never map to a character profile. */
export const NPC_SPEAKER_ID = 0;
export const DUO_SPEAKER_ID = 900000;

/** GBP silence BGM sentinel (kept verbatim in metadata). */
export const SILENCE_BGM = '00_Muon';

/** `Scenarioareasample.asset` (4-line template) must never enter the corpus. */
const AREA_SAMPLE_NAME_RE = /^scenarioareasample$/i;
const AREA_SAMPLE_ID_RE = /(?:^|[-_])area[-_]?sample/i;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Thrown for malformed scenario payloads, SPA HTML fallbacks and stubs. */
export class GbpScenarioParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GbpScenarioParseError';
  }
}

// ---------------------------------------------------------------------------
// Parsed scenario shapes
// ---------------------------------------------------------------------------

export interface GbpAppearCharacter {
  readonly characterId: number;
  readonly costumeType: string;
}

export interface GbpTalkLine {
  readonly index: number;
  /** `0` = NPC / chorus, `900000` = duo, otherwise a character id. */
  readonly speakerId: number;
  readonly displayName: string;
  readonly body: string;
  readonly lipSyncMode: number;
  readonly motionNames: readonly string[];
  readonly expressionNames: readonly string[];
  readonly whenFinishCloseWindow: boolean;
  readonly hasVoice: boolean;
  readonly voiceIds: readonly string[];
  /** True when the body is wholly wrapped in `（…）` / `(...)`. */
  readonly isMonologue: boolean;
  /** Characters excluding `\n`. */
  readonly charCount: number;
  readonly lineBreaks: number;
}

export interface GbpSnippet {
  readonly actionType: number;
  readonly progressType: number;
  readonly referenceIndex: number;
  readonly delay: number;
  readonly isWaitForSkipMode: number;
}

export interface GbpLayoutCue {
  readonly type: number;
  readonly characterId: number;
  readonly sideFrom: number;
  readonly sideTo: number;
  readonly sideFromOffsetX: number;
  readonly sideToOffsetX: number;
  readonly depthType: number;
  readonly costumeType: string;
  readonly motionName: string;
  readonly expressionName: string;
  readonly moveSpeedType: number;
}

export interface GbpEffectCue {
  readonly effectType: number;
  readonly stringVal: string;
  readonly stringValSub: string;
  readonly duration: number;
  readonly animationTriggerName: string;
}

export interface GbpSoundCue {
  readonly playMode: number;
  readonly bgm: string;
  readonly se: string;
  readonly seBundleName: string;
  readonly volume: number;
  readonly duration: number;
}

export interface ParsedGbpScenario {
  readonly name: string;
  readonly scenarioSceneId: string;
  readonly storyType: number;
  readonly firstBgm: string;
  readonly firstBackground: string;
  readonly firstBackgroundBundleName: string;
  readonly appearCharacters: readonly GbpAppearCharacter[];
  readonly talkData: readonly GbpTalkLine[];
  readonly snippets: readonly GbpSnippet[];
  readonly layoutData: readonly GbpLayoutCue[];
  readonly specialEffectData: readonly GbpEffectCue[];
  readonly soundData: readonly GbpSoundCue[];
  readonly selectableCount: number;
}

export interface SceneSlice {
  readonly index: number;
  readonly talks: readonly GbpTalkLine[];
  readonly bgIds: readonly string[];
  readonly bgmIds: readonly string[];
  readonly telop: string;
  readonly effectTags: readonly string[];
}

// ---------------------------------------------------------------------------
// Tolerant primitive readers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecords(value: unknown): readonly Record<string, unknown>[] {
  return asArray(value).filter(isRecord);
}

// ---------------------------------------------------------------------------
// SPA / stub guards
// ---------------------------------------------------------------------------

/** True when a payload is the 14,451-byte Bestdori SPA HTML fallback. */
export function isSpaFallbackPayload(raw: string): boolean {
  const head = raw.slice(0, 512).trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<!doctype')
  );
}

/** Throw when `raw` looks like the SPA fallback instead of scenario JSON. */
export function assertNotSpaFallback(raw: string): void {
  if (isSpaFallbackPayload(raw)) {
    throw new GbpScenarioParseError(
      'Bestdori SPA HTML fallback detected — refusing to parse it as scenario JSON',
    );
  }
}

/** True for the 4-line `Scenarioareasample` template that must be skipped. */
export function isAreaSampleScenario(
  parsed: Pick<ParsedGbpScenario, 'name' | 'scenarioSceneId'>,
): boolean {
  return AREA_SAMPLE_NAME_RE.test(parsed.name) || AREA_SAMPLE_ID_RE.test(parsed.scenarioSceneId);
}

// ---------------------------------------------------------------------------
// Minimal scenario parser (Base wrapper or flat)
// ---------------------------------------------------------------------------

function unwrapBase(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    assertNotSpaFallback(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new GbpScenarioParseError(
        `Scenario payload is not valid JSON: ${(error as Error).message}`,
      );
    }
    return unwrapBase(parsed);
  }
  if (!isRecord(raw)) throw new GbpScenarioParseError('Scenario payload must be a JSON object');
  const base = raw['Base'];
  if (isRecord(base)) return base;
  if ('talkData' in raw || 'scenarioSceneId' in raw || 'snippets' in raw) return raw;
  throw new GbpScenarioParseError('Scenario payload has neither `Base` nor flat scenario keys');
}

function parseTalkLine(item: Record<string, unknown>, index: number): GbpTalkLine {
  const talkCharacters = asRecords(item['talkCharacters']);
  const speakerId = asNumber(talkCharacters[0]?.['characterId'], NPC_SPEAKER_ID);
  const motions = asRecords(item['motions']);
  const voices = asRecords(item['voices']);
  const body = asString(item['body']);
  const trimmed = body.trim();
  const isMonologue =
    (trimmed.startsWith('（') && trimmed.endsWith('）')) ||
    (trimmed.startsWith('(') && trimmed.endsWith(')'));
  return {
    index,
    speakerId,
    displayName: asString(item['windowDisplayName']),
    body,
    lipSyncMode: asNumber(item['lipSyncMode'], 1),
    motionNames: motions.map((motion) => asString(motion['motionName'])).filter((n) => n !== ''),
    expressionNames: motions
      .map((motion) => asString(motion['expressionName']))
      .filter((n) => n !== ''),
    whenFinishCloseWindow: asNumber(item['whenFinishCloseWindow'], 0) === 1,
    hasVoice: voices.length > 0,
    voiceIds: voices.map((voice) => asString(voice['voiceId'])).filter((id) => id !== ''),
    isMonologue,
    charCount: Array.from(body.replace(/\n/g, '')).length,
    lineBreaks: (body.match(/\n/g) ?? []).length,
  };
}

/** Parse a GBP scenario JSON payload (string, `{ Base }` wrapper or flat). */
export function parseGbpScenarioJson(raw: unknown): ParsedGbpScenario {
  const base = unwrapBase(raw);

  const talkData = asRecords(base['talkData']).map(parseTalkLine);
  const snippets: GbpSnippet[] = asRecords(base['snippets']).map((item) => ({
    actionType: asNumber(item['actionType']),
    progressType: asNumber(item['progressType']),
    referenceIndex: asNumber(item['referenceIndex']),
    delay: asNumber(item['delay']),
    isWaitForSkipMode: asNumber(item['isWaitForSkipMode']),
  }));
  const layoutData: GbpLayoutCue[] = asRecords(base['layoutData']).map((item) => ({
    type: asNumber(item['type']),
    characterId: asNumber(item['characterId']),
    sideFrom: asNumber(item['sideFrom'], 3),
    sideTo: asNumber(item['sideTo'], 4),
    sideFromOffsetX: asNumber(item['sideFromOffsetX']),
    sideToOffsetX: asNumber(item['sideToOffsetX']),
    depthType: asNumber(item['depthType']),
    costumeType: asString(item['costumeType']),
    motionName: asString(item['motionName']),
    expressionName: asString(item['expressionName']),
    moveSpeedType: asNumber(item['moveSpeedType']),
  }));
  const specialEffectData: GbpEffectCue[] = asRecords(base['specialEffectData']).map((item) => ({
    effectType: asNumber(item['effectType']),
    stringVal: asString(item['stringVal']),
    stringValSub: asString(item['stringValSub']),
    duration: asNumber(item['duration']),
    animationTriggerName: asString(item['animationTriggerName']),
  }));
  const soundData: GbpSoundCue[] = asRecords(base['soundData']).map((item) => ({
    playMode: asNumber(item['playMode']),
    bgm: asString(item['bgm']),
    se: asString(item['se']),
    seBundleName: asString(item['seBundleName']),
    volume: asNumber(item['volume'], 1),
    duration: asNumber(item['duration']),
  }));

  const name = asString(base['m_Name']);
  const scenarioSceneId = asString(base['scenarioSceneId']) || name.replace(/^Scenario/, '');

  return {
    name,
    scenarioSceneId,
    storyType: asNumber(base['storyType']),
    firstBgm: asString(base['firstBgm']),
    firstBackground: asString(base['firstBackground']),
    firstBackgroundBundleName: asString(base['firstBackgroundBundleName']),
    appearCharacters: asRecords(base['appearCharacters']).map((item) => ({
      characterId: asNumber(item['characterId']),
      costumeType: asString(item['costumeType']),
    })),
    talkData,
    snippets,
    layoutData,
    specialEffectData,
    soundData,
    selectableCount: asArray(base['selectableData']).length,
  };
}

// ---------------------------------------------------------------------------
// Scenario metadata inference
// ---------------------------------------------------------------------------

/** `main001` → `main`, `band8-010` → `band`, `event307-02` → `event`, … */
export function scenarioStoryType(scenarioId: string): RagStoryType {
  const id = scenarioId.toLowerCase();
  if (id.startsWith('main')) return 'main';
  if (id.startsWith('band')) return 'band';
  if (id.startsWith('event')) return 'event';
  if (id.includes('afterlive')) return 'afterlive';
  if (id.includes('birthday')) return 'birthday';
  return 'band';
}

/**
 * Heuristic era bucket from the scenario id.
 *
 * `band8-*` (MyGO!!!!!) and `event2xx`/`event3xx` are Season 3 era, `event345+`
 * and `main060+` are the 2026 JP-only run, everything earlier is `classic`.
 */
export function inferEraFromScenarioId(scenarioId: string): string {
  const id = scenarioId.toLowerCase();
  const bandMatch = /^band(\d+)/.exec(id);
  if (bandMatch !== null) {
    const bandNumber = Number(bandMatch[1]);
    return bandNumber >= 6 ? 'modern_s3' : 'classic';
  }
  const eventMatch = /^event(\d+)/.exec(id);
  if (eventMatch !== null) {
    const eventNumber = Number(eventMatch[1]);
    if (eventNumber >= 345) return '2026';
    if (eventNumber >= 235) return 'modern_s3';
    return 'classic';
  }
  const mainMatch = /^main(\d+)/.exec(id);
  if (mainMatch !== null) {
    return Number(mainMatch[1]) >= 60 ? 'modern_s3' : 'classic';
  }
  return 'classic';
}

const MOOD_RULES: ReadonlyArray<readonly [RegExp, RagMoodBucket]> = [
  [/lyrics_|live|ライブ|演奏|ステージ|本番/, 'live'],
  [/ごめん|さようなら|さよなら|別れ|泣|悲|さみし|寂し|loss|goodbye/i, 'melancholy'],
  [/ありがとう|がんば|頑張|約束|夢|笑顔|大丈夫|dream|smile/i, 'inspirational'],
  [/はは|うそ|冗談|おもしろ|えいえい|ハッピー|laugh/i, 'comedy'],
];

/** Deterministic mood bucket from text, band ids and effect tags. */
export function inferMoodBucket(
  text: string,
  bandIds: readonly number[],
  effectTags: readonly string[],
): RagMoodBucket {
  const haystack = `${text}\n${effectTags.join(' ')}`;
  for (const [pattern, mood] of MOOD_RULES) {
    if (pattern.test(haystack)) return mood;
  }
  if (bandIds.includes(3)) return 'comedy';
  if (bandIds.includes(45) || bandIds.includes(46)) return 'tense';
  const ellipsisCount = (text.match(/……|…/g) ?? []).length;
  const lines = Math.max(1, text.split('\n').length);
  if (ellipsisCount / lines > 0.35) return 'melancholy';
  return 'everyday';
}

// ---------------------------------------------------------------------------
// Scene slicing (split on BG swap / telop)
// ---------------------------------------------------------------------------

function effectTagFor(cue: GbpEffectCue): string {
  const effectType = cue.effectType as GbpEffectType;
  const kind =
    effectType >= 1 && effectType <= 16 ? gbpEffectKind(effectType) : `effect${cue.effectType}`;
  if (cue.stringVal !== '' && (kind === 'startEffectPrefab' || kind === 'stopEffectPrefab')) {
    return cue.stringVal;
  }
  return kind;
}

/** Walk `snippets` and cut the episode into BG-swap / telop delimited scenes. */
export function sliceScenarioScenes(parsed: ParsedGbpScenario): SceneSlice[] {
  const scenes: SceneSlice[] = [];
  let talks: GbpTalkLine[] = [];
  let bgIds: string[] = parsed.firstBackground !== '' ? [parsed.firstBackground] : [];
  let bgmIds: string[] = parsed.firstBgm !== '' ? [parsed.firstBgm] : [];
  let telop = '';
  let effectTags: string[] = [];

  const flush = (): void => {
    if (talks.length === 0) return;
    scenes.push({
      index: scenes.length,
      talks,
      bgIds: [...new Set(bgIds)],
      bgmIds: [...new Set(bgmIds)],
      telop,
      effectTags: [...new Set(effectTags)],
    });
    talks = [];
    effectTags = [];
    // Carry forward active BG/BGM across telops and scene cuts until explicitly replaced.
    bgIds = bgIds.length > 0 ? [bgIds[bgIds.length - 1]!] : [];
    bgmIds = bgmIds.length > 0 ? [bgmIds[bgmIds.length - 1]!] : [];
    telop = '';
  };

  for (const snippet of parsed.snippets) {
    if (snippet.actionType === 1) {
      const talk = parsed.talkData[snippet.referenceIndex];
      if (talk !== undefined) talks.push(talk);
      continue;
    }
    if (snippet.actionType === 6) {
      const effect = parsed.specialEffectData[snippet.referenceIndex];
      if (effect === undefined) continue;
      if (effect.effectType === 7) {
        flush();
        const bgId = effect.stringValSub || effect.stringVal;
        if (bgId !== '') bgIds = [bgId];
        continue;
      }
      if (effect.effectType === 8) {
        flush();
        telop = effect.stringVal;
        continue;
      }
      effectTags.push(effectTagFor(effect));
      continue;
    }
    if (snippet.actionType === 7) {
      const sound = parsed.soundData[snippet.referenceIndex];
      if (sound === undefined) continue;
      if (sound.bgm !== '') bgmIds.push(sound.bgm);
      if (sound.se !== '') effectTags.push(`se:${sound.se}`);
    }
  }
  flush();

  if (scenes.length === 0 && parsed.talkData.length > 0) {
    scenes.push({
      index: 0,
      talks: [...parsed.talkData],
      bgIds: [...new Set(bgIds)],
      bgmIds: [...new Set(bgmIds)],
      telop,
      effectTags: [...new Set(effectTags)],
    });
  }
  return scenes;
}

// ---------------------------------------------------------------------------
// Chunk emission
// ---------------------------------------------------------------------------

export interface CorpusIngestOptions {
  /** Text region (`cn` | `jp` | `en` | `tw` | `kr`). */
  region?: string;
  /** Era override; otherwise inferred from the scenario id. */
  era?: string;
  /** Explicit band ids; otherwise derived from the speaking characters. */
  bandIds?: readonly number[];
  /** Scenario id override (`band8-010`). */
  scenarioId?: string;
  /** Story type override (`main` | `band` | `event` | …). */
  storyType?: string;
  /** Source file label recorded in metadata. */
  sourceFile?: string;
  /** Banter window size (default 7, clamped 4..12). */
  windowSize?: number;
  /** Banter stride (default 3, clamped 1..windowSize). */
  windowStride?: number;
  /** Minimum body characters for a chunk to be emitted (default 8). */
  minChunkChars?: number;
  includeSceneChunks?: boolean;
  includeBanterChunks?: boolean;
  includeDirectingChunks?: boolean;
  /** Fallback `location` label when the scene carries no telop. */
  locationHint?: string;
}

/** A corpus chunk ready to be embedded / indexed. */
export interface CorpusChunk extends VectorChunk {
  readonly kind: 'scene' | 'banter' | 'directing';
  readonly scenarioId: string;
  readonly metadata: ChunkMetadata;
}

function uniqueNumbers(values: readonly number[]): number[] {
  return [...new Set(values)];
}

function speakerIds(talks: readonly GbpTalkLine[]): number[] {
  return uniqueNumbers(
    talks
      .map((talk) => talk.speakerId)
      .filter((id) => id !== NPC_SPEAKER_ID && id !== DUO_SPEAKER_ID && id > 0),
  );
}

/**
 * Dominant band facet: the band of the speakers that appear most often in
 * `characters` (ties resolved by first appearance).
 */
function bandIdsFor(characters: readonly number[], override?: readonly number[]): number[] {
  if (override !== undefined && override.length > 0) return uniqueNumbers([...override]);
  const counts = new Map<number, number>();
  for (const characterId of characters) {
    const profile = getCharacterProfile(characterId);
    if (profile === undefined) continue;
    counts.set(profile.bandId, (counts.get(profile.bandId) ?? 0) + 1);
  }
  let dominant: number | undefined;
  let dominantCount = 0;
  for (const [bandId, count] of counts) {
    if (count > dominantCount) {
      dominant = bandId;
      dominantCount = count;
    }
  }
  return dominant === undefined ? [] : [dominant];
}

function bandLabel(bandIds: readonly number[]): string {
  const names = bandIds
    .map((bandId) => getBandProfile(bandId)?.name.en)
    .filter((name): name is string => name !== undefined);
  return names.join(' / ');
}

function characterLabels(talks: readonly GbpTalkLine[], characterIds: readonly number[]): string {
  const labels: string[] = [];
  for (const talk of talks) {
    const label = talk.displayName.trim();
    if (label !== '' && !labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) {
    for (const characterId of characterIds) {
      const profile = getCharacterProfile(characterId);
      const name = profile?.name.cn ?? profile?.name.jp;
      if (name !== undefined && !labels.includes(name)) labels.push(name);
    }
  }
  return labels.slice(0, 8).join(',');
}

/** Build the structured `[band:…] [loc:…] [bgm:…] [mood:…] [chars:…]` header. */
export function buildEmbeddingHeader(metadata: ChunkMetadata): string {
  const tags: string[] = [];
  const bands = bandLabel(metadata.bandIds ?? []);
  if (bands !== '') tags.push(`[band:${bands}]`);
  if (metadata.location !== undefined && metadata.location !== '') {
    tags.push(`[loc:${metadata.location}]`);
  }
  const bgId = metadata.bgIds?.[0];
  if (bgId !== undefined) tags.push(`[bg:${bgId}]`);
  const bgm = metadata.bgmIds ?? [];
  if (bgm.length > 0) tags.push(`[bgm:${bgm.join('->')}]`);
  if (metadata.mood !== undefined) tags.push(`[mood:${metadata.mood}]`);
  if (metadata.era !== undefined) tags.push(`[era:${metadata.era}]`);
  const chars = typeof metadata['charLabels'] === 'string' ? metadata['charLabels'] : '';
  if (chars !== '') tags.push(`[chars:${chars}]`);
  return tags.join(' ');
}

function renderTalkLine(talk: GbpTalkLine): string {
  const name = talk.displayName.trim() || `#${talk.speakerId}`;
  const motion = talk.motionNames[0];
  const prefix = motion !== undefined && motion !== '' ? `${name}(${motion})` : name;
  return `${prefix}: ${talk.body.replace(/\r\n/g, '\n')}`;
}

function averageLineChars(talks: readonly GbpTalkLine[]): number {
  if (talks.length === 0) return 0;
  const total = talks.reduce((sum, talk) => sum + talk.charCount, 0);
  return Math.round((total / talks.length) * 10) / 10;
}

function nnfRatio(talks: readonly GbpTalkLine[]): number {
  const motions = talks.flatMap((talk) => talk.motionNames);
  if (motions.length === 0) return 0;
  const nnf = motions.filter((name) => /^nnf/i.test(name)).length;
  return Math.round((nnf / motions.length) * 100) / 100;
}

function buildMetadata(
  parsed: ParsedGbpScenario,
  talks: readonly GbpTalkLine[],
  slice: Pick<SceneSlice, 'bgIds' | 'bgmIds' | 'telop' | 'effectTags'>,
  options: CorpusIngestOptions,
  kind: CorpusChunk['kind'],
): ChunkMetadata {
  const characterIds = speakerIds(talks);
  const bandIds = bandIdsFor(characterIds, options.bandIds);
  const scenarioId = options.scenarioId ?? parsed.scenarioSceneId;
  const body = talks.map((talk) => talk.body).join('\n');
  const location = slice.telop !== '' ? slice.telop : (options.locationHint ?? '');
  const mood = inferMoodBucket(body, bandIds, slice.effectTags);
  const sourceKind =
    kind === 'banter'
      ? 'dialogue_voice'
      : kind === 'directing'
        ? 'directing_precedent'
        : 'canon_story';
  return {
    sourceKind,
    scenarioId,
    storyType: options.storyType ?? scenarioStoryType(scenarioId),
    era: options.era ?? inferEraFromScenarioId(scenarioId),
    region: options.region ?? 'jp',
    bandIds,
    characterIds,
    location,
    bgIds: slice.bgIds,
    bgmIds: slice.bgmIds,
    effectTags: slice.effectTags,
    mood,
    hasMonologue: talks.some((talk) => talk.lipSyncMode === 2 || talk.isMonologue),
    nnfRatio: nnfRatio(talks),
    avgLineChars: averageLineChars(talks),
    sourceFile: options.sourceFile ?? '',
    kind,
    charLabels: characterLabels(talks, characterIds),
    lineCount: talks.length,
  };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function chunkText(metadata: ChunkMetadata, talks: readonly GbpTalkLine[]): string {
  const header = buildEmbeddingHeader(metadata);
  const lines = talks.slice(0, MAX_SCENE_CHUNK_LINES).map(renderTalkLine);
  const truncated = talks.length > MAX_SCENE_CHUNK_LINES ? ['…'] : [];
  return [header, ...lines, ...truncated].filter((line) => line !== '').join('\n');
}

/**
 * Ingest one parsed scenario into scene + banter corpus chunks.
 *
 * Area-sample stubs are skipped (returns `[]`).
 */
export function ingestParsedScenario(
  parsed: ParsedGbpScenario,
  options: CorpusIngestOptions = {},
): CorpusChunk[] {
  if (isAreaSampleScenario(parsed)) return [];

  const scenarioId = options.scenarioId ?? parsed.scenarioSceneId;
  const minChars = options.minChunkChars ?? MIN_CHUNK_CHARS;
  const includeScene = options.includeSceneChunks ?? true;
  const includeBanter = options.includeBanterChunks ?? true;
  const includeDirecting = options.includeDirectingChunks ?? false;
  const chunks: CorpusChunk[] = [];

  const scenes = sliceScenarioScenes(parsed);

  if (includeScene) {
    for (const scene of scenes) {
      const metadata = buildMetadata(parsed, scene.talks, scene, options, 'scene');
      const text = chunkText(metadata, scene.talks);
      if (text.length < minChars) continue;
      chunks.push({
        id: `${scenarioId}#scene-${scene.index}`,
        text,
        metadata,
        kind: 'scene',
        scenarioId,
      });
    }
  }

  if (includeBanter) {
    const windowSize = clampInt(options.windowSize, DEFAULT_BANTER_WINDOW, 4, 12);
    const stride = clampInt(options.windowStride, DEFAULT_BANTER_STRIDE, 1, windowSize);
    const talks = parsed.talkData;
    for (let start = 0; start < talks.length; start += stride) {
      const window = talks.slice(start, start + windowSize);
      if (window.length === 0) break;
      const metadata = buildMetadata(
        parsed,
        window,
        { bgIds: [], bgmIds: [], telop: '', effectTags: [] },
        options,
        'banter',
      );
      const text = chunkText(metadata, window);
      if (text.length < minChars) continue;
      const end = start + window.length - 1;
      chunks.push({
        id: `${scenarioId}#banter-${start}-${end}`,
        text,
        metadata,
        kind: 'banter',
        scenarioId,
      });
      if (start + windowSize >= talks.length) break;
    }
  }

  if (includeDirecting) {
    for (const scene of scenes) {
      const motionSummary = scene.talks
        .filter((t) => t.motionNames.length > 0 || t.expressionNames.length > 0)
        .slice(0, 12)
        .map(
          (t) =>
            `${t.displayName || `#${t.speakerId}`}:m=${t.motionNames[0] ?? '-'},e=${t.expressionNames[0] ?? 'default'}${t.whenFinishCloseWindow ? ',close' : ''}`,
        )
        .join(' | ');
      if (motionSummary === '') continue;
      const metadata = buildMetadata(parsed, scene.talks, scene, options, 'directing');
      const header = buildEmbeddingHeader(metadata);
      const text = `${header}\n[directing] ${motionSummary}`;
      chunks.push({
        id: `${scenarioId}#directing-${scene.index}`,
        text,
        metadata,
        kind: 'directing',
        scenarioId,
      });
    }
  }

  return chunks;
}

/** Parse + ingest a raw scenario payload (string, `{ Base }` wrapper or flat). */
export function ingestGbpScenario(raw: unknown, options: CorpusIngestOptions = {}): CorpusChunk[] {
  return ingestParsedScenario(parseGbpScenarioJson(raw), options);
}

/** Read a scenario JSON file from disk and ingest it. */
export async function ingestGbpScenarioFile(
  filePath: string,
  options: CorpusIngestOptions = {},
): Promise<CorpusChunk[]> {
  const raw = await fs.readFile(filePath, 'utf8');
  return ingestGbpScenario(raw, { ...options, sourceFile: options.sourceFile ?? filePath });
}

/** True when `chunk` is a corpus chunk produced by this module. */
export function isCorpusChunk(chunk: VectorChunk): chunk is CorpusChunk {
  const kind = chunk.metadata.kind;
  return (
    (kind === 'scene' || kind === 'banter' || kind === 'directing') &&
    typeof chunk.metadata.scenarioId === 'string'
  );
}
