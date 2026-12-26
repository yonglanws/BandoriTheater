/**
 * Regression matrix for Irodori-TTS v5 (`v5-mf` / `v5-rf`) adaptation in BandoriTheater.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyBandoriEnv,
  BandoriConfigSchema,
  DEFAULT_CONFIG,
  type TtsConfig,
} from '../../src/common/configSchema.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import { loadConfig, parseConfigYaml } from '../../src/host/config/loader.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { attachJapaneseTtsDirection, DEFAULT_EMOTION_CAPTIONS } from '../../src/host/ai/ttsText.js';
import {
  isIrodoriV5,
  isIrodoriV5Mf,
  isIrodoriV5Rf,
  resolveV5StyleCaption,
  sanitizeV5TaggedText,
} from '../../src/host/tts/irodoriV5.js';
import {
  buildTtsCacheKey,
  buildTtsRequestPayload,
  createSilentWav,
  isNonVerbalText,
  TtsClient,
} from '../../src/host/tts/ttsClient.js';

function expectWellNestedScopedTags(s: string): void {
  const stack: string[] = [];
  for (const m of s.matchAll(/<\/?([a-z]+)>/g)) {
    const token = m[0];
    const name = m[1]!;
    if (token.startsWith('</')) {
      expect(stack.pop(), `mismatched close ${token} in ${s}`).toBe(name);
    } else {
      stack.push(name);
    }
  }
  expect(stack, `unclosed tags in ${s}`).toEqual([]);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('P0-4: strip ALL emoji from v5 input while preserving JP punctuation and symbols', () => {
  it('removes pictographs, VS16, ZWJ, modifiers, regional indicators, tag chars, keycaps, and music notes', () => {
    const noisy =
      '[Cheerful]やった😭😊🎵♪♫♬❤❤️☀️👍🏽🇯🇵1️⃣🏳️‍🌈🏴\u{E0067}\u{E0062}\u{E007F}、' +
      'ちゃんと！？……ー〜・123 #tag *強調*';
    const out = sanitizeV5TaggedText(noisy, { ensureLeadingTag: false });
    expect(out).toBe('[cheerful]やった1、ちゃんと！？……ー〜・123 #tag *強調*');
  });

  it('keeps ASCII digits, # and * intact and never injects emoji for v5 while leaving v4 input untouched', async () => {
    const text = '１２３ 123 #1 *ね*、ほんと？！…ー〜・';
    expect(sanitizeV5TaggedText(text, { ensureLeadingTag: false })).toBe(text);

    const req = {
      text: '[calm]やった😭♪🎵！',
      lineId: 'b1',
      characterId: 36,
    };
    const cfg = {
      ...DEFAULT_CONFIG.tts,
      provider: 'irodori' as const,
      baseUrl: 'http://localhost:8080',
    };
    const v4In = buildTtsRequestPayload(req, { ...cfg, variant: 'v4' })!.body['input'];
    expect(v4In).toBe(req.text); // v4 untouched

    const v5MfIn = buildTtsRequestPayload(req, { ...cfg, variant: 'v5-mf' })!.body['input'];
    const v5RfIn = buildTtsRequestPayload(req, { ...cfg, variant: 'v5-rf' })!.body['input'];
    for (const s of [v5MfIn, v5RfIn]) {
      expect(s).not.toContain('😭');
      expect(s).not.toContain('🎵');
      expect(s).not.toContain('♪');
      expect(s).toContain('やった！');
    }

    // LLM raw emoji output is stripped by v5 attachJapaneseTtsDirection and never injected by prompts.
    const story = parseStoryScript({
      format: STORY_SCRIPT_FORMAT,
      id: 'emoji-story',
      title: 'emoji',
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
          body: 'やった♪',
          lipSyncMode: 1,
          motions: [],
        },
      ],
    });
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: '😊やった♪🎵！',
            emotion: '开心',
            ttsCaption: 'bright, cheerful delivery',
          },
        ],
      }),
    );
    const res = await attachJapaneseTtsDirection({ llm, story, ttsVariant: 'v5-rf' });
    const beat = res.story.beats[0]!;
    expect(beat.kind === 'say' ? beat.voice?.textOverride : '').not.toMatch(
      /\p{Extended_Pictographic}|[♪♫♬]/u,
    );
  });
});

describe('P1-6: scoped tag well-nesting, case/whitespace normalization, continuation & tag order', () => {
  it('normalizes scoped tag case and inner whitespace (< Soft >, </soft >, <SOFT>)', () => {
    expect(sanitizeV5TaggedText('< Soft >こんにちは</soft >', { ensureLeadingTag: false })).toBe(
      '<soft>こんにちは</soft>',
    );
    expect(
      sanitizeV5TaggedText('<SOFT><Whisper>ひそひそ</Whisper></SOFT>', { ensureLeadingTag: false }),
    ).toBe('<soft><whisper>ひそひそ</whisper></soft>');
    expect(
      sanitizeV5TaggedText('<soft >[ Calm ,   Composed ]こんにちは</soft>', {
        ensureLeadingTag: false,
      }),
    ).toBe('<soft>[calm, composed]こんにちは</soft>');
  });

  it('never keeps cross-nested scoped tags broken; strips unbalanced outer or inner tags but keeps text', () => {
    const cross1 = sanitizeV5TaggedText('<soft><whisper>こんにちは</soft></whisper>', {
      ensureLeadingTag: false,
    });
    expect(cross1).toContain('こんにちは');
    expectWellNestedScopedTags(cross1);

    const cross2 = sanitizeV5TaggedText('<whisper><soft>こんにちは</whisper></soft>', {
      ensureLeadingTag: false,
    });
    expect(cross2).toContain('こんにちは');
    expectWellNestedScopedTags(cross2);

    // Outer unclosed -> outer tag removed, valid balanced inner tag preserved.
    const outerOpen = sanitizeV5TaggedText('<soft><slow>ゆっくり</slow>続き', {
      ensureLeadingTag: false,
    });
    expect(outerOpen).toContain('<slow>ゆっくり</slow>');
    expect(outerOpen).not.toContain('<soft>');
    expectWellNestedScopedTags(outerOpen);
  });

  it('strips unclosed <soft ... missing ">" and stray angle brackets without eating Japanese speech', () => {
    for (const input of [
      '<soft こんにちは',
      '<soft lang="ja" こんにちは',
      'こんにちは<soft',
      'あ<unknown 属性だけ><slow こんにちは',
    ]) {
      const out = sanitizeV5TaggedText(input, { ensureLeadingTag: false });
      expect(out, input).not.toContain('<');
      expect(out, input).not.toContain('>');
      expect(out, input).not.toMatch(/\bsoft\b|lang/);
      expect(out, input).toContain('こんにちは');
      expectWellNestedScopedTags(out);
    }
  });

  it('handles numeric tags [2026]/[123], unclosed 【轻笑 and stray brackets', () => {
    expect(
      sanitizeV5TaggedText('2026年[2026][123]こんにちは【轻笑', { ensureLeadingTag: false }),
    ).toBe('2026年こんにちは');
    expect(sanitizeV5TaggedText('【軽く笑って】えっと【未閉鎖', { ensureLeadingTag: false })).toBe(
      'えっと',
    );
  });

  it('places fallback after leading sound tags, inside <soft>/<whisper>, and before <slow>/<fast>/<forceful>', () => {
    const out = sanitizeV5TaggedText('[soft breathy sigh]<soft><slow>こんにちは</slow></soft>', {
      emotion: '平静',
      ensureLeadingTag: true,
    });
    expect(out).toBe('[soft breathy sigh]<soft>[calm, composed]<slow>こんにちは</slow></soft>');
    expectWellNestedScopedTags(out);

    // Delivery tag must be before <forceful> and after sound tag outside <soft>.
    const misorder = sanitizeV5TaggedText('<forceful>[furious, shouting]ふざけるな</forceful>', {
      ensureLeadingTag: true,
    });
    expect(misorder).toBe('[furious, shouting]<forceful>ふざけるな</forceful>');

    // Sound tag after delivery before <soft> normalizes cleanly.
    const mixed = sanitizeV5TaggedText('[soft breathy exhale][teasing, breathy]<soft>ふふ</soft>', {
      ensureLeadingTag: true,
    });
    expect(mixed).toBe('[soft breathy exhale]<soft>[teasing, breathy]ふふ</soft>');
  });

  it('sanitizer is idempotent across complex leading and nested inputs', () => {
    const samples = [
      '<soft>[soft breathy sigh][teasing, breathy]ふふ、[slow]じゃない</slow></soft>',
      '<slow>[calm]落ち着こう</slow><whisper>内緒</whisper>',
      '[soft exhale]<soft><forceful>[indignant]だめ</forceful></soft>',
      '<soft><whisper>小さな声</whisper></soft>',
    ];
    for (const s of samples) {
      const once = sanitizeV5TaggedText(s, { emotion: '平静', ensureLeadingTag: true });
      const twice = sanitizeV5TaggedText(once, { emotion: '平静', ensureLeadingTag: true });
      expect(twice, s).toBe(once);
      expectWellNestedScopedTags(once);
    }
  });

  it('ensureLeadingTag false in continuation keeps explicit tags and never auto-prepends default tag', () => {
    expect(
      sanitizeV5TaggedText('その次の言葉。', {
        emotion: '伤心',
        ensureLeadingTag: false,
        continuation: true,
      }),
    ).toBe('その次の言葉。');
    expect(
      sanitizeV5TaggedText('[sad, breathy]その次の言葉。', {
        emotion: '开心',
        continuation: true,
      }),
    ).toBe('[dejected, breathy]その次の言葉。');
  });
});

describe('P1-8 / P1-9: style_caption bucket rules, token cap, and English-only transport caption', () => {
  it('merges clarity for pure English base_caption too and dedupes clauses case-insensitively', () => {
    const out = resolveV5StyleCaption('Warm, intimate tone, CLEAR ARTICULATION', {
      clarityEnabled: true,
    });
    expect(out).toContain('Warm');
    expect(out.toLowerCase().split('clear articulation').length - 1).toBe(1);
    expect(out).toContain('steady');
  });

  it('caps captions conservatively on clause/word boundaries (CJK=1, ASCII/3.5 or words*1.3, <=256 tokens, <=1000 chars)', () => {
    const asciiHeavy = Array.from(
      { length: 200 },
      (_, i) => `supercalifragilistic delivery ${i}`,
    ).join(', ');
    const capped = resolveV5StyleCaption(asciiHeavy, { clarityEnabled: false });
    expect(capped.length).toBeLessThanOrEqual(1000);
    // Must end on a complete clause (never a mid-word fragment like 'supercalifragilis').
    expect(capped).toMatch(/(?:^|, )supercalifragilistic delivery \d+$/);

    const dots = resolveV5StyleCaption('starts shy... then brightens, clear articulation', {
      clarityEnabled: true,
    });
    expect(dots).toContain('...');
    expect(dots).not.toContain('。');
  });

  it('v5 transport style_caption never contains DEFAULT_EMOTION_CAPTIONS or registry JP captions even via voice.caption', () => {
    const allJp = Object.values(DEFAULT_EMOTION_CAPTIONS);
    for (const variant of ['v5-mf', 'v5-rf']) {
      for (const jp of allJp) {
        const payload = buildTtsRequestPayload(
          {
            text: 'こんにちは',
            lineId: 'b',
            characterId: 36,
            emotion: '平静',
            voice: { characterId: 36, caption: jp },
          },
          {
            ...DEFAULT_CONFIG.tts,
            provider: 'irodori',
            baseUrl: 'http://x.local',
            variant: variant as TtsConfig['variant'],
          },
        )!;
        const style = String(
          (payload.body['irodori'] as Record<string, unknown>)['style_caption'] ?? '',
        );
        expect(allJp).not.toContain(style);
        expect(style).not.toMatch(/[ぁ-んァ-ヶ]/);
      }
    }
  });

  it('emotion-derived style_caption is omitted when contradicting explicit leading tags', () => {
    const payload = buildTtsRequestPayload(
      {
        text: '[furious, shouting]うるさい！',
        lineId: 'b',
        characterId: 36,
        emotion: '平静',
        caption: '',
        voice: { characterId: 36, refWav: '/ref.wav' },
      },
      { ...DEFAULT_CONFIG.tts, provider: 'irodori', baseUrl: 'http://x.local', variant: 'v5-mf' },
    )!;
    const style = String(
      (payload.body['irodori'] as Record<string, unknown>)['style_caption'] ?? '',
    );
    expect(style.toLowerCase()).not.toContain('calm, composed delivery');
    // Also clarify that an explicit non-contradicting English caption wins.
    const ok = buildTtsRequestPayload(
      {
        text: 'うるさい！',
        lineId: 'b',
        characterId: 36,
        emotion: '生气',
        caption: 'angry, forceful delivery',
        voice: { characterId: 36, refWav: '/ref.wav' },
      },
      { ...DEFAULT_CONFIG.tts, provider: 'irodori', baseUrl: 'http://x.local', variant: 'v5-mf' },
    )!;
    expect((ok.body['irodori'] as Record<string, unknown>)['style_caption']).toBe(
      'angry, forceful delivery',
    );
  });
});

describe('P2-11: config YAML/env, lora/speaker_kv/voice_caption payload gating, cache & adapter skip', () => {
  it('wires config numSteps/durationScale/voiceCaption/loraAdapter/speakerKv into v5 HTTP JSON body (real TtsClient fetch)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(new Uint8Array(createSilentWav(0.4)), { status: 200 });
      }),
    );

    const yamlText = [
      'tts:',
      '  provider: irodori',
      '  base_url: http://yaml-tts.local:8088',
      '  variant: v5-rf',
      '  num_steps: 36',
      '  duration_scale: 1.15',
      '  lora_adapter: /srv/loras/rf.safetensors',
      '  cfg_scale_text: 2.8',
      '  cfg_scale_style: 4.2',
      '',
    ].join('\n');
    const base = BandoriConfigSchema.parse(parseConfigYaml(yamlText));
    const cfg = applyBandoriEnv(base, {
      BANDORI_TTS_T_SCHEDULE_MODE: 'nonuniform',
    });
    expect(cfg.tts.tScheduleMode).toBe('nonuniform');

    const client = new TtsClient({ config: cfg.tts, cacheDir: null, maxRetries: 0 });
    const res = await client.synthesize({
      text: '試しに話します。',
      lineId: 'l1',
      characterId: 36,
      emotion: '平静',
      voice: { characterId: 36, refWav: '/ref.wav', speakerKvScale: 1.25, speakerKvMinT: 0.85 },
    });
    expect(res.silent).toBe(false);
    expect(bodies).toHaveLength(1);
    const ir = bodies[0]!['irodori'] as Record<string, unknown>;
    // Explicit num_steps 36 wins over nonuniform default 24; duration_scale NOT pre-divided.
    expect(ir['num_steps']).toBe(36);
    expect(ir['duration_scale']).toBe(1.15);
    expect(ir['lora_adapter']).toBe('/srv/loras/rf.safetensors');
    expect(ir['cfg_scale_text']).toBe(2.8);
    expect(ir['cfg_scale_style']).toBe(4.2);
    expect(ir['speaker_kv_scale']).toBe(1.25);
    expect(ir['speaker_kv_min_t']).toBe(0.85);
    expect(ir['num_candidates']).toBe(1);
  });

  it('loadConfig reads snake_case v5 YAML aliases from a real temp YAML file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bandori-yaml-'));
    try {
      const file = path.join(dir, 'config.yaml');
      writeFileSync(
        file,
        'tts:\n  variant: v5-mf\n  duration_scale: 1.05\n  t_schedule_mode: sway\n',
        'utf8',
      );
      const cfg = loadConfig({ configPath: file, envFilePath: null, env: {} });
      expect(cfg.tts.durationScale).toBe(1.05);
      expect(cfg.tts.tScheduleMode).toBe('sway');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cache key varies with emotion, style_caption, voice_caption (RF effective), refs, cfg, seed, sanitized text', () => {
    const baseCfg = {
      ...DEFAULT_CONFIG.tts,
      provider: 'irodori' as const,
      baseUrl: 'http://x.local',
    };
    const req = {
      text: 'テストです',
      lineId: 'k1',
      characterId: 1,
      emotion: '平静',
      voice: { characterId: 1, refWav: '/r1.wav' },
    };
    const k0 = buildTtsCacheKey(req, 'irodori', { ...baseCfg, variant: 'v5-rf' });
    expect(
      buildTtsCacheKey({ ...req, emotion: '开心' }, 'irodori', { ...baseCfg, variant: 'v5-rf' }),
    ).not.toBe(k0);
    expect(
      buildTtsCacheKey({ ...req, caption: 'bright delivery' }, 'irodori', {
        ...baseCfg,
        variant: 'v5-rf',
      }),
    ).not.toBe(k0);
    expect(
      buildTtsCacheKey(
        { ...req, voice: { characterId: 1, refWav: '/r1.wav', caption: 'warm tone' } },
        'irodori',
        { ...baseCfg, variant: 'v5-rf' },
      ),
    ).not.toBe(k0);
    expect(
      buildTtsCacheKey({ ...req, seed: 7 }, 'irodori', { ...baseCfg, variant: 'v5-rf' }),
    ).not.toBe(k0);
    expect(
      buildTtsCacheKey({ ...req, voice: { characterId: 1, refWav: '/r2.wav' } }, 'irodori', {
        ...baseCfg,
        variant: 'v5-rf',
      }),
    ).not.toBe(k0);
  });

  it('v5-only helpers normalize case and isNonVerbalText unchanged for v4 punctuation', () => {
    expect(isIrodoriV5Mf('V5-MF')).toBe(true);
    expect(isIrodoriV5Rf('V5_RF')).toBe(true);
    expect(isIrodoriV5('V5')).toBe(true);
    expect(isIrodoriV5('v4')).toBe(false);
    expect(isNonVerbalText('……！')).toBe(true);
    expect(DEFAULT_EMOTION_CAPTIONS['平静']).toMatch(/[ぁ-んァ-ヶ]/);
  });

  it('TtsClient skips v5 input that sanitizes to tags-only without HTTP and falls back cleanly', async () => {
    const fetchSpy = vi.fn(
      async () => new Response(new Uint8Array(createSilentWav(0.5)), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const client = new TtsClient({
      config: {
        ...DEFAULT_CONFIG.tts,
        provider: 'irodori',
        baseUrl: 'http://tts.local',
        variant: 'v5-mf',
      },
      cacheDir: null,
      maxRetries: 0,
    });
    for (const text of ['[轻笑]', '[pause][soft exhale]', '<soft>[sad]</soft>', '😭😊']) {
      const r = await client.synthesize({ text, lineId: 'x', characterId: 36 });
      expect(r.silent, text).toBe(true);
      expect(r.fallbackReason, text).toBe('empty_text');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
