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
  isIrodoriV5,
  isIrodoriV5Mf,
  resolveV5StyleCaption,
  sanitizeV5TaggedText,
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
  /** Default emotion caption for this voice. */
  readonly caption?: string;
  readonly speakerKvScale?: number;
  /** Optional Irodori one-shot (`main120_cap7`) generation parameters. */
  readonly numSteps?: number;
  readonly cfgScaleSpeaker?: number;
  readonly cfgScaleCaption?: number;
  readonly cfgScaleStyle?: number;
  readonly cfgScaleTag?: number;
  readonly cfgScaleText?: number;
  readonly speakerKvMinT?: number;
  readonly tScheduleMode?: string;
}

export interface TtsSynthesisRequest {
  readonly text: string;
  /** Stable line key (beat id) used for cache + telemetry. */
  readonly lineId: string;
  readonly characterId: number;
  readonly voice?: TtsVoiceProfile;
  /** Emotion label for telemetry (`emo=`). */
  readonly emotion?: string;
  /** Irodori caption override (sanitized before sending). */
  readonly caption?: string;
  readonly speed?: number;
  readonly specialScene?: boolean;
  /** v5-Small-MF generation/chunking/clarity overrides (fall back to `config.tts`). */
  readonly durationScale?: number;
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
  readonly speakerKvScale?: number;
  readonly speakerKvMinT?: number;
  readonly tScheduleMode?: string;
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
 * Sanitize an Irodori emotion caption: single line, ≤ 4 clauses, ≤ 120 chars.
 * Identity/age/gender words are stripped (they fight `ref_wav` / LoRA).
 */
export function sanitizeTtsCaption(caption: string | undefined): string {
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
 * Resolve the outgoing Irodori caption without ever sending `caption: ''`:
 * request caption -> `voice.caption` -> Japanese default prosody caption.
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

export function buildTtsCacheKey(
  request: TtsSynthesisRequest,
  provider: TtsProvider,
  configOrVariant?: Partial<TtsConfig> | string,
): string {
  const hash = createHash('sha256');
  hash.update(provider);
  hash.update('\0');
  hash.update(request.characterId.toString());
  hash.update('\0');
  hash.update(request.text);
  hash.update('\0');
  hash.update(request.caption ?? '');
  hash.update('\0');
  hash.update(String(request.speed ?? ''));
  hash.update('\0');
  hash.update(request.voice?.refWav ?? '');
  hash.update('\0');
  hash.update((request.voice?.refWavs ?? []).join(','));
  hash.update('\0');
  hash.update(request.voice?.loraAdapter ?? '');
  hash.update('\0');
  hash.update(
    [
      request.voice?.speakerKvScale ?? '',
      request.voice?.numSteps ?? '',
      request.voice?.cfgScaleSpeaker ?? '',
      request.voice?.cfgScaleCaption ?? '',
      request.voice?.cfgScaleText ?? '',
    ].join(','),
  );
  hash.update('\0');
  hash.update(request.specialScene === true ? 'special' : 'normal');
  const variant = typeof configOrVariant === 'string' ? configOrVariant : configOrVariant?.variant;
  if (isIrodoriV5(variant)) {
    const mf = isIrodoriV5Mf(variant);
    const cfg: Partial<TtsConfig> =
      typeof configOrVariant === 'object' && configOrVariant !== null ? configOrVariant : {};
    hash.update('\0');
    hash.update(mf ? 'v5-mf' : 'v5-rf');
    hash.update('\0');
    hash.update(
      [
        request.durationScale ?? cfg.durationScale ?? '',
        request.chunkMinChars ?? cfg.chunkMinChars ?? '',
        request.chunkingEnabled ?? cfg.chunkingEnabled ?? '',
        request.continuationWav ?? '',
        request.originalText ?? '',
        request.numCandidates ?? cfg.numCandidates ?? '',
        request.clarityStyleEnabled ?? cfg.clarityStyleEnabled ?? '',
        request.defaultStyleCaption ?? cfg.defaultStyleCaption ?? '',
      ].join(','),
    );
    if (!mf) {
      hash.update('\0');
      hash.update(
        [
          request.cfgScaleSpeaker ?? request.voice?.cfgScaleSpeaker ?? '',
          request.cfgScaleCaption ?? request.voice?.cfgScaleCaption ?? '',
          request.cfgScaleStyle ?? request.voice?.cfgScaleStyle ?? '',
          request.cfgScaleTag ?? request.voice?.cfgScaleTag ?? '',
          request.cfgScaleText ?? request.voice?.cfgScaleText ?? '',
          request.speakerKvScale ?? request.voice?.speakerKvScale ?? '',
          request.speakerKvMinT ?? request.voice?.speakerKvMinT ?? '',
          request.tScheduleMode ?? request.voice?.tScheduleMode ?? cfg.tScheduleMode ?? '',
        ].join(','),
      );
    }
  }
  return hash.digest('hex').slice(0, 32);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** Build the provider-specific URL + JSON body (pure; used by tests). */
export function buildTtsRequestPayload(
  request: TtsSynthesisRequest,
  config: TtsConfig,
): TtsRequestPayload | null {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (baseUrl === '' || config.provider === 'none') return null;

  const caption = resolveRequestCaption(request);
  const refWav = request.voice?.refWav ?? '';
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
        ref_audio_path: refWav,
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
    const styleCaption = resolveV5StyleCaption(resolveRequestCaption(request), {
      clarityEnabled: request.clarityStyleEnabled ?? config.clarityStyleEnabled,
      defaultStyleCaption: request.defaultStyleCaption ?? config.defaultStyleCaption,
    });
    const numSteps = mf
      ? Math.min(4, Math.max(1, request.voice?.numSteps ?? 4))
      : Math.min(40, Math.max(1, Math.round(request.voice?.numSteps ?? 24)));
    const durationScale = request.durationScale ?? config.durationScale;
    const chunkingEnabled = request.chunkingEnabled ?? config.chunkingEnabled;
    const chunkMinChars = request.chunkMinChars ?? config.chunkMinChars;
    const numCandidates = request.numCandidates ?? config.numCandidates;
    const continuationWav = request.continuationWav?.trim() ?? '';
    const originalText = request.originalText?.trim() ?? '';
    const cfgScaleSpeaker = request.cfgScaleSpeaker ?? request.voice?.cfgScaleSpeaker;
    const cfgScaleCaption = request.cfgScaleCaption ?? request.voice?.cfgScaleCaption;
    const cfgScaleStyle = request.cfgScaleStyle ?? request.voice?.cfgScaleStyle;
    const cfgScaleTag = request.cfgScaleTag ?? request.voice?.cfgScaleTag;
    const cfgScaleText = request.cfgScaleText ?? request.voice?.cfgScaleText;
    const speakerKvScale = request.speakerKvScale ?? request.voice?.speakerKvScale;
    const speakerKvMinT = request.speakerKvMinT ?? request.voice?.speakerKvMinT;
    const tScheduleMode =
      (request.tScheduleMode ?? request.voice?.tScheduleMode ?? config.tScheduleMode)?.trim() ?? '';
    return {
      url: `${baseUrl}/v1/audio/speech`,
      body: {
        model: 'irodori-tts',
        input: sanitizeV5TaggedText(request.text, { emotion: request.emotion }),
        response_format: 'wav',
        speed,
        irodori: {
          ...(request.voice?.refWavs && request.voice.refWavs.length > 0
            ? { ref_wavs: request.voice.refWavs }
            : { ref_wav: refWav }),
          ...(styleCaption !== '' ? { style_caption: styleCaption } : {}),
          num_steps: numSteps,
          ...(!mf
            ? {
                ...(cfgScaleText !== undefined ? { cfg_scale_text: cfgScaleText } : {}),
                ...(cfgScaleSpeaker !== undefined ? { cfg_scale_speaker: cfgScaleSpeaker } : {}),
                ...(cfgScaleCaption !== undefined ? { cfg_scale_caption: cfgScaleCaption } : {}),
                ...(cfgScaleStyle !== undefined ? { cfg_scale_style: cfgScaleStyle } : {}),
                ...(cfgScaleTag !== undefined ? { cfg_scale_tag: cfgScaleTag } : {}),
                ...(speakerKvScale !== undefined ? { speaker_kv_scale: speakerKvScale } : {}),
                ...(speakerKvMinT !== undefined ? { speaker_kv_min_t: speakerKvMinT } : {}),
                ...(tScheduleMode !== '' ? { t_schedule_mode: tScheduleMode } : {}),
              }
            : {}),
          ...(durationScale !== undefined ? { duration_scale: durationScale } : {}),
          ...(chunkingEnabled !== undefined ? { chunking_enabled: chunkingEnabled } : {}),
          ...(chunkMinChars !== undefined ? { chunk_min_chars: chunkMinChars } : {}),
          ...(numCandidates !== undefined && numCandidates > 1
            ? { num_candidates: numCandidates }
            : {}),
          ...(continuationWav !== '' && originalText !== ''
            ? { continuation_wav: continuationWav, original_text: originalText }
            : {}),
        },
      },
    };
  }

  return {
    url: `${baseUrl}/v1/audio/speech`,
    body: {
      model: 'irodori-tts',
      input: request.text,
      response_format: 'wav',
      speed,
      irodori: {
        ref_wav: refWav,
        ...(request.voice?.refWavs && request.voice.refWavs.length > 0
          ? { ref_wavs: request.voice.refWavs }
          : {}),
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
    const rawCaption = sanitizeTtsCaption(request.caption ?? request.voice?.caption);
    const caption = resolveRequestCaption(request);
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
