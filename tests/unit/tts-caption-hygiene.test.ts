/**
 * Wave 2 P1-7 non-Japanese `ttsCaption` hygiene chain tests.
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../../src/common/configSchema.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { directBandoriVoices } from '../../src/host/ai/polish.js';
import {
  DEFAULT_EMOTION_CAPTIONS,
  isJapaneseSpeechText,
  sanitizeTtsCaption as sanitizeAiCaption,
} from '../../src/host/ai/ttsText.js';
import {
  buildTtsRequestPayload,
  sanitizeTtsCaption as sanitizeTransportCaption,
} from '../../src/host/tts/ttsClient.js';

const KANA_RE = /[ぁ-んァ-ヶ]/;

function cnStoryWithoutJpVoice() {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: 'p17-caption-story',
    title: 'Caption Hygiene',
    language: 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: [{ characterId: 36, costumeType: '036_casual-2023', displayName: '灯' }],
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: [
      {
        kind: 'say',
        id: 'say-a',
        speakerId: 36,
        displayName: '灯',
        body: '那个……我能说出来吗？',
        lipSyncMode: 1,
        motions: [],
      },
      {
        kind: 'say',
        id: 'say-b',
        speakerId: 36,
        displayName: '灯',
        body: '谢谢你一直陪着我！',
        lipSyncMode: 2,
        motions: [],
      },
    ],
  });
}

describe('P1-7 ttsText.sanitizeTtsCaption hygiene', () => {
  it('replaces Chinese (Han without kana) captions with Japanese emotion defaults', () => {
    const outSad = sanitizeAiCaption('温柔地低语', '伤心');
    expect(outSad).toBe(DEFAULT_EMOTION_CAPTIONS['伤心']);
    expect(outSad).not.toContain('温柔');
    expect(outSad).toMatch(KANA_RE);

    expect(sanitizeAiCaption('轻声、带犹豫')).toBe(DEFAULT_EMOTION_CAPTIONS['平静']);
    expect(sanitizeAiCaption('压低声音')).not.toContain('压低');
  });

  it('does NOT mangle 女子 or other substrings via character-class matching', () => {
    expect(sanitizeAiCaption('女子に向けて')).toBe('女子に向けて');
    expect(sanitizeAiCaption('静かに')).toBe('静かに');
    expect(sanitizeAiCaption('少し早口で、明るく')).toBe('少し早口で、明るく');
    // Explicit identity word groups ARE stripped while keeping the Japanese clause.
    const stripped = sanitizeAiCaption('女性らしい柔らかい声で、優しく');
    expect(stripped).not.toContain('女性');
    expect(stripped).toContain('優しく');
  });

  it('only applies kana requirement to captions, never to spoken ttsText', () => {
    // Pure-kanji short Japanese word '約束' is allowed for spoken text (<=2 kanji rule),
    // while as a caption without kana it falls back to Japanese default.
    expect(isJapaneseSpeechText('約束')).toBe(true);
    expect(sanitizeAiCaption('約束', '平静')).toBe(DEFAULT_EMOTION_CAPTIONS['平静']);
  });
});

describe('P1-7 directBandoriVoices prompt and caption sanitization', () => {
  it('forces Japanese-with-kana prompt even without JP voice and replaces Chinese model output', async () => {
    let seenSystem = '';
    const llm = createMockLlmClient((ctx) => {
      if (ctx.request.stage === 'voice-direction') {
        seenSystem = ctx.request.messages.map((m) => m.content).join('\n');
      }
      return JSON.stringify({
        directions: [
          { id: 'say-a', ttsCaption: '轻声、带犹豫' }, // Chinese -> replaced with JP default
          { id: 'say-b', ttsCaption: '少し囁くように、戸惑いながら' }, // JP -> preserved
        ],
      });
    });

    const res = await directBandoriVoices({ story: cnStoryWithoutJpVoice(), llm });
    expect(seenSystem).toContain('MUST be natural Japanese with kana');
    expect(res.directedCount).toBe(2);

    const a = res.story.beats.find((b) => b.id === 'say-a');
    const b = res.story.beats.find((b) => b.id === 'say-b');
    const captionA = a?.kind === 'say' ? (a.voice?.ttsCaption ?? '') : '';
    const captionB = b?.kind === 'say' ? (b.voice?.ttsCaption ?? '') : '';

    expect(captionA).not.toBe('轻声、带犹豫');
    expect(captionA).not.toContain('轻声');
    expect(Object.values(DEFAULT_EMOTION_CAPTIONS)).toContain(captionA);
    expect(captionA).toMatch(KANA_RE);
    expect(captionB).toBe('少し囁くように、戸惑いながら');
    expect(b?.kind === 'say' ? b.lipSyncMode : 0).toBe(2);
  });
});

describe('P1-7 ttsClient transport last line of defense', () => {
  it('sanitizeTtsCaption rejects Han-without-kana and returns empty string', () => {
    expect(sanitizeTransportCaption('温柔地低语')).toBe('');
    expect(sanitizeTransportCaption('压低声音、轻轻地说')).toBe('');
    expect(sanitizeTransportCaption('静かに')).toBe('静かに');
    expect(sanitizeTransportCaption('少し囁くように')).toBe('少し囁くように');
    expect(sanitizeTransportCaption(undefined)).toBe('');
    expect(sanitizeTransportCaption('')).toBe('');
  });

  function irodoriCaptionOf(payload: unknown): string {
    const body = (payload as { body: Record<string, unknown> }).body;
    return (body['irodori'] as Record<string, unknown>)['caption'] as string;
  }

  it('never emits empty caption and falls back to voice.caption or Japanese default', () => {
    const config = {
      ...DEFAULT_CONFIG.tts,
      provider: 'irodori' as const,
      baseUrl: 'http://localhost:8080',
    };
    const baseReq = {
      text: 'こんにちは',
      lineId: 'b1',
      characterId: 35,
    };

    // request.caption === '' must NOT bypass voice.caption via `??`.
    const p1 = buildTtsRequestPayload(
      {
        ...baseReq,
        caption: '',
        voice: { characterId: 35, refWav: '/voices/tomori.wav', caption: '優しく、落ち着いて' },
      },
      config,
    );
    expect(irodoriCaptionOf(p1).replace(/\s+/g, '')).toBe('優しく、落ち着いて');

    // Chinese request.caption rejected -> falls back to Japanese voice.caption.
    const p2 = buildTtsRequestPayload(
      {
        ...baseReq,
        caption: '温柔地低语',
        voice: { characterId: 35, refWav: '/voices/tomori.wav', caption: '落ち着いた声で' },
      },
      config,
    );
    expect(irodoriCaptionOf(p2)).toBe('落ち着いた声で');

    // Both Chinese -> non-empty Japanese default caption, never `caption: ''`.
    const p3 = buildTtsRequestPayload(
      {
        ...baseReq,
        caption: '温柔地低语',
        voice: { characterId: 35, refWav: '/voices/tomori.wav', caption: '轻声低语' },
      },
      config,
    );
    const c3 = irodoriCaptionOf(p3);
    expect(c3).toBe(DEFAULT_EMOTION_CAPTIONS['平静']);
    expect(c3).not.toBe('');
    expect(c3).toMatch(KANA_RE);
  });
});
