/**
 * Pluggable TTS client — GPT-SoVITS (`POST /tts`) + Irodori-compatible
 * (`POST /v1/audio/speech`), disk-cached, with a **silent fallback**.
 *
 * `synthesize()` never throws: when TTS is disabled (`provider: "none"`), the
 * endpoint is unset, the request fails or it times out, a valid silent WAV is
 * returned instead so the export pipeline can always finish.
 *
 * Per-line telemetry (`emotion`, `caption`, `ref_wav`, `unit`, `pack`) is
 * carried on every `TtsAudioResult` so the pipeline can emit wire-level logs.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG, type TtsConfig, type TtsProvider } from '../../common/configSchema.js';
import type { LipSyncMode } from '../../common/storySchema.js';
import { DEFAULT_EMOTION_CAPTIONS } from '../ai/ttsText.js';
import {
  extractSpeakableV5Text,
  isIrodoriV5,
  isIrodoriV5Mf,
  normalizeTtsVariant,
  resolveV5StyleCaption,
  sanitizeV5StyleCaption,
  sanitizeV5TaggedText,
  sanitizeV5VoiceCaption,
  v5StylePhraseForEmotion,
} from './irodoriV5.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** GPT-SoVITS weight switches cap concurrency at 2 (single global model). */
export const GPT_SOVITS_MAX_CONCURRENCY = 2;

/** Irodori `speaker_kv_scale` / `speaker_kv_min_t` defaults (doc 02 §6.3). */
export const IRODORI_SPEAKER_KV_SCALE = 1.15;
export const IRODORI_SPEAKER_KV_MIN_T = 0.9;

export const TTS_CLIENT_DEFAULTS = {
  maxRetries: 2,
  retryBaseDelayMs: 250,
  timeoutMs: 60_000,
  sampleRate: 48_000,
  minSilentSec: 0.5,
  maxSilentSec: 30,
} as const;

export const TTS_CAPTION_MAX_CHARS = 120;
export const TTS_CAPTION_MAX_CLAUSES = 4;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TtsVoiceProfile {
  readonly characterId: number;
  /** GPT-SoVITS reference audio path — also sent as Irodori `ref_wav`. */
  readonly refWav?: string;
  readonly refWavs?: readonly string[];
  readonly promptText?: string;
  readonly promptLang?: string;
  readonly gptWeightsPath?: string;
  readonly sovitsWeightsPath?: string;
  readonly loraAdapter?: string;
  /** Default emotion caption for this voice (v4 `caption`; English fallback for v5 `style_caption`). */
  readonly caption?: string;
  /** v5-rf `voice_caption` (never sent for v5-mf or together with reference audio). */
  readonly voiceCaption?: string;
  readonly speakerKvScale?: number;
  /** Optional Irodori one-shot (`main120_cap7`) generation parameters. */
  readonly numSteps?: number;
  readonly cfgScaleSpeaker?: number;
  readonly cfgScaleCaption?: number;
  readonly cfgScaleStyle?: number;
  readonly cfgScaleTag?: number;
  readonly cfgScaleText?: number;
  readonly cfgScaleVoice?: number;
  readonly speakerKvMinT?: number;
  readonly tScheduleMode?: string;
  readonly seed?: number;
}

export interface TtsSynthesisRequest {
  readonly text: string;
  /** Stable line key (beat id) used for cache + telemetry. */
  readonly lineId: string;
  readonly characterId: number;
  readonly voice?: TtsVoiceProfile;
  /** Emotion label for telemetry (`emo=`). */
  readonly emotion?: string;
  /** Irodori caption override (v4 `caption`; v5 English `style_caption` before voice/default fallbacks). */
  readonly caption?: string;
  /** Explicit v5 `style_caption` override (takes precedence over `caption` for v5). */
  readonly styleCaption?: string;
  /** v5-rf `voice_caption` override (never sent with ref audio or on v5-mf). */
  readonly voiceCaption?: string;
  readonly speed?: number;
  readonly specialScene?: boolean;
  /** v5 generation/chunking/clarity overrides (fall back to `config.tts`). */
  readonly durationScale?: number;
  readonly numSteps?: number;
  readonly loraAdapter?: string;
  readonly chunkMinChars?: number;
  readonly chunkingEnabled?: boolean;
  readonly continuationWav?: string;
  readonly originalText?: string;
  readonly numCandidates?: number;
  readonly clarityStyleEnabled?: boolean;
  readonly defaultStyleCaption?: string;
  readonly cfgScaleSpeaker?: number;
  readonly cfgScaleCaption?: number;
  readonly cfgScaleStyle?: number;
  readonly cfgScaleTag?: number;
  readonly cfgScaleText?: number;
  readonly cfgScaleVoice?: number;
  readonly speakerKvScale?: number;
  readonly speakerKvMinT?: number;
  readonly tScheduleMode?: string;
  readonly seed?: number;
  readonly model?: string;
  /** Story beat lip-sync mode; `2` is bypassed by the pipeline. */
  readonly lipSyncMode?: LipSyncMode;
  readonly signal?: AbortSignal;
}

export interface TtsAudioResult {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly provider: TtsProvider;
  readonly cached: boolean;
  /** `true` when this is the graceful silent fallback (no real audio). */
  readonly silent: boolean;
  readonly fallbackReason: string | null;
  readonly characterId: number;
  /** Telemetry: emotion label (`emo=`). */
  readonly emotion: string;
  /** Telemetry: sanitized Irodori caption (`caption=`). */
  readonly caption: string;
  /** Telemetry: reference audio path (`ref_wav=`). */
  readonly refWav: string;
  readonly unit: string;
  readonly pack: string;
  readonly durationSec: number;
}

export interface TtsClientOptions {
  readonly config?: TtsConfig;
  readonly fetchImpl?: typeof fetch;
  /** Disk cache directory (`null` disables caching). */
  readonly cacheDir?: string | null;
  readonly voices?: Readonly<Record<number, TtsVoiceProfile>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly timeoutMs?: number;
}

export class TtsHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(message: string, init: { status: number; url: string }) {
    super(message);
    this.name = 'TtsHttpError';
    this.status = init.status;
    this.url = init.url;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (caption / speed / WAV)
// ---------------------------------------------------------------------------

/**
 * Sanitize an Irodori caption:
 * - v4 (default): single line, ≤ 4 clauses, ≤ 120 chars, JP-safe, Han-without-kana rejected.
 * - v5 (`variant: 'v5-mf' | 'v5-rf'`): English `style_caption` branch with no JP template fill,
 *   no `...` → `。` conversion, and word/clause-boundary cap (≤256 tokens / ≤1000 chars).
 */
export function sanitizeTtsCaption(
  caption: string | undefined,
  variantOrOpts?: string | { variant?: string },
): string {
  const variant = typeof variantOrOpts === 'string' ? variantOrOpts : variantOrOpts?.variant;
  if (isIrodoriV5(variant)) return sanitizeV5StyleCaption(caption);
  if (caption === undefined) return '';
  const single = caption.replace(/\s+/g, ' ').trim();
  if (single.length === 0) return '';

  const clauses = single
    .split(/(?<=[.!?。！？、,;])\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .slice(0, TTS_CAPTION_MAX_CLAUSES);

  const joined = clauses.join(' ');
  const capped =
    joined.length > TTS_CAPTION_MAX_CHARS ? joined.slice(0, TTS_CAPTION_MAX_CHARS).trim() : joined;

  // Strip voice-identity words that fight the reference audio.
  const cleaned = capped
    .replace(/\b(?:male|female|boy|girl|man|woman|child|elderly|young)\b/gi, '')
    .replace(/(?:男性|女性|少年|少女|老人|子供|高校生|大学生|男の子|女の子|お姉さん|お兄さん)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return '';
  // Reject Chinese-only / kana-less Han captions (never reject spoken ttsText here).
  if (/\p{Script=Han}/u.test(cleaned) && !/[ぁ-んァ-ヶ]/u.test(cleaned)) return '';
  return cleaned;
}

/**
 * v4 only: resolve outgoing Irodori `caption` without ever sending `caption: ''`:
 * request caption -> `voice.caption` -> Japanese default prosody caption.
 * Kept strictly separate from v5 `resolveV5RequestStyleCaption` so v5 NEVER leaks JP captions.
 */
function resolveRequestCaption(request: TtsSynthesisRequest): string {
  if (request.caption !== undefined && request.caption.trim() !== '') {
    const primary = sanitizeTtsCaption(request.caption);
    if (primary !== '') return primary;
  }
  const voiceCaption = sanitizeTtsCaption(request.voice?.caption);
  if (voiceCaption !== '') return voiceCaption;
  return DEFAULT_EMOTION_CAPTIONS['平静'];
}

function stylePhraseContradictsTags(phrase: string, taggedText: string): boolean {
  const tags = (taggedText.match(/\[([^\]]*)\]/g) ?? []).join(' ').toLowerCase();
  if (tags === '') return false;
  const p = phrase.toLowerCase();
  const tagHasHighAnger = /furious|shouting|indignant|exasperated|forceful/.test(tags);
  if (tagHasHighAnger && /calm|composed|shy|gentle|sorrowful|soft|tender/.test(p)) return true;
  if (
    /\bangry\b|forceful/.test(p) &&
    /\bcalm\b|\bcomposed\b|\bgentle\b|\btender\b|\bshy\b/.test(tags)
  ) {
    return true;
  }
  if (/cheerful|excited/.test(p) && /dejected|tearful|weary/.test(tags)) return true;
  if (/sorrowful|dejected/.test(p) && /cheerful|excited|playful/.test(tags)) return true;
  return false;
}

/**
 * v5 `style_caption` resolution (separate from v4 `resolveRequestCaption`):
 * explicit English `style_caption` (request.styleCaption / request.caption / config.styleCaption /
 * English voice.caption, each sanitized by `sanitizeV5StyleCaption`) >
 * English emotion-derived `style_caption` (omitted when unknown or contradicting tags) >
 * `defaultStyleCaption` / clarity per `clarityStyleEnabled` settings.
 */
export function resolveV5RequestStyleCaption(
  request: TtsSynthesisRequest,
  config: TtsConfig,
  taggedInput?: string,
): string {
  const explicitCandidates = [
    request.styleCaption,
    request.caption,
    config.styleCaption,
    request.voice?.caption,
  ];
  let base = '';
  for (const candidate of explicitCandidates) {
    const cleaned = sanitizeV5StyleCaption(candidate);
    if (cleaned !== '') {
      base = cleaned;
      break;
    }
  }

  const inputForTags =
    taggedInput ?? sanitizeV5TaggedText(request.text, { emotion: request.emotion });
  if (base === '') {
    const derived = v5StylePhraseForEmotion(request.emotion);
    if (derived !== '' && !stylePhraseContradictsTags(derived, inputForTags)) {
      base = derived;
    }
  }

  return resolveV5StyleCaption(base, {
    clarityEnabled: request.clarityStyleEnabled ?? config.clarityStyleEnabled,
    defaultStyleCaption: request.defaultStyleCaption ?? config.defaultStyleCaption,
    emotion: request.emotion,
  });
}

/**
 * Clamp a speed multiplier. `timbreLockMode: "normal"` locks `[0.92, 1.08]`
 * (`specialScene` widens it to `[0.85, 1.18]`); `"off"` uses the schema range.
 */
export function clampTtsSpeed(
  speed: number | undefined,
  options: { specialScene?: boolean; timbreLockMode?: 'normal' | 'off' } = {},
): number {
  const value = speed === undefined || !Number.isFinite(speed) ? 1 : speed;
  if (options.timbreLockMode === 'off') return Math.min(2, Math.max(0.5, value));
  const [min, max] = options.specialScene === true ? [0.85, 1.18] : [0.92, 1.08];
  return Math.min(max, Math.max(min, value));
}

/** `true` when the text has no speakable characters (punctuation / whitespace). */
export function isNonVerbalText(text: string): boolean {
  const stripped = text.replace(/[\s\p{P}\p{S}]/gu, '');
  return stripped.length === 0;
}

/** Rough speech duration used to size the silent fallback WAV. */
export function estimateSpeechDurationSec(text: string): number {
  const chars = text.replace(/\s+/g, '').length;
  const raw = 0.35 + chars * 0.11;
  return Math.min(
    TTS_CLIENT_DEFAULTS.maxSilentSec,
    Math.max(TTS_CLIENT_DEFAULTS.minSilentSec, raw),
  );
}

/** Build a valid PCM WAV buffer filled with silence. */
export function createSilentWav(
  durationSec: number,
  sampleRate: number = TTS_CLIENT_DEFAULTS.sampleRate,
  channels = 1,
  bitsPerSample = 16,
): Uint8Array {
  const clamped = Math.min(
    TTS_CLIENT_DEFAULTS.maxSilentSec,
    Math.max(0, Number.isFinite(durationSec) ? durationSec : TTS_CLIENT_DEFAULTS.minSilentSec),
  );
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = Math.max(0, Math.round(clamped * sampleRate)) * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  // Data bytes are already zero (silence).

  return bytes;
}

/** Duration of a PCM WAV in seconds, or `null` when the header is not WAV. */
export function wavDurationSec(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number): string =>
    String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = tag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    if (chunkId === 'fmt ' && offset + 8 + 16 <= bytes.byteLength) {
      byteRate = view.getUint32(offset + 8 + 8, true);
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (byteRate <= 0 || dataSize <= 0) return null;
  return dataSize / byteRate;
}

// ---------------------------------------------------------------------------
// Request payloads
// ---------------------------------------------------------------------------

export interface TtsRequestPayload {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/**
 * v2 cache key: versioned filesystem-safe prefix (`tts-v2-`) + SHA-256 over canonical
 * EFFECTIVE payload fields (resolved `style_caption` actually used, `voice_caption` when
 * sent for RF, `num_steps`, `duration_scale`, `speed`, `t_schedule_mode`, `cfg_scale_*`
 * sent, effective ref(s), `lora_adapter`, `seed`, `num_candidates`, sanitized `input`,
 * `model`) plus provider, canonical variant family, and `request.emotion`.
 *
 * Because it hashes the exact JSON body that would be sent (never `apiKey`, which is a
 * header, and never raw baseUrl credentials), stale v1 entries never collide and
 * overridden/ignored options (e.g. MF CFG scales or half-pair continuation) do not
 * needlessly bust the cache.
 */
export function buildTtsCacheKey(
  request: TtsSynthesisRequest,
  provider: TtsProvider,
  configOrVariant?: Partial<TtsConfig> | string,
): string {
  const cfgOverrides: Partial<TtsConfig> =
    typeof configOrVariant === 'object' && configOrVariant !== null ? configOrVariant : {};
  const rawVariant =
    typeof configOrVariant === 'string'
      ? configOrVariant
      : (cfgOverrides.variant ?? DEFAULT_CONFIG.tts.variant);
  const effectiveCfg = {
    ...DEFAULT_CONFIG.tts,
    ...cfgOverrides,
    provider,
    variant: rawVariant,
    // Placeholder non-empty URL only so payload construction is not skipped when the
    // caller omits baseUrl; `payload.url` is NOT hashed (only `payload.body`).
    baseUrl: (cfgOverrides.baseUrl ?? '').trim() || 'http://cache-key.placeholder',
  } as TtsConfig;

  const payload = buildTtsRequestPayload(request, effectiveCfg);
  const canonicalVariant = isIrodoriV5(rawVariant)
    ? isIrodoriV5Mf(rawVariant)
      ? 'v5-mf'
      : 'v5-rf'
    : provider === 'irodori'
      ? normalizeTtsVariant(rawVariant) || 'v4'
      : rawVariant;

  const canonical =
    payload !== null
      ? {
          v: 2,
          provider,
          variant: canonicalVariant,
          emotion: (request.emotion ?? '').trim(),
          body: payload.body,
        }
      : {
          v: 2,
          provider,
          variant: canonicalVariant,
          emotion: (request.emotion ?? '').trim(),
          text: request.text,
          caption: request.caption ?? '',
          characterId: request.characterId,
          voiceCaption: request.voice?.caption ?? '',
          refWav: request.voice?.refWav ?? '',
        };

  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  // No ':' or '/' so `${cacheKey}.wav` is always a valid filename on Windows and POSIX.
  return `tts-v2-${digest}`;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

const V5_VALID_SCHEDULE_MODES: ReadonlySet<string> = new Set(['linear', 'sway', 'nonuniform']);

/** Build the provider-specific URL + JSON body (pure; used by tests). */
export function buildTtsRequestPayload(
  request: TtsSynthesisRequest,
  config: TtsConfig,
): TtsRequestPayload | null {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (baseUrl === '' || config.provider === 'none') return null;

  const refWavRaw = request.voice?.refWav ?? '';
  const refWav = refWavRaw.trim();
  const refWavs = (request.voice?.refWavs ?? []).map((w) => w.trim()).filter((w) => w !== '');
  const hasSpeakerRef = refWavs.length > 0 || refWav !== '';
  const speed = clampTtsSpeed(request.speed, {
    specialScene: request.specialScene,
    timbreLockMode: config.timbreLockMode,
  });

  if (config.provider === 'gpt-sovits') {
    return {
      url: `${baseUrl}/tts`,
      body: {
        text: request.text,
        text_lang: 'ja',
        ref_audio_path: refWavRaw,
        prompt_text: request.voice?.promptText ?? '',
        prompt_lang: request.voice?.promptLang ?? 'ja',
        media_type: 'wav',
        streaming_mode: false,
        speed_factor: speed,
      },
    };
  }

  if (isIrodoriV5(config.variant)) {
    const mf = isIrodoriV5Mf(config.variant);
    // Continuation requires BOTH continuation_wav and original_text; continuation mode
    // starts mid-utterance so no default leading delivery tag is auto-prepended.
    const contWavRaw = (request.continuationWav ?? config.continuationWav)?.trim() ?? '';
    const origTextRaw = (request.originalText ?? config.originalText)?.trim() ?? '';
    const hasContinuation = contWavRaw !== '' && origTextRaw !== '';
    const input = sanitizeV5TaggedText(request.text, {
      emotion: request.emotion,
      ...(hasContinuation ? { ensureLeadingTag: false, continuation: true } : {}),
    });
    const styleCaption = resolveV5RequestStyleCaption(request, config, input);

    const rawSchedule =
      request.tScheduleMode ?? request.voice?.tScheduleMode ?? config.tScheduleMode ?? '';
    const scheduleCandidate = rawSchedule.trim().toLowerCase();
    const tScheduleMode = V5_VALID_SCHEDULE_MODES.has(scheduleCandidate) ? scheduleCandidate : '';

    // v5-mf MeanFlow is distilled for fixed 4 steps (never min(4, x)); v5-rf defaults to
    // 40 steps (24 only when t_schedule_mode === 'nonuniform' with no explicit numSteps).
    const explicitSteps = request.numSteps ?? request.voice?.numSteps ?? config.numSteps;
    const numSteps = mf
      ? 4
      : explicitSteps !== undefined && Number.isFinite(explicitSteps)
        ? Math.max(1, Math.round(explicitSteps))
        : tScheduleMode === 'nonuniform'
          ? 24
          : 40;

    // Server computes `duration_scale / speed` itself (ylws _build_sampling_request):
    // do NOT pre-divide durationScale by speed here. Set only one unless intentionally combining.
    const durationScale = request.durationScale ?? config.durationScale;
    const chunkingEnabled = request.chunkingEnabled ?? config.chunkingEnabled;
    const chunkMinChars = request.chunkMinChars ?? config.chunkMinChars;
    const loraAdapter = (
      request.loraAdapter ??
      request.voice?.loraAdapter ??
      config.loraAdapter ??
      ''
    ).trim();
    const cfgScaleText = request.cfgScaleText ?? request.voice?.cfgScaleText ?? config.cfgScaleText;
    const cfgScaleSpeaker =
      request.cfgScaleSpeaker ?? request.voice?.cfgScaleSpeaker ?? config.cfgScaleSpeaker;
    const cfgScaleCaption =
      request.cfgScaleCaption ?? request.voice?.cfgScaleCaption ?? config.cfgScaleCaption;
    const cfgScaleVoice =
      request.cfgScaleVoice ?? request.voice?.cfgScaleVoice ?? config.cfgScaleVoice;
    const cfgScaleStyle =
      request.cfgScaleStyle ?? request.voice?.cfgScaleStyle ?? config.cfgScaleStyle;
    const cfgScaleTag = request.cfgScaleTag ?? request.voice?.cfgScaleTag ?? config.cfgScaleTag;
    const speakerKvScale =
      request.speakerKvScale ?? request.voice?.speakerKvScale ?? config.speakerKvScale;
    const speakerKvMinT =
      request.speakerKvMinT ?? request.voice?.speakerKvMinT ?? config.speakerKvMinT;
    const voiceCaptionRaw =
      request.voiceCaption ?? request.voice?.voiceCaption ?? config.voiceCaption;
    const voiceCaption = mf ? '' : sanitizeV5VoiceCaption(voiceCaptionRaw);
    const seed = request.seed ?? request.voice?.seed ?? config.seed;
    const model = (request.model ?? config.model ?? 'irodori-tts').trim() || 'irodori-tts';

    return {
      url: `${baseUrl}/v1/audio/speech`,
      body: {
        model,
        input,
        // No reference audio -> explicit voice 'none' (upstream voice_caption / no-ref convention);
        // when sending ref_wavs/ref_wav omit `voice` so it is never mapped onto reference fields.
        ...(hasSpeakerRef ? {} : { voice: 'none' }),
        response_format: 'wav',
        speed,
        irodori: {
          // Server rejects combining ref_wav and ref_wavs (HTTP 400). Non-empty ref_wavs
          // wins; otherwise non-empty ref_wav; otherwise neither.
          ...(refWavs.length > 0
            ? { ref_wavs: refWavs }
            : refWav !== ''
              ? { ref_wav: refWav }
              : {}),
          ...(styleCaption !== '' ? { style_caption: styleCaption } : {}),
          num_steps: numSteps,
          ...(!mf
            ? {
                // v5-rf supports CFG, voice_caption, LoRA, speaker_kv_* and RF schedule.
                // voice_caption is mutually exclusive with ref_wav/ref_wavs (ref wins).
                ...(!hasSpeakerRef && voiceCaption !== '' ? { voice_caption: voiceCaption } : {}),
                // Server ignores LoRA unless IRODORI_V5_DISABLE_LORA=0; pass through for v5-rf.
                ...(loraAdapter !== '' ? { lora_adapter: loraAdapter } : {}),
                ...(cfgScaleText !== undefined ? { cfg_scale_text: cfgScaleText } : {}),
                ...(cfgScaleSpeaker !== undefined ? { cfg_scale_speaker: cfgScaleSpeaker } : {}),
                ...(cfgScaleCaption !== undefined ? { cfg_scale_caption: cfgScaleCaption } : {}),
                ...(cfgScaleVoice !== undefined ? { cfg_scale_voice: cfgScaleVoice } : {}),
                ...(cfgScaleStyle !== undefined ? { cfg_scale_style: cfgScaleStyle } : {}),
                ...(cfgScaleTag !== undefined ? { cfg_scale_tag: cfgScaleTag } : {}),
                // speaker_kv_* only applies with speaker reference audio (and never on v5-mf).
                ...(hasSpeakerRef && speakerKvScale !== undefined
                  ? { speaker_kv_scale: speakerKvScale }
                  : {}),
                ...(hasSpeakerRef && speakerKvMinT !== undefined
                  ? { speaker_kv_min_t: speakerKvMinT }
                  : {}),
                ...(tScheduleMode !== '' ? { t_schedule_mode: tScheduleMode } : {}),
              }
            : {}),
          ...(durationScale !== undefined ? { duration_scale: durationScale } : {}),
          ...(chunkingEnabled !== undefined ? { chunking_enabled: chunkingEnabled } : {}),
          ...(chunkMinChars !== undefined ? { chunk_min_chars: chunkMinChars } : {}),
          // ylws HTTP endpoint only encodes result.audio (candidate 0) and silently drops
          // candidates 2..N while still charging generation compute -> force num_candidates: 1.
          num_candidates: 1,
          ...(seed !== undefined && Number.isInteger(seed) ? { seed } : {}),
          ...(hasContinuation ? { continuation_wav: contWavRaw, original_text: origTextRaw } : {}),
        },
      },
    };
  }

  // v4 Irodori payload: unchanged except `ref_wav` / `ref_wavs` mutual exclusion.
  const caption = resolveRequestCaption(request);
  return {
    url: `${baseUrl}/v1/audio/speech`,
    body: {
      model: 'irodori-tts',
      input: request.text,
      response_format: 'wav',
      speed,
      irodori: {
        // Never send ref_wav and ref_wavs together; non-empty ref_wavs wins.
        ...(refWavs.length > 0 ? { ref_wavs: refWavs } : { ref_wav: refWavRaw }),
        ...(request.voice?.loraAdapter ? { lora_adapter: request.voice.loraAdapter } : {}),
        caption,
        speaker_kv_scale: request.voice?.speakerKvScale ?? IRODORI_SPEAKER_KV_SCALE,
        speaker_kv_min_t: IRODORI_SPEAKER_KV_MIN_T,
        ...(request.voice?.numSteps !== undefined ? { num_steps: request.voice.numSteps } : {}),
        ...(request.voice?.cfgScaleSpeaker !== undefined
          ? { cfg_scale_speaker: request.voice.cfgScaleSpeaker }
          : {}),
        ...(request.voice?.cfgScaleCaption !== undefined
          ? { cfg_scale_caption: request.voice.cfgScaleCaption }
          : {}),
        ...(request.voice?.cfgScaleText !== undefined
          ? { cfg_scale_text: request.voice.cfgScaleText }
          : {}),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function createLinkedController(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(signal?.reason);
  };

  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`TTS request timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  timer.unref?.();

  return {
    controller,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export class TtsClient {
  readonly config: TtsConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheDir: string | null;
  private readonly voices: Readonly<Record<number, TtsVoiceProfile>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly timeoutMs: number;

  constructor(options: TtsClientOptions = {}) {
    this.config = options.config ?? DEFAULT_CONFIG.tts;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheDir = options.cacheDir === undefined ? null : options.cacheDir;
    this.voices = options.voices ?? {};
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxRetries = options.maxRetries ?? TTS_CLIENT_DEFAULTS.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? TTS_CLIENT_DEFAULTS.retryBaseDelayMs;
    this.timeoutMs = options.timeoutMs ?? TTS_CLIENT_DEFAULTS.timeoutMs;
  }

  /** `false` for `provider: "none"` or a blank `baseUrl`. */
  get enabled(): boolean {
    return this.config.provider !== 'none' && this.config.baseUrl.trim() !== '';
  }

  get provider(): TtsProvider {
    return this.config.provider;
  }

  /** GPT-SoVITS weight switches cap effective concurrency to 2. */
  get effectiveConcurrency(): number {
    const configured = Math.max(1, this.config.concurrency);
    return this.config.provider === 'gpt-sovits'
      ? Math.min(configured, GPT_SOVITS_MAX_CONCURRENCY)
      : configured;
  }

  /** Synthesize a line; never throws — failures return a silent WAV fallback. */
  async synthesize(request: TtsSynthesisRequest): Promise<TtsAudioResult> {
    const v5 = isIrodoriV5(this.config.variant);
    const rawCaption = v5
      ? sanitizeV5StyleCaption(request.caption ?? request.voice?.caption)
      : sanitizeTtsCaption(request.caption ?? request.voice?.caption);
    const caption = v5
      ? resolveV5RequestStyleCaption(request, this.config)
      : resolveRequestCaption(request);
    const emotion = (request.emotion ?? rawCaption).trim() || 'neutral';
    const refWav = request.voice?.refWav ?? '';

    const fallback = (reason: string): TtsAudioResult => ({
      audio: createSilentWav(estimateSpeechDurationSec(request.text)),
      mimeType: 'audio/wav',
      provider: this.config.provider,
      cached: false,
      silent: true,
      fallbackReason: reason,
      characterId: request.characterId,
      emotion,
      caption,
      refWav,
      unit: `chara-${request.characterId}`,
      pack: 'silent',
      durationSec: estimateSpeechDurationSec(request.text),
    });

    if (request.text.trim().length === 0) return fallback('empty_text');
    if (!this.enabled) return fallback('tts_disabled');

    const payload = buildTtsRequestPayload(request, this.config);
    if (payload === null) return fallback('tts_disabled');

    // v5 tag-only / stage-direction-only input (`[轻笑]`, `[pause]`, etc.) sanitizes to no
    // spoken words: skip HTTP cleanly (server also enforces input min_length=1) instead of
    // sending an empty input or a bare fallback tag.
    if (this.config.provider === 'irodori') {
      const effectiveInput = String(payload.body['input'] ?? '');
      const hasNoSpoken = v5
        ? extractSpeakableV5Text(effectiveInput).length === 0
        : effectiveInput.trim().length === 0;
      if (hasNoSpoken) return fallback('empty_text');
    }

    const cacheKey = buildTtsCacheKey(request, this.config.provider, this.config);
    const cachePath =
      this.cacheDir === null ? null : path.join(this.cacheDir, 'tts', `${cacheKey}.wav`);

    if (cachePath !== null) {
      const cachedAudio = await this.readCache(cachePath);
      if (cachedAudio !== null) {
        return {
          audio: cachedAudio,
          mimeType: 'audio/wav',
          provider: this.config.provider,
          cached: true,
          silent: false,
          fallbackReason: null,
          characterId: request.characterId,
          emotion,
          caption,
          refWav,
          unit: `chara-${request.characterId}`,
          pack: cacheKey,
          durationSec: wavDurationSec(cachedAudio) ?? estimateSpeechDurationSec(request.text),
        };
      }
    }

    try {
      const audio = await this.fetchAudio(payload, request.signal);
      if (cachePath !== null) await this.writeCache(cachePath, audio);

      return {
        audio,
        mimeType: 'audio/wav',
        provider: this.config.provider,
        cached: false,
        silent: false,
        fallbackReason: null,
        characterId: request.characterId,
        emotion,
        caption,
        refWav,
        unit: `chara-${request.characterId}`,
        pack: cacheKey,
        durationSec: wavDurationSec(audio) ?? estimateSpeechDurationSec(request.text),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return fallback(`tts_error: ${reason}`);
    }
  }

  /** Resolve the voice profile for a character id (explicit request voice wins). */
  voiceFor(characterId: number, explicit?: TtsVoiceProfile): TtsVoiceProfile | undefined {
    return explicit ?? this.voices[characterId];
  }

  private async fetchAudio(
    payload: TtsRequestPayload,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    const attempts = Math.max(1, this.maxRetries + 1);
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const { controller, dispose } = createLinkedController(signal, this.timeoutMs);
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        const apiKey = this.config.apiKey.trim();
        if (apiKey.length > 0) headers['authorization'] = `Bearer ${apiKey}`;
        const response = await this.fetchImpl(payload.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload.body),
          signal: controller.signal,
        });

        if (response.ok) {
          const buffer = new Uint8Array(await response.arrayBuffer());
          if (buffer.byteLength === 0) throw new Error('TTS server returned an empty body');
          return buffer;
        }

        const retryable = RETRYABLE_STATUS.has(response.status);
        const error = new TtsHttpError(
          `TTS request failed with HTTP ${response.status} (${payload.url})`,
          { status: response.status, url: payload.url },
        );
        if (!retryable || attempt === attempts - 1) throw error;
        lastError = error;
      } catch (error) {
        if (error instanceof TtsHttpError && !RETRYABLE_STATUS.has(error.status)) throw error;
        lastError = error;
        if (attempt === attempts - 1) break;
      } finally {
        dispose();
      }

      if (signal?.aborted === true) break;
      await this.sleep(this.retryBaseDelayMs * 2 ** attempt);
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async readCache(cachePath: string): Promise<Uint8Array | null> {
    try {
      const buffer = await fs.readFile(cachePath);
      return buffer.byteLength > 0 ? new Uint8Array(buffer) : null;
    } catch {
      return null;
    }
  }

  private async writeCache(cachePath: string, audio: Uint8Array): Promise<void> {
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      const tmpPath = `${cachePath}.${process.pid}.tmp`;
      await fs.writeFile(tmpPath, audio);
      await fs.rename(tmpPath, cachePath);
    } catch {
      // Cache writes are best-effort.
    }
  }
}
