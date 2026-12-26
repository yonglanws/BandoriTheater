import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import {
  applyBandoriEnv,
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  TtsConfigSchema,
} from '../../src/common/configSchema.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { directBandoriVoices } from '../../src/host/ai/polish.js';
import {
  attachJapaneseTtsDirection,
  buildTranslateMessages,
  isJapaneseSpeechText,
} from '../../src/host/ai/ttsText.js';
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
import { buildTtsCacheKey, buildTtsRequestPayload } from '../../src/host/tts/ttsClient.js';

describe('irodori v5-Small-MF tag helpers', () => {
  it('matches only v5 variant aliases', () => {
    expect(isIrodoriV5Mf('v5-mf')).toBe(true);
    expect(isIrodoriV5Mf('v5_mf')).toBe(true);
    expect(isIrodoriV5Mf('v5-small-mf')).toBe(true);
    expect(isIrodoriV5Mf('v4')).toBe(false);
    expect(isIrodoriV5Mf(undefined)).toBe(false);
    expect(isIrodoriV5Mf('')).toBe(false);
  });

  it('matches v5-rf aliases and includes both v5 families in isIrodoriV5', () => {
    for (const alias of ['v5', 'v5-rf', 'v5_rf', 'v5-small', ' v5-rf ']) {
      expect(isIrodoriV5Rf(alias)).toBe(true);
      expect(isIrodoriV5(alias)).toBe(true);
      expect(isIrodoriV5Mf(alias)).toBe(false);
    }
    expect(isIrodoriV5Rf('v5-mf')).toBe(false);
    expect(isIrodoriV5Rf('v4')).toBe(false);
    expect(isIrodoriV5('v5-mf')).toBe(true);
    expect(isIrodoriV5('v5_mf')).toBe(true);
    expect(isIrodoriV5('v4')).toBe(false);
    expect(isIrodoriV5(undefined)).toBe(false);
  });

  it('maps base and expanded emotions (plus English aliases) and applies negation first', () => {
    expect(DEFAULT_EMOTION_V5_TAGS).toMatchObject({
      平静: '[calm, natural]',
      开心: '[cheerful, energetic]',
      生气: '[irritated, firm]',
      伤心: '[sad, soft]',
      害羞: '[shy, hesitant]',
      惊讶: '[startled, breathy]',
    });
    for (const label of [
      '温柔',
      '紧张',
      '焦虑',
      '害怕',
      '恐惧',
      '担忧',
      '担心',
      '得意',
      '骄傲',
      '疲惫',
      '累',
      '激动',
      '兴奋',
      '认真',
      '严肃',
      '调侃',
      '戏谑',
      '失落',
      '低落',
      '困惑',
      '疑惑',
      '委屈',
    ]) {
      expect(DEFAULT_EMOTION_V5_TAGS[label], label).toMatch(/^\[.+\]$/);
      expect(defaultV5TagForEmotion(label)).toBe(DEFAULT_EMOTION_V5_TAGS[label]);
    }
    expect(defaultV5TagForEmotion('gentle')).toBe(DEFAULT_EMOTION_V5_TAGS['温柔']);
    expect(defaultV5TagForEmotion('proud')).toBe(DEFAULT_EMOTION_V5_TAGS['得意']);
    expect(defaultV5TagForEmotion('有点温柔')).toBe(DEFAULT_EMOTION_V5_TAGS['温柔']);
    expect(defaultV5TagForEmotion('不开心')).toBe('[sad, soft]');
    expect(defaultV5TagForEmotion('她今天不高兴呢')).toBe('[sad, soft]');
    expect(defaultV5TagForEmotion('不生气')).toBe('[calm, natural]');
    expect(defaultV5TagForEmotion('一点也不害羞')).toBe('[calm, natural]');
    expect(defaultV5TagForEmotion('未知')).toBe('[calm, natural]');
    expect(defaultV5TagForEmotion(undefined)).toBe('[calm, natural]');
  });

  it('strips ASMR/NSFW tags and Chinese stage directions', () => {
    expect(UNSAFE_V5_TAG_RE.test('[asmr]')).toBe(true);
    expect(UNSAFE_V5_TAG_RE.test('[moaning]')).toBe(true);

    const out = sanitizeV5TaggedText(
      '[asmr][耳舐め]【低声でささやく】（温柔地）こんにちは[sighs]、[kissing]世界！',
    );
    expect(out).not.toContain('asmr');
    expect(out).not.toContain('耳舐め');
    expect(out).not.toContain('【');
    expect(out).not.toContain('温柔');
    expect(out).not.toContain('kissing');
    expect(out).toContain('[sighs]');
    expect(out).toContain('こんにちは');
    expect(out).toContain('世界！');
  });

  it('keeps up to 4 English inline tags and balanced safe scoped tags only', () => {
    const capped = sanitizeV5TaggedText('[a][b][c][d][e]こんにちは');
    expect(capped).toBe('[a][b][c][d]こんにちは');

    const scoped = sanitizeV5TaggedText(
      '<soft>優しく話す</soft><unknown>残る本文</unknown><whisper>未閉鎖の声',
    );
    expect(scoped).toContain('<soft>優しく話す</soft>');
    expect(scoped).toContain('残る本文');
    expect(scoped).not.toContain('<unknown>');
    expect(scoped).not.toContain('</unknown>');
    expect(scoped).toContain('未閉鎖の声');
    expect(scoped).not.toContain('<whisper>');
    expect(SAFE_SCOPED_V5_TAGS).toContain('soft');

    const unclosed = sanitizeV5TaggedText('<soft>閉じない');
    expect(unclosed).toBe('閉じない');
  });

  it('prepends default emotion tag only when requested / configured and missing', () => {
    expect(sanitizeV5TaggedText('こんにちは', { emotion: '伤心' })).toBe('[sad, soft]こんにちは');
    expect(sanitizeV5TaggedText('こんにちは', { emotion: '伤心', ensureLeadingTag: false })).toBe(
      'こんにちは',
    );
    expect(
      sanitizeV5TaggedText('[cheerful]こんにちは', { emotion: '伤心', ensureLeadingTag: true }),
    ).toBe('[cheerful]こんにちは');
  });

  it('recognizes leading scoped tags, caps post-prepend tags at 4, and strips stray brackets', () => {
    for (const tag of ['soft', 'whisper', 'slow', 'fast', 'forceful']) {
      expect(
        sanitizeV5TaggedText(`<${tag}>こんにちは</${tag}>`, {
          emotion: '伤心',
          ensureLeadingTag: true,
        }),
      ).toBe(`<${tag}>こんにちは</${tag}>`);
    }
    const capped = sanitizeV5TaggedText('本文[a][b][c][d]続き', {
      emotion: '温柔',
      ensureLeadingTag: true,
    });
    expect(capped.match(/\[/g)).toHaveLength(4);
    expect(capped.startsWith(DEFAULT_EMOTION_V5_TAGS['温柔']!)).toBe(true);
  });

  it('strips stray unmatched square brackets cleanly', () => {
    expect(sanitizeV5TaggedText('あ[い]う]え[')).toBe('あうえ');
    expect(sanitizeV5TaggedText('あ]いう')).toBe('あいう');
  });

  it('isJapaneseSpeechText tolerates leading English v5 tags', () => {
    expect(isJapaneseSpeechText('[calm, natural]こんにちは')).toBe(true);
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

  it('keeps v4 payload untouched and builds MeanFlow v5 payload', () => {
    const v4 = buildTtsRequestPayload(baseReq, { ...baseCfg, variant: 'v4' });
    expect(v4).not.toBeNull();
    const v4Ir = v4!.body['irodori'] as Record<string, unknown>;
    expect(v4!.body['input']).toBe(baseReq.text);
    expect(v4Ir['caption']).toBeDefined();
    expect(v4Ir['style_caption']).toBeUndefined();
    expect(v4Ir['lora_adapter']).toBe('/loras/a.safetensors');
    expect(v4Ir['cfg_scale_speaker']).toBe(7);

    const v5 = buildTtsRequestPayload(baseReq, { ...baseCfg, variant: 'v5-mf' });
    expect(v5).not.toBeNull();
    const v5Ir = v5!.body['irodori'] as Record<string, unknown>;
    expect(v5Ir['style_caption']).toBeDefined();
    expect(v5Ir['caption']).toBeUndefined();
    expect(v5Ir['num_steps']).toBe(4);
    for (const omitted of [
      'lora_adapter',
      'speaker_kv_scale',
      'speaker_kv_min_t',
      'cfg_scale_speaker',
      'cfg_scale_caption',
      'cfg_scale_text',
    ]) {
      expect(v5Ir[omitted]).toBeUndefined();
    }
    expect(v5!.body['input']).toBe('[cheerful, energetic]こんにちは');
  });

  it('isolates v5 cache keys while leaving v4 keys identical', () => {
    const kDefault = buildTtsCacheKey(baseReq, 'irodori');
    const kV4 = buildTtsCacheKey(baseReq, 'irodori', { variant: 'v4' });
    const kV5 = buildTtsCacheKey(baseReq, 'irodori', { variant: 'v5-mf' });
    expect(kV4).toBe(kDefault);
    expect(kV5).not.toBe(kDefault);
    expect(buildTtsCacheKey(baseReq, 'irodori', 'v5-mf')).toBe(kV5);
  });

  it('parses tts.variant default and BANDORI_TTS_VARIANT env override', () => {
    expect(TtsConfigSchema.parse({}).variant).toBe('v4');
    expect(TtsConfigSchema.parse({ variant: 'v5-mf' }).variant).toBe('v5-mf');
    expect(TtsConfigSchema.safeParse({ variant: 'v5_mf' }).success).toBe(false);

    const cfg = applyBandoriEnv(BandoriConfigSchema.parse({}), {
      BANDORI_TTS_VARIANT: 'v5-mf',
    });
    expect(cfg.tts.variant).toBe('v5-mf');

    expect(TtsConfigSchema.parse({ variant: 'v5-rf' }).variant).toBe('v5-rf');
    for (const alias of ['v5', 'v5-rf', 'v5_rf', 'v5-small', ' V5_RF ']) {
      const normalized = applyBandoriEnv(BandoriConfigSchema.parse({}), {
        BANDORI_TTS_VARIANT: alias,
      });
      expect(normalized.tts.variant).toBe('v5-rf');
    }

    for (const alias of ['v5_mf', 'v5-small-mf', ' V5_MF ']) {
      const normalized = applyBandoriEnv(BandoriConfigSchema.parse({}), {
        BANDORI_TTS_VARIANT: alias,
      });
      expect(normalized.tts.variant).toBe('v5-mf');
    }
  });

  it('validates new optional v5 config fields and env overrides', () => {
    const defaults = TtsConfigSchema.parse({});
    expect(defaults.clarityStyleEnabled).toBe(false);
    expect(defaults.defaultStyleCaption).toBe('');
    expect(defaults.durationScale).toBeUndefined();
    expect(TtsConfigSchema.safeParse({ durationScale: 0 }).success).toBe(false);
    expect(TtsConfigSchema.safeParse({ chunkMinChars: 1.5 }).success).toBe(false);
    expect(TtsConfigSchema.safeParse({ numCandidates: 5 }).success).toBe(false);

    const cfg = applyBandoriEnv(BandoriConfigSchema.parse({}), {
      BANDORI_TTS_DURATION_SCALE: '1.15',
      BANDORI_TTS_CHUNK_MIN_CHARS: '40',
      BANDORI_TTS_CLARITY_STYLE: 'true',
    });
    expect(cfg.tts).toMatchObject({
      durationScale: 1.15,
      chunkMinChars: 40,
      clarityStyleEnabled: true,
    });
  });

  it('resolves v5 style captions and forwards optional payload fields only when set', () => {
    expect(resolveV5StyleCaption('base style', { clarityEnabled: false })).toBe('base style');
    expect(resolveV5StyleCaption('', { clarityEnabled: true })).toBe(
      DEFAULT_V5_CLARITY_STYLE_CAPTION,
    );
    expect(
      resolveV5StyleCaption('warm tone', {
        clarityEnabled: true,
        defaultStyleCaption: 'crisp consonants',
      }),
    ).toBe('warm tone, crisp consonants');

    const v5Cfg = { ...baseCfg, variant: 'v5-mf' as const };
    const plainIr = buildTtsRequestPayload(baseReq, v5Cfg)!.body['irodori'] as Record<
      string,
      unknown
    >;
    for (const key of [
      'duration_scale',
      'chunking_enabled',
      'chunk_min_chars',
      'continuation_wav',
      'original_text',
      'num_candidates',
    ]) {
      expect(plainIr[key]).toBeUndefined();
    }

    const payload = buildTtsRequestPayload(
      {
        ...baseReq,
        durationScale: 1.12,
        chunkingEnabled: true,
        chunkMinChars: 36,
        continuationWav: '/tmp/prev.wav',
        originalText: '前のセリフ',
        numCandidates: 3,
        clarityStyleEnabled: true,
        defaultStyleCaption: 'crisp consonants',
      },
      v5Cfg,
    )!;
    const ir = payload.body['irodori'] as Record<string, unknown>;
    expect(ir).toMatchObject({
      duration_scale: 1.12,
      chunking_enabled: true,
      chunk_min_chars: 36,
      continuation_wav: '/tmp/prev.wav',
      original_text: '前のセリフ',
      num_candidates: 3,
      num_steps: 4,
    });
    expect(String(ir['style_caption'])).toContain('crisp consonants');
    const defaultClarityIr = buildTtsRequestPayload(
      { ...baseReq, clarityStyleEnabled: true },
      v5Cfg,
    )!.body['irodori'] as Record<string, unknown>;
    expect(String(defaultClarityIr['style_caption'])).toContain(DEFAULT_V5_CLARITY_STYLE_CAPTION);

    const halfPair = buildTtsRequestPayload(
      { ...baseReq, continuationWav: '/tmp/prev.wav', originalText: '  ', numCandidates: 1 },
      { ...v5Cfg, durationScale: 1.2 },
    )!.body['irodori'] as Record<string, unknown>;
    expect(halfPair['duration_scale']).toBe(1.2);
    expect(halfPair['continuation_wav']).toBeUndefined();
    expect(halfPair['original_text']).toBeUndefined();
    expect(halfPair['num_candidates']).toBeUndefined();

    const v4Ir = buildTtsRequestPayload(
      { ...baseReq, durationScale: 1.3, numCandidates: 2, chunkingEnabled: true },
      { ...baseCfg, variant: 'v4' },
    )!.body['irodori'] as Record<string, unknown>;
    expect(v4Ir['duration_scale']).toBeUndefined();
    expect(v4Ir['num_candidates']).toBeUndefined();
    expect(v4Ir['chunking_enabled']).toBeUndefined();
  });

  it('isolates every new v5 field in cache keys without changing v4 keys', () => {
    const v5Cfg = { ...DEFAULT_CONFIG.tts, variant: 'v5-mf' as const };
    const baseKey = buildTtsCacheKey(baseReq, 'irodori', v5Cfg);
    const variants = [
      { durationScale: 1.1 },
      { chunkMinChars: 50 },
      { chunkingEnabled: true },
      { continuationWav: '/a.wav' },
      { originalText: '原文' },
      { numCandidates: 2 },
      { clarityStyleEnabled: true },
      { defaultStyleCaption: 'crisp' },
    ];
    for (const extra of variants) {
      const next = { ...baseReq, ...extra };
      expect(buildTtsCacheKey(next, 'irodori', v5Cfg), JSON.stringify(extra)).not.toBe(baseKey);
      expect(buildTtsCacheKey(next, 'irodori', { variant: 'v4' })).toBe(
        buildTtsCacheKey(baseReq, 'irodori', { variant: 'v4' }),
      );
    }
  });

  it('builds full-CFG v5-rf payloads with uncapped RF steps and optional schedule fields', () => {
    const rfCfg = { ...baseCfg, variant: 'v5-rf' as const };
    const defaultSteps = buildTtsRequestPayload(
      { ...baseReq, voice: { characterId: 36, refWav: '/voices/tomori.wav' } },
      rfCfg,
    )!.body['irodori'] as Record<string, unknown>;
    expect(defaultSteps['num_steps']).toBe(24);

    const payload = buildTtsRequestPayload(
      {
        ...baseReq,
        durationScale: 1.1,
        chunkingEnabled: true,
        chunkMinChars: 42,
        continuationWav: '/tmp/prev.wav',
        originalText: '前のセリフ',
        numCandidates: 2,
        clarityStyleEnabled: true,
        tScheduleMode: 'cosine',
        voice: {
          ...baseReq.voice,
          numSteps: 64,
          speakerKvMinT: 0.8,
          cfgScaleStyle: 4,
          cfgScaleTag: 2.5,
        },
      },
      rfCfg,
    )!;
    const ir = payload.body['irodori'] as Record<string, unknown>;
    expect(ir['num_steps']).toBe(40);
    expect(ir['style_caption']).toContain(DEFAULT_V5_CLARITY_STYLE_CAPTION);
    expect(ir['caption']).toBeUndefined();
    expect(ir['lora_adapter']).toBeUndefined();
    expect(ir).toMatchObject({
      cfg_scale_text: 3,
      cfg_scale_speaker: 7,
      cfg_scale_caption: 3,
      cfg_scale_style: 4,
      cfg_scale_tag: 2.5,
      speaker_kv_scale: 1.2,
      speaker_kv_min_t: 0.8,
      t_schedule_mode: 'cosine',
      duration_scale: 1.1,
      chunking_enabled: true,
      chunk_min_chars: 42,
      continuation_wav: '/tmp/prev.wav',
      original_text: '前のセリフ',
      num_candidates: 2,
    });
    expect(payload.body['input']).toBe('[cheerful, energetic]こんにちは');

    const minimalIr = buildTtsRequestPayload(
      { ...baseReq, voice: { characterId: 36, refWav: '/voices/tomori.wav' } },
      rfCfg,
    )!.body['irodori'] as Record<string, unknown>;
    for (const key of [
      'cfg_scale_text',
      'cfg_scale_speaker',
      'cfg_scale_caption',
      'cfg_scale_style',
      'cfg_scale_tag',
      'speaker_kv_scale',
      'speaker_kv_min_t',
      't_schedule_mode',
    ]) {
      expect(minimalIr[key]).toBeUndefined();
    }
  });

  it('isolates v5-rf cache keys from v4, v5-mf, and RF-specific settings', () => {
    const rfCfg = { ...DEFAULT_CONFIG.tts, variant: 'v5-rf' as const };
    const rfKey = buildTtsCacheKey(baseReq, 'irodori', rfCfg);
    expect(rfKey).not.toBe(buildTtsCacheKey(baseReq, 'irodori', { variant: 'v4' }));
    expect(rfKey).not.toBe(buildTtsCacheKey(baseReq, 'irodori', { variant: 'v5-mf' }));
    expect(buildTtsCacheKey(baseReq, 'irodori', 'v5')).toBe(
      buildTtsCacheKey(baseReq, 'irodori', 'v5-rf'),
    );
    for (const extra of [{ tScheduleMode: 'cosine' }, { cfgScaleTag: 2 }, { speakerKvMinT: 0.7 }]) {
      expect(buildTtsCacheKey({ ...baseReq, ...extra }, 'irodori', rfCfg)).not.toBe(rfKey);
    }
  });
});

describe('irodori v5 AI prompt, voice direction, and emotion wiring', () => {
  function makeStory() {
    return parseStoryScript({
      format: STORY_SCRIPT_FORMAT,
      id: 'v5-story',
      title: 'v5 story',
      language: 'cn',
      meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
      initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
      beats: [
        {
          kind: 'say',
          id: 'b1',
          speakerId: 36,
          displayName: '灯',
          body: '那个……对不起。',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });
  }

  it('publishes complete rules and non-contradictory v5 translate prompts', () => {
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
      '[gentle, reassuring]',
      '[calm narrative tone]',
    ]) {
      expect(V5_MF_TRANSLATE_RULES).toContain(tag);
    }
    expect(V5_MF_TRANSLATE_RULES).toContain('かける');
    expect(V5_MF_TRANSLATE_RULES).toContain('ASMR');
    expect(V5_MF_TRANSLATE_RULES).toContain('NSFW');
    expect(V5_MF_VOICE_DIRECTION_RULES).toContain('English');
    expect(V5_MF_VOICE_DIRECTION_RULES).toContain('clear articulation');

    const story = makeStory();
    const beat = story.beats.find((b) => b.kind === 'say');
    if (beat === undefined || beat.kind !== 'say') throw new Error('expected say beat');
    const v4Prompt = buildTranslateMessages(
      [{ beat, index: 0 }],
      story.title,
      undefined,
      [36],
      'v4',
    );
    const v5Prompt = buildTranslateMessages(
      [{ beat, index: 0 }],
      story.title,
      undefined,
      [36],
      'v5-mf',
    );
    expect(v4Prompt[0]!.content).toContain('Optional Irodori inline mood emoji');
    expect(v5Prompt[0]!.content).not.toContain('Optional Irodori inline mood emoji');
    expect(v5Prompt[0]!.content).not.toContain('😭');
    expect(v5Prompt[0]!.content).toContain('NEVER output mood emoji');

    const rfPrompt = buildTranslateMessages(
      [{ beat, index: 0 }],
      story.title,
      undefined,
      [36],
      'v5-rf',
    );
    expect(rfPrompt[0]!.content).toContain('NEVER output mood emoji');
    expect(rfPrompt[0]!.content).not.toContain('Optional Irodori inline mood emoji');
  });

  it('persists translated emotion into voice cues and parses optional VoiceCue emotion', async () => {
    expect(parseStoryScript(makeStory()).beats[0]).not.toHaveProperty('voice');
    let promptSeen = '';
    const llm = createMockLlmClient(({ request }) => {
      promptSeen = request.messages.map((m) => m.content).join('\n');
      return JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: 'ごめんなさい……',
            emotion: '伤心',
            ttsCaption: 'soft, sad delivery, clear articulation',
            ttsSpeed: 0.95,
            specialScene: false,
          },
        ],
      });
    });
    const res = await attachJapaneseTtsDirection({ llm, story: makeStory(), ttsVariant: 'v5-mf' });
    expect(promptSeen).not.toContain('Optional Irodori inline mood emoji');
    const beat = res.story.beats[0];
    expect(beat?.kind === 'say' ? beat.voice?.emotion : undefined).toBe('伤心');
    expect(beat?.kind === 'say' ? beat.voice?.textOverride : '').toContain('[sad, soft]');
    expect(parseStoryScript(res.story).beats[0]).toMatchObject({ voice: { emotion: '伤心' } });
  });

  it('directs v5 voices in English style_caption while keeping v4 JP rules', async () => {
    const prompts: string[] = [];
    const llm = createMockLlmClient(({ request }) => {
      prompts.push(request.messages.map((m) => m.content).join('\n'));
      return JSON.stringify({
        directions: [{ id: 'b1', ttsCaption: 'gentle, apologetic tone, clear articulation' }],
      });
    });
    const story = makeStory();
    const v5 = await directBandoriVoices({ story, llm, ttsVariant: 'v5-mf' });
    expect(prompts[0]).toContain('style_caption');
    expect(prompts[0]).toContain('clear articulation');
    expect(prompts[0]).not.toContain('Every `ttsCaption` MUST be natural Japanese with kana');
    expect(v5.story.beats[0]).toMatchObject({
      voice: { ttsCaption: 'gentle, apologetic tone, clear articulation' },
    });

    await directBandoriVoices({ story, llm, ttsVariant: 'v5-rf' });
    expect(prompts[1]).toContain('style_caption');
    expect(prompts[1]).not.toContain('Every `ttsCaption` MUST be natural Japanese with kana');

    await directBandoriVoices({ story, llm, ttsVariant: 'v4' });
    expect(prompts[2]).toContain('Every `ttsCaption` MUST be natural Japanese with kana');
  });

  it('threads ttsVariant through main/longStory/revise and emotion/variant through export', async () => {
    const read = (rel: string) => readFile(new URL(`../../src/${rel}`, import.meta.url), 'utf8');
    const [mainSrc, longSrc, reviseSrc, adapterSrc] = await Promise.all([
      read('host/main.ts'),
      read('host/ai/longStory.ts'),
      read('host/ai/revise.ts'),
      read('host/export/adapter.ts'),
    ]);
    expect(mainSrc).toContain('ttsVariant: config.tts.variant');
    expect(mainSrc).toContain('config.tts.variant');
    expect(longSrc).toContain('ttsVariant: options.ttsVariant');
    expect(reviseSrc).toContain('ttsVariant: options.ttsVariant');
    expect(adapterSrc).toContain('emotion: beat.voice?.emotion');
    expect(adapterSrc).toContain('resolveVoice(beat.speakerId, beat.voice?.emotion, variant)');
  });
});
