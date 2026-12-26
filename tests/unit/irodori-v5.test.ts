import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyBandoriEnv,
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  TtsConfigSchema,
  type TtsConfig,
} from '../../src/common/configSchema.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { directBandoriVoices } from '../../src/host/ai/polish.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import {
  attachJapaneseTtsDirection,
  buildTranslateMessages,
  DEFAULT_EMOTION_CAPTIONS,
  isJapaneseSpeechText,
} from '../../src/host/ai/ttsText.js';
import { buildStoryService } from '../../src/host/main.js';
import {
  DEFAULT_EMOTION_V5_TAGS,
  DEFAULT_V5_CLARITY_STYLE_CAPTION,
  defaultV5TagForEmotion,
  isIrodoriV5,
  isIrodoriV5Mf,
  isIrodoriV5Rf,
  resolveV5StyleCaption,
  SAFE_SCOPED_V5_TAGS,
  sanitizeV5TaggedText,
  UNSAFE_V5_TAG_RE,
  V5_MF_TRANSLATE_RULES,
  V5_MF_VOICE_DIRECTION_RULES,
} from '../../src/host/tts/irodoriV5.js';
import {
  buildTtsCacheKey,
  buildTtsRequestPayload,
  createSilentWav,
  TtsClient,
} from '../../src/host/tts/ttsClient.js';

const VERIFIED_TIER1_DESCRIPTORS = new Set([
  'calm',
  'composed',
  'matter-of-fact',
  'cheerful',
  'energetic',
  'animated',
  'excited',
  'gentle',
  'warm',
  'tender',
  'breathy',
  'shy',
  'hesitant',
  'startled',
  'surprised',
  'tearful',
  'trembling',
  'fearful',
  'hushed',
  'tense',
  'urgent',
  'flustered',
  'indignant',
  'furious',
  'shouting',
  'exasperated',
  'weary',
  'dejected',
  'curious',
  'playful',
  'teasing',
  'serious',
  'relaxed',
  'conversational',
  'earnest',
  'reflective',
  'nervous',
  'worried',
  'concerned',
  'amused',
  'smiling',
  'smug',
  'confident',
  'determined',
  'soft',
]);

function makeStory(language: 'cn' | 'jp' = 'cn', body = '那个……对不起。') {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: 'v5-story',
    title: 'v5 story',
    language,
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: [
      {
        kind: 'say',
        id: 'b1',
        speakerId: 36,
        displayName: '灯',
        body,
        lipSyncMode: 1,
        motions: [],
      },
    ],
  });
}

function tinyWavResponse(): Response {
  return new Response(new Uint8Array(createSilentWav(0.5)), {
    status: 200,
    headers: { 'content-type': 'audio/wav' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('irodori v5 tag helpers', () => {
  it('matches v5 variant aliases case-insensitively (and v5-mf/v5-rf distinctly)', () => {
    for (const alias of ['v5-mf', 'v5_mf', 'v5-small-mf', 'V5-MF', ' v5_MF ']) {
      expect(isIrodoriV5Mf(alias)).toBe(true);
      expect(isIrodoriV5(alias)).toBe(true);
      expect(isIrodoriV5Rf(alias)).toBe(false);
    }
    for (const alias of ['v5', 'v5-rf', 'v5_rf', 'v5-small', ' v5-rf ', 'V5-RF', 'V5']) {
      expect(isIrodoriV5Rf(alias)).toBe(true);
      expect(isIrodoriV5(alias)).toBe(true);
      expect(isIrodoriV5Mf(alias)).toBe(false);
    }
    expect(isIrodoriV5Mf('v4')).toBe(false);
    expect(isIrodoriV5Mf(undefined)).toBe(false);
    expect(isIrodoriV5Mf('')).toBe(false);
    expect(isIrodoriV5('v4')).toBe(false);
  });

  it('maps emotions to tier-1 default tags with [calm, composed] fallback and negation first', () => {
    expect(DEFAULT_EMOTION_V5_TAGS['平静']).toBe('[calm, composed]');
    for (const [label, tag] of Object.entries(DEFAULT_EMOTION_V5_TAGS)) {
      expect(tag, label).toMatch(/^\[[a-z0-9 ,'-]+\]$/);
      expect(tag, label).not.toBe('[sad]');
      expect(tag.toLowerCase()).toBe(tag);
      const inner = tag.slice(1, -1);
      for (const part of inner.split(',')) {
        expect(VERIFIED_TIER1_DESCRIPTORS.has(part.trim()), `${label}: ${part}`).toBe(true);
      }
      expect(defaultV5TagForEmotion(label)).toBe(tag);
    }
    expect(defaultV5TagForEmotion('gentle')).toBe(DEFAULT_EMOTION_V5_TAGS['温柔']);
    expect(defaultV5TagForEmotion('有点温柔')).toBe(DEFAULT_EMOTION_V5_TAGS['温柔']);
    expect(defaultV5TagForEmotion('未知')).toBe('[calm, composed]');
    expect(defaultV5TagForEmotion(undefined)).toBe('[calm, composed]');
    expect(defaultV5TagForEmotion('不生气')).toBe('[calm, composed]');
    expect(defaultV5TagForEmotion('不开心')).toBe(DEFAULT_EMOTION_V5_TAGS['伤心']);
    expect(defaultV5TagForEmotion('unknown-emotion')).not.toContain('natural');
  });

  it('lowercases tags, replaces tier-2/unlisted words, avoids bare [sad], and strips unsafe tags', () => {
    expect(UNSAFE_V5_TAG_RE.test('[asmr]')).toBe(true);
    expect(
      sanitizeV5TaggedText('[Calm,   Natural][Scared][Tired, Low-Energy][sad][2026]こんにちは', {
        ensureLeadingTag: false,
      }),
    ).toBe('[calm, composed][fearful][weary][dejected, breathy]こんにちは');
    expect(sanitizeV5TaggedText('[Downcast]こんにちは', { ensureLeadingTag: false })).toBe(
      '[dejected]こんにちは',
    );
  });

  it('caps square tags at 4 and strips ASMR / stage directions / numeric tags', () => {
    expect(sanitizeV5TaggedText('[a][b][c][d][e]こんにちは')).toBe('[a][b][c][d]こんにちは');
    const out = sanitizeV5TaggedText(
      '[asmr][耳舐め]【低声でささやく】（温柔地）こんにちは[sighs]、[kissing]世界！[2026]',
      { ensureLeadingTag: false },
    );
    expect(out).not.toContain('asmr');
    expect(out).not.toContain('耳舐め');
    expect(out).not.toContain('【');
    expect(out).not.toContain('温柔');
    expect(out).not.toContain('kissing');
    expect(out).not.toContain('2026');
    expect(out).toContain('[sighs]');
    expect(out).toContain('こんにちは');
    expect(out).toContain('世界！');
  });

  it('keeps balanced safe scoped tags including valid inner nested tags, and removes unbalanced markup', () => {
    const scoped = sanitizeV5TaggedText(
      '<soft>優しく話す</soft><unknown>残る本文</unknown><whisper>未閉鎖の声',
      { ensureLeadingTag: false },
    );
    expect(scoped).toContain('<soft>優しく話す</soft>');
    expect(scoped).toContain('残る本文');
    expect(scoped).not.toContain('<unknown>');
    expect(scoped).not.toContain('</unknown>');
    expect(scoped).toContain('未閉鎖の声');
    expect(scoped).not.toContain('<whisper>');
    expect(SAFE_SCOPED_V5_TAGS).toContain('soft');

    expect(sanitizeV5TaggedText('<soft>閉じない', { ensureLeadingTag: false })).toBe('閉じない');
    expect(
      sanitizeV5TaggedText('<soft>優しく、<slow>ゆっくり</slow>話す</soft>', {
        ensureLeadingTag: false,
      }),
    ).toBe('<soft>優しく、<slow>ゆっくり</slow>話す</soft>');
  });

  it('requires a leading delivery tag (not just sound tag or <slow>), inserts it in canonical position', () => {
    expect(sanitizeV5TaggedText('こんにちは', { emotion: '伤心' })).toBe(
      `${DEFAULT_EMOTION_V5_TAGS['伤心']!}こんにちは`,
    );
    expect(sanitizeV5TaggedText('こんにちは', { emotion: '伤心', ensureLeadingTag: false })).toBe(
      'こんにちは',
    );
    expect(
      sanitizeV5TaggedText('[cheerful]こんにちは', { emotion: '伤心', ensureLeadingTag: true }),
    ).toBe('[cheerful]こんにちは');

    // Sound-only lead does not satisfy delivery tag; fallback goes after sound.
    const soundLead = sanitizeV5TaggedText('[soft breathy sigh]こんにちは', {
      emotion: '平静',
      ensureLeadingTag: true,
    });
    expect(soundLead).toBe(`[soft breathy sigh]${DEFAULT_EMOTION_V5_TAGS['平静']!}こんにちは`);

    // <slow> does not satisfy delivery tag; delivery goes before <slow>.
    expect(
      sanitizeV5TaggedText('<slow>こんにちは</slow>', { emotion: '平静', ensureLeadingTag: true }),
    ).toBe(`${DEFAULT_EMOTION_V5_TAGS['平静']!}<slow>こんにちは</slow>`);
    // Misordered <slow>[calm] normalized to [calm]<slow>.
    expect(
      sanitizeV5TaggedText('<slow>[calm]こんにちは</slow>', {
        emotion: '平静',
        ensureLeadingTag: true,
      }),
    ).toBe('[calm]<slow>こんにちは</slow>');

    // <soft> without inner delivery tag gets fallback INSIDE <soft>.
    expect(
      sanitizeV5TaggedText('<soft>こんにちは</soft>', { emotion: '平静', ensureLeadingTag: true }),
    ).toBe(`<soft>${DEFAULT_EMOTION_V5_TAGS['平静']!}こんにちは</soft>`);
    // <soft> WITH delivery tag keeps it (no duplicate), sound moved outside <soft>.
    expect(
      sanitizeV5TaggedText('<soft>[gentle, breathy]こんにちは</soft>', {
        emotion: '平静',
        ensureLeadingTag: true,
      }),
    ).toBe('<soft>[gentle, breathy]こんにちは</soft>');
    expect(
      sanitizeV5TaggedText('<soft>[soft breathy exhale][teasing, breathy]ふふ</soft>', {
        ensureLeadingTag: true,
      }),
    ).toBe('[soft breathy exhale]<soft>[teasing, breathy]ふふ</soft>');

    // [laughing through speech] IS delivery; [laughing] is event.
    expect(
      sanitizeV5TaggedText('[laughing through speech]ふふ、そうだね', { ensureLeadingTag: true }),
    ).toBe('[laughing through speech]ふふ、そうだね');
    expect(
      sanitizeV5TaggedText('[laughing]あはは', {
        emotion: '开心',
        ensureLeadingTag: true,
      }).startsWith('[laughing]['),
    ).toBe(true);
  });

  it('never returns a bare fallback tag when spoken text is empty after cleaning', () => {
    for (const input of [
      '[轻笑]',
      '(轻笑)',
      '（轻笑）',
      '[pause]',
      '[calm]',
      '【轻笑】',
      '😭😊',
      '  ',
    ]) {
      const out = sanitizeV5TaggedText(input, { emotion: '开心', ensureLeadingTag: true });
      expect(out, input).toBe('');
      expect(out).not.toContain('calm');
    }
  });

  it('strips stray unmatched square brackets cleanly', () => {
    expect(sanitizeV5TaggedText('あ[い]う]え[', { ensureLeadingTag: false })).toBe('あうえ');
    expect(sanitizeV5TaggedText('あ]いう', { ensureLeadingTag: false })).toBe('あいう');
  });

  it('isJapaneseSpeechText tolerates leading English v5 tags', () => {
    expect(isJapaneseSpeechText('[calm, composed]こんにちは')).toBe(true);
    expect(isJapaneseSpeechText('<soft>こんにちは</soft>')).toBe(true);
  });
});

describe('irodori v5 payload / cache / config', () => {
  const baseReq = {
    text: '[asmr]【微笑】こんにちは',
    lineId: 'b1',
    characterId: 36,
    emotion: '开心',
    voice: {
      characterId: 36,
      refWav: '/voices/tomori.wav',
      loraAdapter: '/loras/a.safetensors',
      speakerKvScale: 1.2,
      numSteps: 24,
      cfgScaleSpeaker: 7,
      cfgScaleCaption: 3,
      cfgScaleText: 3,
    },
  };
  const baseCfg = {
    ...DEFAULT_CONFIG.tts,
    provider: 'irodori' as const,
    baseUrl: 'http://localhost:8080',
  };

  it('keeps v4 caption behavior and builds MeanFlow v5 payload (4 steps fixed, no CFG/LoRA/voice_caption)', () => {
    const v4 = buildTtsRequestPayload(baseReq, { ...baseCfg, variant: 'v4' })!;
    const v4Ir = v4.body['irodori'] as Record<string, unknown>;
    expect(v4.body['input']).toBe(baseReq.text);
    expect(v4Ir['caption']).toBeDefined();
    expect(v4Ir['style_caption']).toBeUndefined();
    expect(v4Ir['lora_adapter']).toBe('/loras/a.safetensors');
    expect(v4Ir['cfg_scale_speaker']).toBe(7);

    for (const variant of ['v5-mf', 'V5-MF']) {
      const v5 = buildTtsRequestPayload(
        {
          ...baseReq,
          voice: { ...baseReq.voice, numSteps: 2, voiceCaption: 'young woman, soft voice' },
        },
        { ...baseCfg, variant: variant as TtsConfig['variant'] },
      )!;
      const v5Ir = v5.body['irodori'] as Record<string, unknown>;
      expect(v5Ir['style_caption']).toBeDefined();
      expect(v5Ir['caption']).toBeUndefined();
      expect(v5Ir['voice_caption']).toBeUndefined();
      expect(v5Ir['num_steps']).toBe(4);
      for (const omitted of [
        'lora_adapter',
        'speaker_kv_scale',
        'speaker_kv_min_t',
        'cfg_scale_speaker',
        'cfg_scale_caption',
        'cfg_scale_text',
        'cfg_scale_voice',
        't_schedule_mode',
      ]) {
        expect(v5Ir[omitted]).toBeUndefined();
      }
      expect(v5.body['input']).toBe('[cheerful, energetic]こんにちは');
    }
  });

  it('forces HTTP num_candidates to 1 for v5 regardless of config/request value', () => {
    for (const variant of ['v5-mf', 'v5-rf']) {
      const cfg = { ...baseCfg, variant: variant as TtsConfig['variant'], numCandidates: 4 };
      for (const numCandidates of [undefined, 1, 2, 3]) {
        const payload = buildTtsRequestPayload({ ...baseReq, numCandidates }, cfg)!;
        const ir = payload.body['irodori'] as Record<string, unknown>;
        expect(ir['num_candidates']).toBe(1);
      }
    }
  });

  it('builds v5-rf payload: 40 steps default (24 nonuniform), voice_caption/ref exclusivity, lora & speaker_kv gating', () => {
    const rfCfg = { ...baseCfg, variant: 'v5-rf' as const };
    const cleanVoice = { characterId: 36, refWav: '/voices/tomori.wav' };
    const plain = buildTtsRequestPayload({ ...baseReq, voice: cleanVoice }, rfCfg)!.body[
      'irodori'
    ] as Record<string, unknown>;
    expect(plain['num_steps']).toBe(40);

    const nonuniformDefault = buildTtsRequestPayload(
      { ...baseReq, voice: cleanVoice, tScheduleMode: 'nonuniform' },
      rfCfg,
    )!.body['irodori'] as Record<string, unknown>;
    expect(nonuniformDefault['t_schedule_mode']).toBe('nonuniform');
    expect(nonuniformDefault['num_steps']).toBe(24);

    // MF variant ignores t_schedule_mode (still 4 steps).
    const mfNonuniform = buildTtsRequestPayload(
      { ...baseReq, voice: cleanVoice, tScheduleMode: 'nonuniform' },
      { ...baseCfg, variant: 'v5-mf' },
    )!.body['irodori'] as Record<string, unknown>;
    expect(mfNonuniform['num_steps']).toBe(4);
    expect(mfNonuniform['t_schedule_mode']).toBeUndefined();

    // Invalid schedule mode is omitted.
    const badMode = buildTtsRequestPayload({ ...baseReq, tScheduleMode: 'cosine' }, rfCfg)!.body[
      'irodori'
    ] as Record<string, unknown>;
    expect(badMode['t_schedule_mode']).toBeUndefined();

    // lora_adapter + speaker_kv + CFG + voice_caption + seed pass through for v5-rf.
    const full = buildTtsRequestPayload(
      {
        ...baseReq,
        voiceCaption: 'a bright, youthful feminine voice',
        loraAdapter: '/loras/rf.safetensors',
        seed: 12345,
        cfgScaleVoice: 3.5,
        cfgScaleStyle: 4,
        cfgScaleTag: 2.5,
        tScheduleMode: 'sway',
        voice: { ...baseReq.voice, numSteps: 64, speakerKvMinT: 0.8 },
      },
      rfCfg,
    )!;
    const ir = full.body['irodori'] as Record<string, unknown>;
    expect(ir['num_steps']).toBe(64);
    expect(ir['lora_adapter']).toBe('/loras/rf.safetensors');
    expect(ir['seed']).toBe(12345);
    expect(ir['cfg_scale_voice']).toBe(3.5);
    expect(ir['cfg_scale_style']).toBe(4);
    expect(ir['cfg_scale_tag']).toBe(2.5);
    expect(ir['cfg_scale_text']).toBe(3);
    expect(ir['t_schedule_mode']).toBe('sway');
    expect(ir['speaker_kv_scale']).toBe(1.2);
    expect(ir['speaker_kv_min_t']).toBe(0.8);
    // Speaker ref present -> voice_caption must NOT be sent.
    expect(ir['voice_caption']).toBeUndefined();
    expect(ir['ref_wav']).toBe('/voices/tomori.wav');
    expect(ir['caption']).toBeUndefined();

    // Without speaker ref: voice_caption allowed, speaker_kv omitted, top-level voice 'none'.
    const noRef = buildTtsRequestPayload(
      {
        ...baseReq,
        voiceCaption: 'a bright, youthful feminine voice',
        voice: { characterId: 36 },
        speakerKvScale: 1.3,
      },
      rfCfg,
    )!;
    const noRefIr = noRef.body['irodori'] as Record<string, unknown>;
    expect(noRefIr['voice_caption']).toBe('a bright, youthful feminine voice');
    expect(noRefIr['speaker_kv_scale']).toBeUndefined();
    expect(noRefIr['ref_wav']).toBeUndefined();
    expect(noRef.body['voice']).toBe('none');
  });

  it('never sends ref_wav and ref_wavs together in v4 or v5; ref_wavs wins when non-empty', () => {
    const bothVoice = {
      characterId: 36,
      refWav: '/voices/single.wav',
      refWavs: ['/voices/a.wav', '/voices/b.wav'],
    };
    for (const variant of ['v4', 'v5-mf', 'v5-rf']) {
      const ir = buildTtsRequestPayload(
        { ...baseReq, voice: bothVoice },
        { ...baseCfg, variant: variant as TtsConfig['variant'] },
      )!.body['irodori'] as Record<string, unknown>;
      expect(ir['ref_wavs']).toEqual(['/voices/a.wav', '/voices/b.wav']);
      expect('ref_wav' in ir).toBe(false);

      const onlySingle = buildTtsRequestPayload(
        { ...baseReq, voice: { characterId: 36, refWav: '/voices/single.wav' } },
        { ...baseCfg, variant: variant as TtsConfig['variant'] },
      )!.body['irodori'] as Record<string, unknown>;
      expect(onlySingle['ref_wav']).toBe('/voices/single.wav');
      expect('ref_wavs' in onlySingle).toBe(false);
    }
  });

  it('continuation suppresses auto leading tag while keeping explicit tags and sending pair together', () => {
    const cfg = { ...baseCfg, variant: 'v5-mf' as const };
    const contIr = buildTtsRequestPayload(
      {
        ...baseReq,
        text: 'つづきのセリフです。',
        emotion: '伤心',
        continuationWav: '/tmp/prev.wav',
        originalText: '前のセリフ',
      },
      cfg,
    )!.body['irodori'] as Record<string, unknown>;
    expect(contIr['continuation_wav']).toBe('/tmp/prev.wav');
    expect(contIr['original_text']).toBe('前のセリフ');

    const contPayload = buildTtsRequestPayload(
      {
        ...baseReq,
        text: 'つづきのセリフです。',
        emotion: '伤心',
        continuationWav: '/tmp/prev.wav',
        originalText: '前のセリフ',
      },
      cfg,
    )!;
    expect(contPayload.body['input']).toBe('つづきのセリフです。');

    const explicitCont = buildTtsRequestPayload(
      {
        ...baseReq,
        text: '[whisper, breathy]つづき',
        emotion: '伤心',
        continuationWav: '/tmp/prev.wav',
        originalText: '前のセリフ',
      },
      cfg,
    )!;
    expect(explicitCont.body['input']).toBe('[whisper, breathy]つづき');

    const halfPair = buildTtsRequestPayload(
      { ...baseReq, text: '本文です。', continuationWav: '/tmp/prev.wav', originalText: '  ' },
      cfg,
    )!;
    expect(halfPair.body['input']).toBe(`${defaultV5TagForEmotion(baseReq.emotion)}本文です。`);
    const halfIr = halfPair.body['irodori'] as Record<string, unknown>;
    expect(halfIr['continuation_wav']).toBeUndefined();
    expect(halfIr['original_text']).toBeUndefined();
  });

  it('style_caption in v5 never falls back to JP voice.caption, JP request.caption, or JP defaults', () => {
    for (const variant of ['v5-mf', 'v5-rf']) {
      const cfg = { ...baseCfg, variant: variant as TtsConfig['variant'] };
      const payload = buildTtsRequestPayload(
        {
          text: 'うるさい！',
          lineId: 'b1',
          characterId: 36,
          emotion: '生气',
          caption: '張り詰めた強いトーン、はっきりとした語尾',
          voice: {
            characterId: 36,
            refWav: '/ref.wav',
            caption: '落ち着いた自然なトーン、明瞭な発音',
          },
        },
        cfg,
      )!;
      const ir = payload.body['irodori'] as Record<string, unknown>;
      const style = String(ir['style_caption'] ?? '');
      expect(style).not.toMatch(/[ぁ-んァ-ヶ]/);
      expect(style).not.toBe(DEFAULT_EMOTION_CAPTIONS['平静']);
      expect(style.length).toBeGreaterThan(0);
      expect(ir['caption']).toBeUndefined();

      // v4 still uses the Japanese caption pipeline unchanged.
      const v4Ir = buildTtsRequestPayload(
        {
          text: 'うるさい！',
          lineId: 'b1',
          characterId: 36,
          emotion: '生气',
          caption: '張り詰めた強いトーン、はっきりとした語尾',
          voice: { characterId: 36, refWav: '/ref.wav', caption: '落ち着いた声で' },
        },
        { ...baseCfg, variant: 'v4' },
      )!.body['irodori'] as Record<string, unknown>;
      // v4 sanitizer keeps its exact existing spacing behavior (spaces after `、`).
      expect(String(v4Ir['caption']).replace(/\s+/g, '')).toBe(
        '張り詰めた強いトーン、はっきりとした語尾',
      );
      expect(v4Ir['style_caption']).toBeUndefined();
    }
  });

  it('does not pre-divide duration_scale by speed in client payload', () => {
    const payload = buildTtsRequestPayload(
      { ...baseReq, durationScale: 1.2, speed: 1.08 },
      { ...baseCfg, variant: 'v5-mf' },
    )!;
    expect(payload.body['speed']).toBeCloseTo(1.08, 5);
    expect((payload.body['irodori'] as Record<string, unknown>)['duration_scale']).toBe(1.2);
  });

  it('cache key uses v2 prefix, hashes effective fields (emotion/style_caption/voice_caption/params/refs/seed/text)', () => {
    const v5Cfg = { ...baseCfg, variant: 'v5-mf' as const };
    const rfCfg = { ...baseCfg, variant: 'v5-rf' as const };
    const kBase = buildTtsCacheKey(baseReq, 'irodori', v5Cfg);
    expect(kBase).toMatch(/v2/);
    expect(kBase).not.toContain(':');
    expect(kBase).not.toContain('/');

    // Baseline behavior without request.caption: resolved style_caption changes with voice.caption or request.caption.
    const cleanReq = {
      text: 'こんにちは',
      lineId: 'b1',
      characterId: 36,
      emotion: '平静',
      voice: { characterId: 36, refWav: '/ref.wav' },
    };
    const cleanBase = buildTtsCacheKey(cleanReq, 'irodori', v5Cfg);
    for (const delta of [
      { emotion: '开心' },
      { caption: 'bright, lively delivery' },
      { voice: { characterId: 36, refWav: '/ref.wav', caption: 'warm, soft delivery' } },
      { durationScale: 1.15 },
      { speed: 1.05 },
      { seed: 99 },
      { text: 'こんにちは！' },
      { text: 'さようなら' },
      { numCandidates: 2 }, // not sent differently -> must NOT change key!
    ]) {
      const changed = buildTtsCacheKey({ ...cleanReq, ...delta }, 'irodori', v5Cfg);
      if (delta && 'numCandidates' in delta) {
        expect(changed).toBe(cleanBase);
      } else {
        expect(changed, JSON.stringify(delta)).not.toBe(cleanBase);
      }
    }

    // MF-only params that are NOT sent must not collide when effective params differ.
    expect(
      buildTtsCacheKey(
        { ...cleanReq, voice: { ...cleanReq.voice, numSteps: 2 } },
        'irodori',
        v5Cfg,
      ),
    ).toBe(
      buildTtsCacheKey(
        { ...cleanReq, voice: { ...cleanReq.voice, numSteps: 64 } },
        'irodori',
        v5Cfg,
      ),
    );

    // RF effective params change key: cfg_scale_*, t_schedule_mode, voice_caption (only without ref).
    const rfBase = buildTtsCacheKey(cleanReq, 'irodori', rfCfg);
    for (const delta of [{ cfgScaleText: 4 }, { cfgScaleTag: 2 }, { tScheduleMode: 'sway' }]) {
      expect(buildTtsCacheKey({ ...cleanReq, ...delta }, 'irodori', rfCfg)).not.toBe(rfBase);
    }
    // voice_caption is only effective (sent) without speaker ref: with ref it never changes key.
    expect(
      buildTtsCacheKey({ ...cleanReq, voiceCaption: 'deep male voice' }, 'irodori', rfCfg),
    ).toBe(rfBase);
    const noRefReq = { ...cleanReq, voice: { characterId: 36 } };
    expect(
      buildTtsCacheKey({ ...noRefReq, voiceCaption: 'deep male voice' }, 'irodori', rfCfg),
    ).not.toBe(buildTtsCacheKey(noRefReq, 'irodori', rfCfg));

    // v4 keys ignore v5-only fields (unchanged for durationScale/numCandidates/clarity), and aliases match.
    const v4Default = buildTtsCacheKey(cleanReq, 'irodori');
    expect(buildTtsCacheKey(cleanReq, 'irodori', { variant: 'v4' })).toBe(v4Default);
    expect(
      buildTtsCacheKey({ ...cleanReq, durationScale: 1.3, numCandidates: 3 }, 'irodori', {
        variant: 'v4',
      }),
    ).toBe(v4Default);
    expect(buildTtsCacheKey(cleanReq, 'irodori', 'v5')).toBe(
      buildTtsCacheKey(cleanReq, 'irodori', 'v5-rf'),
    );
    expect(buildTtsCacheKey(cleanReq, 'irodori', 'V5-MF')).toBe(
      buildTtsCacheKey(cleanReq, 'irodori', 'v5-mf'),
    );

    // Never embeds API key material in key.
    const secretCfg = { ...v5Cfg, apiKey: 'sk-super-secret-key' };
    const secretKey = buildTtsCacheKey(cleanReq, 'irodori', secretCfg);
    expect(secretKey).not.toContain('sk-super-secret');
  });

  it('parses tts.variant default and BANDORI_TTS_VARIANT / T_SCHEDULE_MODE env overrides', () => {
    expect(TtsConfigSchema.parse({}).variant).toBe('v4');
    expect(TtsConfigSchema.safeParse({ variant: 'v5_mf' }).success).toBe(false);

    const cfg = applyBandoriEnv(BandoriConfigSchema.parse({}), {
      BANDORI_TTS_VARIANT: ' V5_MF ',
      BANDORI_TTS_T_SCHEDULE_MODE: ' SWAY ',
    });
    expect(cfg.tts.variant).toBe('v5-mf');
    expect(cfg.tts.tScheduleMode).toBe('sway');

    for (const mode of ['linear', 'sway', 'nonuniform']) {
      expect(
        applyBandoriEnv(BandoriConfigSchema.parse({}), { BANDORI_TTS_T_SCHEDULE_MODE: mode }).tts
          .tScheduleMode,
      ).toBe(mode);
    }
    expect(() =>
      applyBandoriEnv(BandoriConfigSchema.parse({}), { BANDORI_TTS_T_SCHEDULE_MODE: 'cosine' }),
    ).toThrow();
  });

  it('supports snake_case YAML aliases for v5 TTS options with camelCase precedence', async () => {
    const { parseConfigYaml } = await import('../../src/host/config/loader.js');
    const yamlText = [
      'tts:',
      '  variant: v5-rf',
      '  t_schedule_mode: nonuniform',
      '  num_steps: 40',
      '  duration_scale: 1.1',
      '  style_caption: "calm, measured delivery"',
      '  voice_caption: "young woman, bright pitch"',
      '  cfg_scale_style: 4',
      '  cfg_scale_tag: 5',
      '  cfg_scale_text: 3',
      '  cfg_scale_speaker: 4',
      '  cfg_scale_voice: 2.5',
      '  num_candidates: 2',
      '  continuation_wav: /tmp/c.wav',
      '  original_text: 前文',
      '  lora_adapter: /loras/a.safetensors',
      '',
    ].join('\n');
    const parsed = BandoriConfigSchema.parse(parseConfigYaml(yamlText));
    expect(parsed.tts).toMatchObject({
      variant: 'v5-rf',
      tScheduleMode: 'nonuniform',
      numSteps: 40,
      durationScale: 1.1,
      styleCaption: 'calm, measured delivery',
      voiceCaption: 'young woman, bright pitch',
      cfgScaleStyle: 4,
      cfgScaleTag: 5,
      cfgScaleText: 3,
      cfgScaleSpeaker: 4,
      cfgScaleVoice: 2.5,
      numCandidates: 2,
      continuationWav: '/tmp/c.wav',
      originalText: '前文',
      loraAdapter: '/loras/a.safetensors',
    });
    expect(TtsConfigSchema.parse({ t_schedule_mode: 'sway', num_steps: 32 }).numSteps).toBe(32);
    expect(TtsConfigSchema.parse({ num_steps: 32, numSteps: 48 }).numSteps).toBe(48);
  });

  it('schema documents duration_scale / speed server combination and num_candidates HTTP=1 reason', async () => {
    const { TtsConfigObjectSchema } = await import('../../src/common/configSchema.js');
    const durDesc = TtsConfigObjectSchema.shape.durationScale.description ?? '';
    const candDesc = TtsConfigObjectSchema.shape.numCandidates.description ?? '';
    expect(durDesc).toContain('duration_scale');
    expect(durDesc).toContain('speed');
    expect(candDesc.toLowerCase()).toContain('1');
  });

  it('resolves v5 style captions with bucket-aware clarity and <=256 token / <=1000 char cap', () => {
    expect(DEFAULT_V5_CLARITY_STYLE_CAPTION).toBe(
      'steady, even delivery at a moderate pace, clear articulation',
    );
    expect(resolveV5StyleCaption('base style', { clarityEnabled: false })).toBe('base style');
    expect(resolveV5StyleCaption('', { clarityEnabled: true })).toBe(
      DEFAULT_V5_CLARITY_STYLE_CAPTION,
    );

    // High-energy: only clear articulation, intelligible diction — no moderate/steady/gentle clauses.
    for (const emotion of [
      '生气',
      '愤怒',
      '激动',
      '兴奋',
      '恐惧',
      '害怕',
      '紧张',
      '焦虑',
      'angry',
      'panicked',
    ]) {
      const out = resolveV5StyleCaption('angry delivery', {
        clarityEnabled: true,
        emotion,
        defaultStyleCaption: DEFAULT_V5_CLARITY_STYLE_CAPTION + ', gentle natural tone',
      });
      expect(out.toLowerCase(), emotion).toContain('clear articulation');
      expect(out.toLowerCase(), emotion).toContain('intelligible diction');
      expect(out.toLowerCase(), emotion).not.toContain('moderate pace');
      expect(out.toLowerCase(), emotion).not.toContain('steady');
      expect(out.toLowerCase(), emotion).not.toContain('gentle natural tone');
    }

    // Sad / weary / soft / whisper bucket.
    for (const emotion of ['伤心', '疲惫', 'soft', 'whisper']) {
      expect(resolveV5StyleCaption('', { clarityEnabled: true, emotion })).toBe(
        'clear articulation, natural phrasing',
      );
    }

    // Case-insensitive dedupe of clear articulation.
    const dedup = resolveV5StyleCaption('warm tone, Clear Articulation', {
      clarityEnabled: true,
    });
    expect(dedup.toLowerCase().split('clear articulation').length - 1).toBe(1);

    // JP base also merges clarity inside resolveV5StyleCaption itself (transport filters JP separately).
    expect(resolveV5StyleCaption('落ち着いたトーン', { clarityEnabled: true })).toContain(
      '落ち着いたトーン',
    );

    // Token & char cap: long input of multi-word clauses never cuts mid-word and stays <=1000 chars.
    const long = Array.from(
      { length: 120 },
      (_, i) => `phrase number ${i} with several descriptive words`,
    ).join(', ');
    const capped = resolveV5StyleCaption(long, { clarityEnabled: true });
    expect(capped.length).toBeLessThanOrEqual(1000);
    expect(capped.endsWith('words') || /[a-z]+$/i.test(capped)).toBe(true);
    expect(capped).not.toMatch(/\.\.\./);
  });

  it('never sends HTTP for v5 tag-only input; real HTTP fetch receives sanitized input and headers', async () => {
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
        calls.push({
          url: String(url),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          headers,
        });
        return tinyWavResponse();
      }),
    );

    const client = new TtsClient({
      config: {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori',
        baseUrl: 'http://tts.local:8088',
        apiKey: 'test-token-123',
        variant: 'v5-mf',
      },
      cacheDir: null,
      maxRetries: 0,
    });

    const onlyCue = await client.synthesize({
      text: '[轻笑]',
      lineId: 'cue',
      characterId: 36,
      emotion: '开心',
      voice: { characterId: 36, refWav: '/ref.wav' },
    });
    expect(onlyCue.silent).toBe(true);
    expect(onlyCue.fallbackReason).toBe('empty_text');
    expect(calls).toHaveLength(0);

    const real = await client.synthesize({
      text: '[Cheerful]やった😭♪！',
      lineId: 'line-1',
      characterId: 36,
      emotion: '开心',
      voice: { characterId: 36, refWav: '/ref.wav' },
    });
    expect(real.silent).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://tts.local:8088/v1/audio/speech');
    expect(calls[0]!.headers['content-type']).toBe('application/json');
    expect(calls[0]!.headers['authorization']).toBe('Bearer test-token-123');
    expect(calls[0]!.body['input']).toBe('[cheerful]やった！');
    const ir = calls[0]!.body['irodori'] as Record<string, unknown>;
    expect(ir['num_steps']).toBe(4);
    expect(ir['num_candidates']).toBe(1);
  });

  it('reuses disk cache key only when effective fields match (real cache round-trip in temp dir)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bandori-tts-cache-'));
    try {
      let fetchCount = 0;
      const fetchMock = vi.fn(async () => {
        fetchCount += 1;
        return tinyWavResponse();
      });
      vi.stubGlobal('fetch', fetchMock);
      const cfg = {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori' as const,
        baseUrl: 'http://tts.local:8088',
        variant: 'v5-mf' as const,
      };
      const c1 = new TtsClient({ config: cfg, cacheDir: dir, maxRetries: 0 });
      await c1.synthesize({ text: 'こんにちは', lineId: 'a', characterId: 36, emotion: '平静' });
      await c1.synthesize({ text: 'こんにちは', lineId: 'a', characterId: 36, emotion: '平静' });
      expect(fetchCount).toBe(1);
      await c1.synthesize({ text: 'こんにちは', lineId: 'a', characterId: 36, emotion: '伤心' });
      expect(fetchCount).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('irodori v5 AI prompts, voice direction, and behavioral wiring', () => {
  it('emits variant-specific non-contradictory MF vs RF rules with correct tag examples and order rules', () => {
    expect(V5_MF_TRANSLATE_RULES).toContain('かける');
    expect(V5_MF_TRANSLATE_RULES).toContain('ASMR');
    expect(V5_MF_TRANSLATE_RULES).toContain('NSFW');
    expect(V5_MF_VOICE_DIRECTION_RULES).toContain('English');
    expect(V5_MF_VOICE_DIRECTION_RULES).toContain('clear articulation');

    for (const tag of SAFE_SCOPED_V5_TAGS) expect(V5_MF_TRANSLATE_RULES).toContain(`<${tag}>`);
    for (const tag of [
      '[pause]',
      '[brief pause]',
      '[soft inhalation]',
      '[soft exhale]',
      '[soft breathy chuckle]',
      '[soft breathy giggle]',
      '[sharp gasp]',
      '[soft breathy sigh]',
      '[laughing]',
    ]) {
      expect(V5_MF_TRANSLATE_RULES).toContain(tag);
    }
    for (const badTag of [
      '[sighs]',
      '[laughs]',
      '[breath]',
      '[soft]',
      '[sad]',
      '[calm, natural]',
    ]) {
      expect(V5_MF_TRANSLATE_RULES).not.toContain(badTag);
    }

    const story = makeStory();
    const beat = story.beats.find((b) => b.kind === 'say')!;
    if (beat.kind !== 'say') throw new Error('expected say beat');

    const v4Prompt = buildTranslateMessages(
      [{ beat, index: 0 }],
      story.title,
      undefined,
      [36],
      'v4',
    )[0]!.content;
    expect(v4Prompt).toContain('Optional Irodori inline mood emoji');

    const mfPrompt = buildTranslateMessages(
      [{ beat, index: 0 }],
      story.title,
      undefined,
      [36],
      'V5-MF',
    )[0]!.content;
    expect(mfPrompt).not.toContain('Optional Irodori inline mood emoji');
    expect(mfPrompt).not.toContain('😭');
    expect(mfPrompt).not.toContain('CFG');
    expect(mfPrompt).not.toContain('voice_caption');
    expect(mfPrompt).toContain('4');
    expect(mfPrompt).toContain('NEVER output mood emoji');
    expect(mfPrompt).not.toContain('short JP prosody');
    expect(mfPrompt).toContain('[calm, composed]');
    expect(mfPrompt).not.toContain('[sad]');
    expect(mfPrompt).not.toContain('[calm, natural]');

    for (const variant of ['v5-rf', 'V5-RF']) {
      const rfPrompt = buildTranslateMessages(
        [{ beat, index: 0 }],
        story.title,
        undefined,
        [36],
        variant,
      )[0]!.content;
      expect(rfPrompt).not.toContain('Optional Irodori inline mood emoji');
      expect(rfPrompt).not.toContain('😭');
      expect(rfPrompt).toContain('NEVER output mood emoji');
      expect(rfPrompt).not.toContain('v5-Small-MF');
      expect(rfPrompt).not.toContain('MeanFlow');
      expect(rfPrompt).not.toContain('4 steps');
      expect(rfPrompt).not.toContain('without CFG');
      expect(rfPrompt).toContain('40');
      expect(rfPrompt).toContain('voice_caption');
      expect(rfPrompt).toContain('cfg_scale');
      expect(rfPrompt).not.toContain('short JP prosody');
      expect(rfPrompt).not.toContain('[sighs]');
      expect(rfPrompt).not.toContain('[laughs]');
      expect(rfPrompt).not.toContain('[breath]');
      expect(rfPrompt).not.toContain('[soft]');
    }
  });

  it('sanitizes translated v5 captions and tags (never JP template fallback), keeps v4 JP captions', async () => {
    for (const variant of ['v5-mf', 'v5-rf']) {
      const llm = createMockLlmClient(() =>
        JSON.stringify({
          lines: [
            {
              beatId: 'b1',
              jpText: '[SCARED][sad]ごめんなさい……😭',
              emotion: '伤心',
              ttsCaption: '優しく、落ち着いて話す',
              ttsSpeed: 0.95,
              specialScene: false,
            },
          ],
        }),
      );
      const res = await attachJapaneseTtsDirection({
        llm,
        story: makeStory(),
        ttsVariant: variant,
      });
      const beat = res.story.beats[0]!;
      if (beat.kind !== 'say') throw new Error('expected say');
      expect(beat.voice?.textOverride).not.toContain('😭');
      expect(beat.voice?.textOverride).not.toContain('scared');
      expect(beat.voice?.textOverride).not.toContain('[sad]');
      expect(beat.voice?.ttsCaption ?? '').not.toMatch(/[ぁ-んァ-ヶ]/);
      expect(Object.values(DEFAULT_EMOTION_CAPTIONS)).not.toContain(beat.voice?.ttsCaption);
    }

    // v4 keeps Japanese caption fallback.
    const v4Llm = createMockLlmClient(() =>
      JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: 'ごめんなさい……',
            emotion: '伤心',
            ttsCaption: '温柔地',
            ttsSpeed: 0.95,
            specialScene: false,
          },
        ],
      }),
    );
    const v4Res = await attachJapaneseTtsDirection({
      llm: v4Llm,
      story: makeStory(),
      ttsVariant: 'v4',
    });
    const v4Beat = v4Res.story.beats[0]!;
    expect(v4Beat.kind === 'say' ? v4Beat.voice?.ttsCaption : '').toBe(
      DEFAULT_EMOTION_CAPTIONS['伤心'],
    );
  });

  it('uses English captions and non-JP conventions for v5 JP pass-through and rescue prompts', async () => {
    // JP pass-through: story.language === 'jp'
    const jpStory = makeStory('jp', 'ごめんなさい……');
    const jpLlm = createMockLlmClient(() => JSON.stringify({ lines: [] }));
    const jpV5 = await attachJapaneseTtsDirection({
      llm: jpLlm,
      story: jpStory,
      ttsVariant: 'v5-rf',
    });
    const jpBeat = jpV5.story.beats[0]!;
    expect(jpBeat.kind === 'say' ? (jpBeat.voice?.ttsCaption ?? '') : '').not.toMatch(
      /[ぁ-んァ-ヶ]/,
    );
    expect(Object.values(DEFAULT_EMOTION_CAPTIONS)).not.toContain(
      jpBeat.kind === 'say' ? jpBeat.voice?.ttsCaption : '',
    );

    // Rescue pass prompt inspection: return invalid JP in first pass to force rescue.
    for (const variant of ['v5-mf', 'v5-rf']) {
      const seenStages: Array<{ stage: string; system: string }> = [];
      const llm = createMockLlmClient((ctx) => {
        const system = ctx.request.messages[0]?.content ?? '';
        seenStages.push({ stage: ctx.request.stage ?? '', system });
        if (ctx.request.stage === 'tts-translate-rescue') {
          return JSON.stringify({
            lines: [
              {
                beatId: 'b1',
                jpText: 'ごめんね',
                emotion: '伤心',
                ttsCaption: 'soft, apologetic tone, clear articulation',
              },
            ],
          });
        }
        return JSON.stringify({ lines: [{ beatId: 'b1', jpText: '中文简体残留' }] });
      });
      const res = await attachJapaneseTtsDirection({
        llm,
        story: makeStory(),
        ttsVariant: variant,
      });
      const rescue = seenStages.find((s) => s.stage === 'tts-translate-rescue');
      expect(rescue).toBeDefined();
      expect(rescue!.system).not.toContain('short JP prosody');
      if (variant === 'v5-mf') {
        expect(rescue!.system).not.toContain('CFG');
        expect(rescue!.system).not.toContain('voice_caption');
      } else {
        expect(rescue!.system).not.toContain('v5-Small-MF');
        expect(rescue!.system).not.toContain('4 steps');
        expect(rescue!.system).toContain('40');
      }
      expect(res.translated).toBe(1);
      const b = res.story.beats[0]!;
      expect(b.kind === 'say' ? b.voice?.ttsCaption : '').toBe(
        'soft, apologetic tone, clear articulation',
      );
    }
  });

  it('v5 caption sanitizer has no JP fill, no ... -> 。 conversion, and word-boundary cap', async () => {
    const { sanitizeTtsCaption: transportSanitize } =
      await import('../../src/host/tts/ttsClient.js');
    const { sanitizeTtsCaption: aiSanitize } = await import('../../src/host/ai/ttsText.js');
    expect(transportSanitize('張り詰めた強いトーン', 'v5-mf')).toBe('');
    expect(aiSanitize('優しく', '伤心', 'v5-rf')).toBe('');
    expect(transportSanitize('soft... gentle... clear articulation', 'v5-rf')).toContain('...');
    const longEn = Array.from({ length: 40 }, (_, i) => `delivering softly phrase${i}`).join(', ');
    const cleaned = transportSanitize(longEn, 'v5-mf');
    expect(cleaned.length).toBeGreaterThan(120);
    expect(cleaned.length).toBeLessThanOrEqual(1000);
    // No mid-word cut at 120.
    expect(longEn.startsWith(cleaned)).toBe(true);
    expect(cleaned.endsWith('phrase')).toBe(false);
  });

  it('directs v5 voices in variant-specific English prompts while keeping v4 JP rules', async () => {
    const prompts: Array<{ variant: string; system: string }> = [];
    let currentVariant = '';
    const llm = createMockLlmClient(({ request }) => {
      prompts.push({
        variant: currentVariant,
        system: request.messages.map((m) => m.content).join('\n'),
      });
      return JSON.stringify({
        directions: [{ id: 'b1', ttsCaption: 'gentle, apologetic tone, clear articulation' }],
      });
    });
    const story = makeStory();
    for (const variant of ['v5-mf', 'v5-rf', 'v4']) {
      currentVariant = variant;
      const res = await directBandoriVoices({ story, llm, ttsVariant: variant });
      expect(res.directedCount).toBe(1);
    }
    expect(prompts[0]!.system).toContain('style_caption');
    expect(prompts[0]!.system).not.toContain('CFG');
    expect(prompts[1]!.system).not.toContain('v5-Small-MF');
    expect(prompts[1]!.system).not.toContain('4 steps');
    expect(prompts[1]!.system).toContain('style_caption');
    expect(prompts[2]!.system).toContain('Every `ttsCaption` MUST be natural Japanese with kana');
  });

  it('wires ttsVariant behaviorally through reviseBandoriStory, buildStoryService.revise, and export voice resolution', async () => {
    // 1. reviseBandoriStory behavioral wiring (no custom translateDirtyLines -> real attachJapaneseTtsDirection).
    const seenPrompts: string[] = [];
    const llm = createMockLlmClient(({ request }) => {
      seenPrompts.push(`${request.stage}\n${request.messages.map((m) => m.content).join('\n')}`);
      if (request.stage === 'revise' || request.stage === 'story-revise') {
        return JSON.stringify({
          title: 'v5 story',
          ops: [{ op: 'replace', id: 'b1', patch: { body: '吵死了！别说了！' } }],
        });
      }
      return JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: 'うるさい！😭',
            emotion: '生气',
            ttsCaption: '張り詰めた強いトーン',
          },
        ],
      });
    });
    const revised = await reviseBandoriStory({
      story: makeStory(),
      instruction: '怒らせて',
      llm,
      ttsVariant: 'V5-RF',
    });
    const revBeat = revised.story.beats.find((b) => b.id === 'b1')!;
    expect(seenPrompts.some((p) => p.startsWith('tts-translate') && p.includes('40'))).toBe(true);
    expect(
      seenPrompts.some((p) => p.includes('v5-Small-MF') && p.startsWith('tts-translate')),
    ).toBe(false);
    expect(revBeat.kind === 'say' ? (revBeat.voice?.ttsCaption ?? '') : '').not.toMatch(
      /[ぁ-んァ-ヶ]/,
    );
    expect(revBeat.kind === 'say' ? (revBeat.voice?.textOverride ?? '') : '').not.toContain('😭');

    // 2. buildStoryService.revise receives ttsVariant via aiOptions (same wiring main.ts passes from config.tts.variant).
    const cfg = applyBandoriEnv(BandoriConfigSchema.parse({}), {
      BANDORI_TTS_VARIANT: 'V5-MF',
    });
    expect(cfg.tts.variant).toBe('v5-mf');
    const servicePrompts: string[] = [];
    const serviceLlm = createMockLlmClient(({ request }) => {
      servicePrompts.push(`${request.stage}: ${request.messages.map((m) => m.content).join('\n')}`);
      if (request.stage === 'revise' || request.stage === 'story-revise') {
        return JSON.stringify({
          title: 'v5 story',
          ops: [{ op: 'replace', id: 'b1', patch: { body: '今天真的好开心！' } }],
        });
      }
      return JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: 'うれしいな！',
            emotion: '开心',
            ttsCaption: '明るく楽しそうに',
          },
        ],
      });
    });
    const stubCatalog = {
      backgrounds: async () => [],
      bgm: async () => [],
      se: async () => [],
      outfits: async () => [],
    };
    const service = buildStoryService(
      stubCatalog as never,
      serviceLlm,
      null,
      undefined,
      undefined,
      { log() {}, warn() {}, error() {}, info() {} } as never,
      undefined,
      null,
      [],
      { ttsVariant: cfg.tts.variant },
    );
    const svcOut = await service.revise!({ story: makeStory(), instruction: '嬉しくして' });
    const svcBeat = svcOut.story.beats[0]!;
    expect(
      servicePrompts.some((p) => p.startsWith('tts-translate:') && p.includes('MeanFlow')),
    ).toBe(true);
    expect(svcBeat.kind === 'say' ? (svcBeat.voice?.ttsCaption ?? '') : '').not.toMatch(
      /[ぁ-んァ-ヶ]/,
    );
  });

  it('oneshot registry resolveVoice adapts profile by variant (no v4 steps/CFG/JP caption leaking into v5)', async () => {
    const { createBangOneshotRegistry } = await import('../../src/host/tts/bangOneshotRegistry.js');
    const reg = createBangOneshotRegistry({
      persona_storage: [
        { persona_id: 'tomori', ref_audio_path: '/refs/tomori.wav', num_steps: 24 },
      ],
      emotion_storage: [{ persona_id: 'tomori', emotion: '平静', caption: '落ち着いた声。' }],
    });
    const v4Profile = reg.resolveVoice(36, '平静', 'v4')!;
    expect(v4Profile.caption).toBe('落ち着いた声。');
    expect(v4Profile.numSteps).toBe(24);

    const mfProfile = reg.resolveVoice(36, '平静', 'V5-MF')!;
    const mfIr = buildTtsRequestPayload(
      { text: 'こんにちは', lineId: 'b1', characterId: 36, emotion: '平静', voice: mfProfile },
      {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori',
        baseUrl: 'http://localhost:8080',
        variant: 'v5-mf',
      },
    )!.body['irodori'] as Record<string, unknown>;
    expect(mfIr['num_steps']).toBe(4);
    expect(String(mfIr['style_caption'] ?? '')).not.toMatch(/[ぁ-んァ-ヶ]/);
    expect(mfIr['cfg_scale_speaker']).toBeUndefined();

    const rfProfile = reg.resolveVoice(36, '平静', 'v5-rf')!;
    const rfIr = buildTtsRequestPayload(
      { text: 'こんにちは', lineId: 'b1', characterId: 36, emotion: '平静', voice: rfProfile },
      {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori',
        baseUrl: 'http://localhost:8080',
        variant: 'v5-rf',
      },
    )!.body['irodori'] as Record<string, unknown>;
    expect(rfIr['num_steps']).toBe(40);
    expect(String(rfIr['style_caption'] ?? '')).not.toMatch(/[ぁ-んァ-ヶ]/);
    expect(rfIr['cfg_scale_speaker']).toBeUndefined();
  });
});
