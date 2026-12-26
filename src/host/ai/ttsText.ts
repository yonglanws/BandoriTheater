/**
 * Japanese `ttsText` pairing, strict language validation, and server-54
 * Irodori (`main120_cap7`) emotion caption alignment.
 *
 * Adapted from SekaiTheater / NotesTheater:
 * - Chinese `body` is displayed as subtitles; Japanese `textOverride` is sent
 *   to Irodori TTS. NEVER feed Chinese text into Irodori.
 * - Normal scenes keep base reference timbre (`timbreLockMode: 'normal'`),
 *   expressing emotion via Japanese `ttsCaption` + speed + CFG.
 * - Cross-modal alignment adjusts stale/contradicting TTS emotions against
 *   actual Live2D motion/expression cues (`cry*`, `sad*`, `angry*`, `smile*`).
 */
import type { SayBeat, StoryScript } from '../../common/storySchema.js';
import { getCharacterProfile } from '../../common/bandori/characters.js';
import {
  extractSpeakableV5Text,
  isIrodoriV5,
  isIrodoriV5Mf,
  sanitizeV5StyleCaption,
  sanitizeV5TaggedText,
  v5StylePhraseForEmotion,
  v5TranslateRulesForVariant,
} from '../tts/irodoriV5.js';
import { isAbortError, parseJsonResponse, type LlmClient, type LlmMessage } from './llmClient.js';

export const BANG_EMOTIONS = ['平静', '开心', '生气', '伤心', '害羞', '惊讶'] as const;
export type BangEmotion = (typeof BANG_EMOTIONS)[number];

/** Japanese prosody captions aligned with server-54 `deliverables_oneshot_bang` (`main120_cap7`). */
export const DEFAULT_EMOTION_CAPTIONS: Readonly<Record<BangEmotion, string>> = {
  平静: '落ち着いた自然なトーン、明瞭な発音、穏やかなリズム',
  开心: '明るく弾む声、楽しそうな笑顔のニュアンス、少し軽やかなテンポ',
  生气: '張り詰めた強いトーン、はっきりとした語尾、やや硬い声色',
  伤心: '声を落として静かに、切なく揺れる息遣い、ゆっくりめの間',
  害羞: '少し照れた柔らかい声、わずかに揺れる語尾、控えめな息遣い',
  惊讶: 'ハッと息をのむ入り、少し高めの上ずる声、短く鋭いリズム',
};

const SIMPLIFIED_CN_ONLY_RE =
  /[这那你我他它们说么为什关开没时过给让还觉听见话问长头门车书风电云爱乐响边现]/;
const KANA_RE = /[\u3040-\u30ff]/;
const CJK_RE = /[\u4e00-\u9fff]/;

/** Strip quoted foreign fragments before language testing. */
function stripQuotedSpans(text: string): string {
  return text.replace(/[「『“"《（(][^」』”"》）)]{0,12}[」』”"》）)]/g, ' ');
}

/**
 * True when `text` is safe Japanese input for Irodori-TTS.
 * Rejects Chinese-only strings AND half-translated hybrids like `你们的歌を…`.
 */
export function isJapaneseSpeechText(text: string): boolean {
  const cleaned = text.trim();
  if (cleaned === '') return false;
  // Pure punctuation / silence beats (`……`, `！？`) are safe.
  if (!CJK_RE.test(cleaned) && !KANA_RE.test(cleaned) && !/[A-Za-z]/.test(cleaned)) {
    return true;
  }
  const core = stripQuotedSpans(cleaned);
  if (SIMPLIFIED_CN_ONLY_RE.test(core)) return false;
  if (KANA_RE.test(core)) return true;
  // Pure kanji with zero kana is risky for TTS — reject unless very short name/interjection.
  return core.replace(/[^\u4e00-\u9fff]/g, '').length <= 2;
}

const CAPTION_IDENTITY_WORDS_RE =
  /(?:男性|女性|少年|少女|老人|子供|高校生|大学生|男の子|女の子|お姉さん|お兄さん)/g;
const HAN_RE = /\p{Script=Han}/u;
const KANA_CAPTION_RE = /[ぁ-んァ-ヶ]/u;

/**
 * Sanitize TTS caption: strip age/gender/timbre identity terms that fight the
 * reference WAV, and replace non-Japanese (Han-only without kana) captions with
 * the Japanese `DEFAULT_EMOTION_CAPTIONS` prosody fallback.
 *
 * Only applied to `ttsCaption` — never to spoken `textOverride` (`isJapaneseSpeechText`).
 *
 * When `ttsVariant` is a v5 variant, routes to the v5 English `style_caption` branch:
 * no JP template fill, no `...` → `。` conversion, word/clause-boundary ≤256-token cap
 * (`''` when invalid so transport emotion/clarity fallback applies cleanly).
 *
 * Emoji note: Bandori has NO `♪`→`🎵` rewrite and NO emoji-budget function; the only emoji
 * feature is the v4-only prompt line below (gated `!v5`), and v5 transport sanitization
 * additionally strips all emoji and music notes from `textOverride`.
 */
export function sanitizeTtsCaption(
  caption: string,
  emotion?: BangEmotion,
  ttsVariant?: string,
): string {
  if (isIrodoriV5(ttsVariant)) return sanitizeV5StyleCaption(caption);
  const fallback =
    emotion !== undefined ? DEFAULT_EMOTION_CAPTIONS[emotion] : DEFAULT_EMOTION_CAPTIONS['平静'];
  const cleaned = caption
    .replace(/\b(?:male|female|boy|girl|man|woman|child|elderly|young)\b/gi, '')
    .replace(CAPTION_IDENTITY_WORDS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return fallback;
  if (HAN_RE.test(cleaned) && !KANA_CAPTION_RE.test(cleaned)) return fallback;
  return cleaned.slice(0, 96);
}

/** Infer a sensible coarse emotion from Live2D motion/expression & text cues. */
export function inferEmotionFromBeat(beat: SayBeat): BangEmotion {
  const motionHint = beat.motions
    .map((m) => `${m.motionName} ${m.expressionName}`)
    .join(' ')
    .toLowerCase();
  const body = beat.body;
  if (/cry|sad/.test(motionHint) || /泪|哭|对不起|抱歉|寂寞|难过|痛苦/.test(body)) return '伤心';
  if (/angry/.test(motionHint) || /吵|混蛋|闭嘴|可恶|怒|生气|别开玩笑/.test(body)) return '生气';
  if (/shame/.test(motionHint) || /脸红|害羞|别看|那个……/.test(body)) return '害羞';
  if (/surprised/.test(motionHint) || /[！!][？?]|[？?][！!]|えっ|欸[！?？]|真的假的/.test(body)) {
    return '惊讶';
  }
  if (/smile|odori|kime/.test(motionHint) || /开心|高兴|太好了|太棒|♪|哈哈|嘿嘿/.test(body)) {
    return '开心';
  }
  return '平静';
}

export function clampTtsSpeed(speed: number | undefined, specialScene: boolean): number {
  const raw = typeof speed === 'number' && Number.isFinite(speed) ? speed : 1;
  const min = specialScene ? 0.85 : 0.92;
  const max = specialScene ? 1.18 : 1.08;
  return Math.round(Math.min(max, Math.max(min, raw)) * 100) / 100;
}

export interface TranslatedTtsLine {
  readonly beatId: string;
  readonly jpText: string;
  readonly emotion: BangEmotion;
  readonly ttsCaption: string;
  readonly ttsSpeed: number;
  readonly specialScene: boolean;
}

export interface TranslateBatchOptions {
  readonly llm: LlmClient;
  readonly story: StoryScript;
  readonly batchSize?: number;
  readonly maxSpecialSceneRatio?: number;
  readonly pairwiseAddressHint?: string;
  readonly signal?: AbortSignal;
  /** When provided, translate only `say` beats whose `id` is in this set. */
  readonly onlyBeatIds?: readonly string[];
  readonly ttsVariant?: string;
  /** Continuation mode (`continuation_wav` + `original_text`): no auto leading delivery tag. */
  readonly continuation?: boolean;
  readonly continuationWav?: string;
  readonly originalText?: string;
}

function normalizeEmotion(raw: unknown, fallback: BangEmotion): BangEmotion {
  if (typeof raw === 'string' && (BANG_EMOTIONS as readonly string[]).includes(raw.trim())) {
    return raw.trim() as BangEmotion;
  }
  return fallback;
}

function buildCanonicalJpHonorifics(castIds: readonly number[]): string {
  const rows: string[] = [];
  const seen = new Set<string>();
  for (const id of castIds) {
    const profile = getCharacterProfile(id);
    if (!profile) continue;
    for (const h of profile.honorifics) {
      const target = getCharacterProfile(h.targetId);
      if (!target) continue;
      // Include all bandmates (even off-screen mentions like Anon -> 立希 = りっきー) and fellow cast.
      if (target.bandId !== profile.bandId && !castIds.includes(h.targetId)) continue;
      const line = `${profile.name.jp} → ${target.name.jp}: ${h.form}`;
      if (!seen.has(line)) {
        seen.add(line);
        rows.push(line);
      }
    }
  }
  return rows.join('\n');
}

export function buildTranslateMessages(
  lines: ReadonlyArray<{ beat: SayBeat; index: number }>,
  storyTitle: string,
  pairwiseAddressHint: string | undefined,
  castIds: readonly number[],
  ttsVariant?: string,
): LlmMessage[] {
  const canonicalJpHonorifics = buildCanonicalJpHonorifics(castIds);
  const items = lines.map(({ beat }) => {
    const profile = getCharacterProfile(beat.speakerId);
    const emotionHint = inferEmotionFromBeat(beat);
    return {
      beatId: beat.id,
      speaker: beat.displayName,
      jpName: profile?.name.jp ?? beat.displayName,
      firstPerson: profile?.firstPerson ?? '私',
      catchphrases: profile?.catchphrases.slice(0, 4) ?? [],
      voiceSample: profile?.voiceSample ?? '',
      style: profile?.speakingStyle ?? '',
      cn: beat.body,
      motionCue: beat.motions.map((m) => `${m.motionName}/${m.expressionName}`).join(','),
      emotionHint,
      monologue: beat.lipSyncMode === 2,
    };
  });

  const v5 = isIrodoriV5(ttsVariant);
  const system = [
    'You are a BanG Dream! GBP Japanese voice-script translator & voice director for Irodori-TTS.',
    'Translate every Chinese subtitle line into natural, spoken Japanese matching the character voice.',
    'CRITICAL RULES:',
    '- Output MUST be natural spoken Japanese WITH kana (never leave simplified Chinese characters, never pure-kanji output).',
    '- Follow the EXACT canonical JP call-names/honorifics listed below consistently across every line (e.g. Kasumi calls Tae `おたえ` and Rimi `りみりん`; Tomori calls Anon `あのんちゃん`; Anon calls Tomori `ともりん`).',
    '- Match each speaker’s authentic Japanese speech register (`voiceSample` / `style` / `catchphrases`): e.g. Arisa uses rough tsundere endings (`〜だろっ！/〜じゃねーか/〜だよ`), NOT prim `〜わ/〜わね`.',
    ...(v5
      ? []
      : [
          '- Optional Irodori inline mood emoji: add AT MOST 1 matching emoji ONLY on strong emotional lines (e.g. `😭`/`🥺` placed at the START of the clause so the opening doesn’t sound cheerful; `😆`/`😊`/`😮‍💨`/`😲`/`😠`/`🫣` sparingly; zero on calm neutral lines).',
        ]),
    '- Preserve pauses (`……`), hesitation, breathing, and emotional subtext.',
    '- Choose emotion ONLY from: 平静, 开心, 生气, 伤心, 害羞, 惊讶.',
    v5
      ? '- `ttsCaption` (sent as `style_caption`): 1–3 short English style_caption delivery phrases with clear articulation describing how to speak (never Japanese prosody, never age, gender, or voice identity).'
      : '- `ttsCaption`: 2–3 short Japanese prosody/breath phrases describing delivery ONLY (never age, gender, or voice identity).',
    '- For sad/angry lines, do NOT use bright/smiling wording.',
    '- `ttsSpeed`: 0.92–1.08 normally, 0.85–1.18 only when `specialScene: true`.',
    '- Mark `specialScene: true` on at most 1–2 climax lines per batch.',
    ...(v5 ? [v5TranslateRulesForVariant(ttsVariant)] : []),
    'Return ONE JSON object: { "lines": [{ "beatId": "...", "jpText": "...", "emotion": "...", "ttsCaption": "...", "ttsSpeed": 1.0, "specialScene": false }] }.',
  ].join('\n');

  const user = [
    `Episode: ${storyTitle}`,
    canonicalJpHonorifics
      ? `Canonical JP honorifics (MUST follow strictly):\n${canonicalJpHonorifics}`
      : '',
    pairwiseAddressHint ? `Additional address rules:\n${pairwiseAddressHint}` : '',
    'Lines to translate & direct:',
    JSON.stringify(items, null, 2),
  ]
    .filter(Boolean)
    .join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** v5 rescue prompt: English tags + English `ttsCaption` (`style_caption`), split MF vs RF. */
export function buildV5RescueSystemPrompt(variant?: string): string {
  const common =
    'Translate these BanG Dream! CN lines into 100% natural spoken JAPANESE WITH KANA (zero simplified Chinese characters!). Use lower-case English inline tags in [...] such as [calm, composed] or [tearful, trembling] (at most 4 per line), put sound tags such as [soft inhalation], [soft breathy sigh] or [laughing] at sound positions (sound before delivery, delivery inside <soft> and before <slow>/<fast>/<forceful>), and NEVER output mood emoji or Chinese/Japanese stage directions. Write "ttsCaption" as short English style_caption phrases (never Japanese prosody conventions).';
  const modelLine = isIrodoriV5Mf(variant)
    ? ' This line runs on v5-mf MeanFlow (fixed 4 steps, style_caption only — keep tags and English style_caption aligned).'
    : ' This line runs on v5-rf standard RF (default 40 steps; optional voice_caption without reference audio and cfg_scale_* guidance are supported by request settings, while your ttsCaption output is English style_caption).';
  return `${common}${modelLine} Return JSON: { "lines": [{ "beatId": "...", "jpText": "...", "emotion": "平静|开心|生气|伤心|害羞|惊讶", "ttsCaption": "calm, composed delivery", "ttsSpeed": 1.0, "specialScene": false }] }.`;
}

/**
 * Translate every `say` beat in `story` into Japanese `textOverride` plus
 * voice direction (`ttsCaption`, `ttsSpeed`, `ttsSpecialScene`).
 * Returns a new `StoryScript` + per-line translation diagnostics.
 */
export async function attachJapaneseTtsDirection(options: TranslateBatchOptions): Promise<{
  story: StoryScript;
  translated: number;
  failedBeatIds: string[];
  specialSceneCount: number;
  model: string;
}> {
  const rawBatchSize = options.batchSize;
  const batchSize =
    rawBatchSize !== undefined && Number.isFinite(rawBatchSize)
      ? Math.max(1, Math.min(100, Math.floor(rawBatchSize)))
      : 14;
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('TTS translation aborted');
  const maxSpecialRatio = options.maxSpecialSceneRatio ?? 0.15;
  const onlyBeatSet = options.onlyBeatIds !== undefined ? new Set(options.onlyBeatIds) : null;
  const sayEntries: Array<{ beat: SayBeat; index: number }> = [];
  options.story.beats.forEach((beat, index) => {
    if (beat.kind === 'say' && beat.body.trim() !== '') {
      if (onlyBeatSet !== null && !onlyBeatSet.has(beat.id)) return;
      sayEntries.push({ beat, index });
    }
  });

  if (sayEntries.length === 0) {
    return {
      story: options.story,
      translated: 0,
      failedBeatIds: [],
      specialSceneCount: 0,
      model: 'skipped',
    };
  }

  const castIds = [...new Set(options.story.appearCharacters.map((c) => c.characterId))];
  const results = new Map<string, TranslatedTtsLine>();
  const failedBeatIds: string[] = [];
  let lastModel = 'llm';
  const v5 = isIrodoriV5(options.ttsVariant);
  const continuation =
    options.continuation === true ||
    Boolean(options.continuationWav?.trim() && options.originalText?.trim());

  for (let start = 0; start < sayEntries.length; start += batchSize) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('TTS translation aborted');
    }
    const batch = sayEntries.slice(start, start + batchSize);
    const messages = buildTranslateMessages(
      batch,
      options.story.title,
      options.pairwiseAddressHint,
      castIds,
      options.ttsVariant,
    );
    let parsedLines: unknown[] = [];
    try {
      const resp = await options.llm.complete({
        messages,
        stage: 'tts-translate',
        json: true,
        temperature: 0.35,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('TTS translation aborted');
      }
      if (resp.model) lastModel = resp.model;
      const data = parseJsonResponse<{ lines?: unknown }>(resp.content);
      if (Array.isArray(data?.lines)) parsedLines = data.lines;
    } catch (err) {
      if (isAbortError(err, options.signal)) throw err;
      parsedLines = [];
    }

    const byId = new Map<string, Record<string, unknown>>();
    for (const item of parsedLines) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.beatId === 'string') byId.set(rec.beatId, rec);
      }
    }

    for (const entry of batch) {
      const beat = entry.beat;
      const fallbackEmotion = inferEmotionFromBeat(beat);
      // Already-Japanese lines pass straight through without corruption.
      if (options.story.language === 'jp' && isJapaneseSpeechText(beat.body)) {
        results.set(beat.id, {
          beatId: beat.id,
          jpText: v5
            ? sanitizeV5TaggedText(beat.body, {
                emotion: fallbackEmotion,
                ensureLeadingTag: !continuation,
                continuation,
              })
            : beat.body,
          emotion: fallbackEmotion,
          // v5 must never get the Japanese v4 DEFAULT_EMOTION_CAPTIONS template.
          ttsCaption: v5
            ? v5StylePhraseForEmotion(fallbackEmotion)
            : DEFAULT_EMOTION_CAPTIONS[fallbackEmotion],
          ttsSpeed: 1,
          specialScene: false,
        });
        continue;
      }
      const raw = byId.get(beat.id);
      const rawJpCandidate = typeof raw?.jpText === 'string' ? raw.jpText.trim() : '';
      const emotion = normalizeEmotion(raw?.emotion, fallbackEmotion);
      const jpCandidate =
        v5 && rawJpCandidate !== ''
          ? sanitizeV5TaggedText(rawJpCandidate, {
              emotion,
              ensureLeadingTag: !continuation,
              continuation,
            })
          : rawJpCandidate;
      const speechCheck = v5 ? extractSpeakableV5Text(jpCandidate) : jpCandidate;
      if (speechCheck !== '' && isJapaneseSpeechText(speechCheck)) {
        const specialScene = raw?.specialScene === true;
        results.set(beat.id, {
          beatId: beat.id,
          jpText: jpCandidate,
          emotion,
          ttsCaption: sanitizeTtsCaption(
            typeof raw?.ttsCaption === 'string' ? raw.ttsCaption : '',
            emotion,
            options.ttsVariant,
          ),
          ttsSpeed: clampTtsSpeed(
            typeof raw?.ttsSpeed === 'number' ? raw.ttsSpeed : undefined,
            specialScene,
          ),
          specialScene,
        });
      } else {
        failedBeatIds.push(beat.id);
      }
    }
  }

  // Single focused rescue pass for any lines that failed initial translation or JP checks.
  if (failedBeatIds.length > 0) {
    const failedEntries = sayEntries.filter((entry) => failedBeatIds.includes(entry.beat.id));
    const rescued = new Set<string>();
    for (let start = 0; start < failedEntries.length; start += 8) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('TTS translation aborted');
      }
      const batch = failedEntries.slice(start, start + 8);
      try {
        const rescueMsgs: LlmMessage[] = [
          {
            role: 'system',
            content: v5
              ? buildV5RescueSystemPrompt(options.ttsVariant)
              : 'Translate these BanG Dream! CN lines into 100% natural spoken JAPANESE WITH KANA (zero simplified Chinese characters!). Return JSON: { "lines": [{ "beatId": "...", "jpText": "...", "emotion": "平静|开心|生气|伤心|害羞|惊讶", "ttsCaption": "short JP prosody", "ttsSpeed": 1.0, "specialScene": false }] }.',
          },
          {
            role: 'user',
            content: JSON.stringify(
              batch.map((e) => ({
                beatId: e.beat.id,
                speaker: e.beat.displayName,
                cn: e.beat.body,
              })),
            ),
          },
        ];
        const resp = await options.llm.complete({
          messages: rescueMsgs,
          stage: 'tts-translate-rescue',
          json: true,
          temperature: 0.25,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new Error('TTS translation aborted');
        }
        const data = parseJsonResponse<{ lines?: unknown }>(resp.content);
        if (!Array.isArray(data?.lines)) continue;
        for (const item of data.lines) {
          if (typeof item !== 'object' || item === null) continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.beatId === 'string' ? rec.beatId : '';
          const jp = typeof rec.jpText === 'string' ? rec.jpText.trim() : '';
          const entry = batch.find((e) => e.beat.id === id);
          if (!entry || !jp) continue;
          const fallbackEmotion = inferEmotionFromBeat(entry.beat);
          const emotion = normalizeEmotion(rec.emotion, fallbackEmotion);
          const jpOut = v5
            ? sanitizeV5TaggedText(jp, {
                emotion,
                ensureLeadingTag: !continuation,
                continuation,
              })
            : jp;
          const speechCheck = v5 ? extractSpeakableV5Text(jpOut) : jpOut;
          if (!speechCheck || !isJapaneseSpeechText(speechCheck)) continue;
          results.set(id, {
            beatId: id,
            jpText: jpOut,
            emotion,
            ttsCaption: sanitizeTtsCaption(
              typeof rec.ttsCaption === 'string' ? rec.ttsCaption : '',
              emotion,
              options.ttsVariant,
            ),
            ttsSpeed: clampTtsSpeed(
              typeof rec.ttsSpeed === 'number' ? rec.ttsSpeed : undefined,
              false,
            ),
            specialScene: false,
          });
          rescued.add(id);
        }
      } catch (err) {
        if (isAbortError(err, options.signal)) throw err;
        // Keep failedBeatIds report accurate if rescue also fails.
      }
    }
    const stillFailed = failedBeatIds.filter((id) => !rescued.has(id));
    failedBeatIds.length = 0;
    failedBeatIds.push(...stillFailed);
  }

  // Enforce max 15% specialScene cap (prevent excessive emotion-ref timbre switches).
  const maxSpecial = Math.max(1, Math.floor(sayEntries.length * maxSpecialRatio));
  let specialUsed = 0;
  for (const [id, item] of results) {
    if (!item.specialScene) continue;
    if (specialUsed < maxSpecial) {
      specialUsed += 1;
    } else {
      results.set(id, {
        ...item,
        specialScene: false,
        ttsSpeed: clampTtsSpeed(item.ttsSpeed, false),
      });
    }
  }

  const nextBeats = options.story.beats.map((beat) => {
    if (beat.kind !== 'say') return beat;
    const translated = results.get(beat.id);
    if (!translated) return beat;
    return {
      ...beat,
      voice: {
        characterId: beat.voice?.characterId ?? beat.speakerId,
        voiceId: beat.voice?.voiceId ?? `tts_${beat.id}`,
        volume: beat.voice?.volume ?? 1,
        textOverride: translated.jpText,
        emotion: translated.emotion,
        ttsCaption: translated.ttsCaption,
        ttsSpeed: translated.ttsSpeed,
        ttsSpecialScene: translated.specialScene,
      },
    };
  });

  return {
    story: { ...options.story, beats: nextBeats },
    translated: results.size,
    failedBeatIds,
    specialSceneCount: specialUsed,
    model: lastModel,
  };
}
