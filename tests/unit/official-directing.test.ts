import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStoryScript } from '../../src/common/storySchema.js';
import { SAY_BASE_SEC, SAY_PER_CHAR_SEC, baseSayDurationSec } from '../../src/common/sayTiming.js';
import { auditBandoriDirecting } from '../../src/host/ai/polish.js';
import { isJapaneseSpeechText } from '../../src/host/ai/ttsText.js';
import { loadCostumeLive2dSemantics } from '../../src/host/ai/live2dSemantics.js';
import { sayDurationFrames } from '../../src/renderer/player.js';
import { TIMINGS_MS } from '../../src/renderer/theme/tokens.js';

describe('official GBP directing calibration', () => {
  it('uses brisk official-like typewriter, say cadence, and Live2D motion speed', () => {
    expect(TIMINGS_MS.typewriterDefaultMsPerChar).toBeLessThanOrEqual(75);
    expect(TIMINGS_MS.dialogueFade).toBeGreaterThanOrEqual(120);
    const l2dSrc = readFileSync(resolve('src/renderer/live2d/live2dRuntime.ts'), 'utf8');
    const motionSpeed = Number(/const DEFAULT_MOTION_SPEED = ([\d.]+)/.exec(l2dSrc)?.[1]);
    expect(motionSpeed).toBeGreaterThanOrEqual(0.7);
    expect(motionSpeed).toBeLessThanOrEqual(0.95);

    // Behavioral imports of the single shared say-duration module (not source regexes).
    expect(SAY_BASE_SEC).toBeLessThanOrEqual(0.5);
    expect(SAY_PER_CHAR_SEC).toBeLessThanOrEqual(0.065);
    expect(baseSayDurationSec('好')).toBeGreaterThanOrEqual(SAY_BASE_SEC);
    expect(sayDurationFrames).toBeTypeOf('function');
  });

  it('does not reject valid Japanese lines containing shinjitai kanji 声', () => {
    expect(isJapaneseSpeechText('いつも練習で一番大きい声出してんだろ！')).toBe(true);
    expect(isJapaneseSpeechText('平时是谁排练喊得最响？')).toBe(false);
  });

  it('gracefully handles uncached Live2D bundle semantics', () => {
    expect(loadCostumeLive2dSemantics('999_does_not_exist')).toBeNull();
  });

  it('audits directing quality gaps cleanly without requiring camera moves', () => {
    const flatStory = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'flat-test',
      title: 'flat',
      language: 'cn',
      meta: { bandIds: [1], era: 'classic', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [
        { characterId: 1, costumeType: '001_school_winter-2023', displayName: '香澄', bandId: 1 },
        { characterId: 5, costumeType: '005_school_winter-2023', displayName: '有咲', bandId: 1 },
      ],
      initial: { bgId: 'bg00039', bgBundle: 'bg/scenario3', bgm: '04_nobiri', bgmVolume: 1 },
      beats: [
        { kind: 'layout', id: 'l0a', layoutType: 2, characterId: 1, sideFrom: 3, sideTo: 3 },
        { kind: 'layout', id: 'l0b', layoutType: 2, characterId: 5, sideFrom: 7, sideTo: 7 },
        ...Array.from({ length: 16 }, (_, i) => ({
          kind: 'say' as const,
          id: `s${i + 1}`,
          speakerId: 1,
          displayName: '香澄',
          body: '今天放学后我们一起去市谷家仓库练习这首新歌的副歌部分吧！',
          lipSyncMode: 1 as const,
          motions: [
            { characterId: 1, motionName: 'nf02', expressionName: 'default', timingSyncValue: 0 },
          ],
        })),
      ],
    });
    const issues = auditBandoriDirecting(flatStory);
    expect(issues.some((x) => x.startsWith('listener_frozen:'))).toBe(true);
    expect(issues.some((x) => x.startsWith('missing_midline_motions:'))).toBe(true);
    expect(issues).toContain('static_stage_formation: 0 solo<->duo cuts across the episode');
    expect(issues).toContain(
      'monotonous_expressions: 0 non-default expression overrides across the episode',
    );
    expect(issues).toContain('missing_opening_fade');
    expect(issues).toContain('missing_closing_fade');
  });

  it('passes an official-style dynamic solo<->duo script with mid-line swaps and fades', () => {
    const richStory = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'rich-test',
      title: 'rich',
      language: 'cn',
      meta: { bandIds: [1], era: 'classic', source: 'ai', allowEnsembleWide: false },
      appearCharacters: [
        { characterId: 1, costumeType: '001_school_winter-2023', displayName: '香澄', bandId: 1 },
        { characterId: 5, costumeType: '005_school_winter-2023', displayName: '有咲', bandId: 1 },
      ],
      initial: { bgId: 'bg00039', bgBundle: 'bg/scenario3', bgm: '04_nobiri', bgmVolume: 1 },
      beats: [
        { kind: 'effect', id: 'f1', effectType: 1, durationSec: 0.5 },
        { kind: 'wait', id: 'w1', durationSec: 0.5 },
        { kind: 'layout', id: 'l0a', layoutType: 2, characterId: 1, sideFrom: 4, sideTo: 4 },
        {
          kind: 'say',
          id: 's1',
          speakerId: 1,
          displayName: '香澄',
          body: '有咲！今天放学后我们一起去仓库合奏新写的副歌吧！',
          lipSyncMode: 1,
          motions: [
            {
              characterId: 1,
              motionName: 'nf02',
              expressionName: 'smile01',
              timingSyncValue: 0,
              delaySec: 0,
            },
            {
              characterId: 1,
              motionName: 'smile02',
              expressionName: 'smile01',
              timingSyncValue: 0,
              delaySec: 1.5,
            },
          ],
        },
        { kind: 'layout', id: 'l1a', layoutType: 2, characterId: 1, sideFrom: 4, sideTo: 3 },
        { kind: 'layout', id: 'l1b', layoutType: 2, characterId: 5, sideFrom: 7, sideTo: 7 },
        {
          kind: 'say',
          id: 's2',
          speakerId: 5,
          displayName: '有咲',
          body: '哈？怎么又突然拉我排练，乐谱都还没整理完呢！',
          lipSyncMode: 1,
          motions: [
            {
              characterId: 5,
              motionName: 'nf04',
              expressionName: 'angry01',
              timingSyncValue: 0,
              delaySec: 0,
            },
            {
              characterId: 5,
              motionName: 'nf03',
              expressionName: 'default',
              timingSyncValue: 0,
              delaySec: 1.4,
            },
            {
              characterId: 1,
              motionName: 'smile01',
              expressionName: 'default',
              timingSyncValue: 0,
              delaySec: 0,
            },
          ],
        },
        { kind: 'effect', id: 'f2', effectType: 2, durationSec: 0.7 },
        { kind: 'wait', id: 'w2', durationSec: 0.7 },
      ],
    });
    expect(auditBandoriDirecting(richStory)).toEqual([]);
  });
});
