/**
 * Wave 2 P1-24 linter hygiene (inside the locked 19 ruleIds), idempotent
 * deterministic repair, `!lint.ok` gate removal, revise dirty retranslation
 * and bounded LLM lint repair loop tests.
 */
import { describe, expect, it, vi } from 'vitest';

import { StoryValidateResponseSchema } from '../../src/common/apiSchema.js';
import { LINE_LIMITS } from '../../src/common/bandori/lintLimits.js';
import {
  parseStoryScript,
  STORY_SCRIPT_FORMAT,
  type SayBeat,
  type StoryScript,
} from '../../src/common/storySchema.js';
import type {
  BackgroundCatalogEntry,
  BgmCatalogEntry,
  ModelManifestEntry,
  OutfitCatalogEntry,
  SeCatalogEntry,
} from '../../src/common/assetSchema.js';
import {
  BANDORI_LINTER_RULES,
  lintStoryScript,
  repairStoryScriptDeterministically,
} from '../../src/host/ai/bandoriLinter.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { runLlmLintRepairLoop } from '../../src/host/ai/lintRepairLoop.js';
import { reviewBandoriStory } from '../../src/host/ai/polish.js';
import { generateLongBandoriStory, type FullAssetCatalog } from '../../src/host/ai/longStory.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import type { CatalogService } from '../../src/host/api/server.js';
import { buildStoryService } from '../../src/host/main.js';
import { LlmClient } from '../../src/host/ai/llmClient.js';

const ALL_19_RULE_IDS = [
  'LINE_LEN_JP',
  'LINE_LEN_CN',
  'LINE_BREAK_MAX',
  'VALID_ASSETS',
  'VALID_MOTION_EXPR',
  'SPEAKER_VISIBLE',
  'STAGE_CROWDING',
  'MOTION_CONSEC_DEDUP',
  'EXPR_DEFAULTS_OK',
  'NO_ZERO_GAP_ACTION',
  'MONOLOGUE_LIPSYNC',
  'SCENE_PACING',
  'ERA_MOTION_TONE',
  'VOICE_PRONOUN_JP',
  'VOICE_HONORIFICS',
  'BANDORI_RHYTHM',
  'DUO_SENTINEL',
  'MIDLINE_MOTION_SAFETY',
  'BOUNDS_SELECTABLE',
] as const;

const NON_WHITESPACE = /\s+/g;

function makeStory(opts: {
  readonly id?: string;
  readonly language?: 'cn' | 'jp' | 'en';
  readonly castIds: readonly number[];
  readonly beats: readonly unknown[];
}): StoryScript {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: opts.id ?? 'p124-story',
    title: 'P1-24 Test',
    language: opts.language ?? 'cn',
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: opts.castIds.map((id) => ({
      characterId: id,
      costumeType: `${String(id).padStart(3, '0')}_casual-2023`,
      displayName: `角色${id}`,
    })),
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats: opts.beats,
  });
}

function layoutEnter(id: string, charId: number, slot: number) {
  return {
    kind: 'layout',
    id,
    layoutType: 2,
    characterId: charId,
    sideTo: slot,
    durationSec: 0,
  };
}

function sayBeat(id: string, speakerId: number, body: string, extra: Record<string, unknown> = {}) {
  return {
    kind: 'say',
    id,
    speakerId,
    displayName: extra['displayName'] ?? `角色${speakerId}`,
    body,
    lipSyncMode: 1,
    motions: [],
    ...extra,
  };
}

function expectIdempotent(input: StoryScript, language?: 'cn' | 'jp' | 'en') {
  const opts = language !== undefined ? { language } : {};
  const first = repairStoryScriptDeterministically(input, opts);
  const second = repairStoryScriptDeterministically(first.story, opts);
  expect(second.applied).toEqual([]);
  expect(JSON.stringify(second.story)).toBe(JSON.stringify(first.story));
  return first;
}

function nonCastSpeakerErrors(story: StoryScript, opts: { language?: 'cn' | 'jp' } = {}) {
  const lint = lintStoryScript(story, opts);
  return lint.diagnostics.filter(
    (d) =>
      d.ruleId === 'VALID_ASSETS' && d.severity === 'ERROR' && d.message.includes('非参演角色'),
  );
}

describe('P1-24 gate lock and non-cast speaker on VALID_ASSETS', () => {
  it('keeps exactly the locked 19 rule IDs unchanged', () => {
    expect(BANDORI_LINTER_RULES).toHaveLength(19);
    expect([...BANDORI_LINTER_RULES]).toEqual([...ALL_19_RULE_IDS]);
  });

  it('flags non-cast speaker with VALID_ASSETS ERROR and never reassigns it to cast[0]', () => {
    const story = makeStory({
      castIds: [1, 2],
      beats: [
        layoutEnter('lay-1', 1, 3),
        { kind: 'wait', id: 'w0', durationSec: 0.5 },
        sayBeat('say-noncast', 21, '我是没参演的人说的话。', { displayName: '友希那' }),
      ],
    });
    const errs = nonCastSpeakerErrors(story);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.beatId).toBe('say-noncast');
    expect(errs[0]!.hint).toContain('非参演角色');
    expect(errs[0]!.hint).toContain('21');

    const repaired = repairStoryScriptDeterministically(story);
    const target = repaired.story.beats.find((b) => b.id === 'say-noncast');
    expect(target?.kind === 'say' ? target.speakerId : 0).toBe(21); // NOT reassigned to 1
    expect(nonCastSpeakerErrors(repaired.story)).toHaveLength(1);
    // Also idempotent across consecutive repair passes.
    const second = repairStoryScriptDeterministically(repaired.story);
    expect(second.applied).toEqual([]);
    expect(JSON.stringify(second.story)).toBe(JSON.stringify(repaired.story));
  });

  it('exempts narrator 0, duo 900000, recurring NPC 200..299 and custom >=900000 speaker bands', () => {
    for (const sp of [0, 900000, 200, 250, 299, 900123]) {
      const story = makeStory({
        castIds: [1],
        beats: [sayBeat(`say-${sp}`, sp, 'ナレーションです。', { displayName: '旁白' })],
      });
      expect(nonCastSpeakerErrors(story)).toEqual([]);
    }
  });
});

describe('P1-24 non-cast name call in body on VOICE_HONORIFICS WARN', () => {
  function honorificWarns(story: StoryScript) {
    return lintStoryScript(story, { language: 'cn' }).diagnostics.filter(
      (d) => d.ruleId === 'VOICE_HONORIFICS' && d.severity === 'WARN',
    );
  }

  it('warns on 高松灯ちゃん / 小灯酱 when Tomori is not in cast [1, 2]', () => {
    const jpCall = makeStory({
      castIds: [1, 2],
      beats: [sayBeat('s1', 1, '高松灯ちゃん、聞こえる？')],
    });
    const warns = honorificWarns(jpCall);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.hint).toContain('未参演');
    expect(warns[0]!.hint).toContain('高松灯');

    const nickname = makeStory({
      castIds: [1, 2],
      beats: [sayBeat('s1', 1, '小灯酱、等一下我！')],
    });
    expect(honorificWarns(nickname).length).toBeGreaterThan(0);

    // Full name without honorific also warns when character is not in cast.
    const fullBare = makeStory({
      castIds: [1, 2],
      beats: [sayBeat('s1', 1, '高松灯、聞こえる？')],
    });
    expect(honorificWarns(fullBare).length).toBeGreaterThan(0);
  });

  it('does NOT warn on 灯がついた / 灯亮了 / compound 台灯 or parenthetical stage directions', () => {
    for (const text of [
      '灯がついた。',
      '灯亮了。',
      '台灯ちゃんと言う間違いじゃない、ただの照明だ。',
      '（高松灯ちゃんらしく）うん、わかった。',
    ]) {
      const story = makeStory({ castIds: [1, 2], beats: [sayBeat('s1', 1, text)] });
      expect(honorificWarns(story)).toEqual([]);
    }
  });

  it('does NOT warn when the named character IS in cast', () => {
    const story = makeStory({
      castIds: [1, 36],
      beats: [sayBeat('s1', 1, '高松灯ちゃん、聞こえる？')],
    });
    expect(honorificWarns(story)).toEqual([]);
  });
});

describe('P1-24 conservative misname replacement and idempotence', () => {
  it('replaces unambiguous exclusive form in vocative position with official allowed[0]', () => {
    const story = makeStory({
      language: 'jp',
      castIds: [1, 5],
      beats: [
        layoutEnter('lay-1', 1, 3),
        layoutEnter('lay-2', 5, 7),
        { kind: 'wait', id: 'w0', durationSec: 0.5 },
        sayBeat('s-mis', 1, 'りみりん、こっち来て！', { displayName: '香澄' }),
      ],
    });
    const first = expectIdempotent(story, 'jp');
    expect(first.applied.some((t) => t.includes('VOICE_HONORIFICS') && t.includes('misname'))).toBe(
      true,
    );
    const s = first.story.beats.find((b) => b.id === 's-mis');
    // Kasumi -> Arisa (5) official form starts with '有咲'; Rimi nickname 'りみりん' replaced.
    expect(s?.kind === 'say' ? s.body : '').toBe('有咲、こっち来て！');
  });

  it('keeps text unchanged in ambiguous cases (owner in cast, non-vocative position, multi-Y cast)', () => {
    const ownerPresent = makeStory({
      language: 'jp',
      castIds: [1, 5, 3], // Rimi (3) IS in the scene -> 'りみりん' may legitimately call Rimi
      beats: [sayBeat('s-mis', 1, 'りみりん、こっち来て！')],
    });
    expect(repairStoryScriptDeterministically(ownerPresent, { language: 'jp' }).applied).toEqual(
      [],
    );
    expect(
      repairStoryScriptDeterministically(ownerPresent, { language: 'jp' }).story.beats[0],
    ).toEqual(ownerPresent.beats[0]);

    const nonVocative = makeStory({
      language: 'jp',
      castIds: [1, 5],
      beats: [sayBeat('s-mis', 1, '昨日はりみりんと遊んだ。')],
    });
    expect(repairStoryScriptDeterministically(nonVocative, { language: 'jp' }).applied).toEqual([]);

    // Two other honorific-eligible targets in cast -> ambiguous who Y is -> do not replace.
    const multiY = makeStory({
      language: 'jp',
      castIds: [1, 5, 4], // Kasumi has official honorifics for both Arisa(5) and Saya(4)
      beats: [sayBeat('s-mis', 1, 'りみりん、こっち来て！')],
    });
    const rMulti = repairStoryScriptDeterministically(multiY, { language: 'jp' });
    expect(rMulti.applied.some((t) => t.includes('misname'))).toBe(false);
  });

  it('never applies Japanese misname replacement to Chinese subtitle body', () => {
    const cnBody = '香澄、快过来一下！';
    const story = makeStory({
      language: 'cn',
      castIds: [1, 5],
      beats: [sayBeat('s-cn', 1, cnBody, { voice: { characterId: 1, voiceId: 'v1', volume: 1 } })],
    });
    const r = repairStoryScriptDeterministically(story, { language: 'cn' });
    const b = r.story.beats.find((x) => x.id === 's-cn');
    expect(b?.kind === 'say' ? b.body : '').toBe(cnBody);
  });
});

describe('P1-24 splitOverlongSayBeat / LINE_BREAK repair', () => {
  const ninetyPunct = Array.from(
    { length: 6 },
    (_, i) => `段${i + 1}号` + '歌'.repeat(11) + '。',
  ).join(''); // 6 * 15 = 90 codepoints, each segment ends with 。

  it('splits a 90-char single-line say with waitAfterSec=1.5 losslessly and idempotently', () => {
    expect(Array.from(ninetyPunct).length).toBe(90);
    const story = makeStory({
      castIds: [36],
      beats: [
        layoutEnter('lay-1', 36, 4),
        sayBeat('s90', 36, ninetyPunct, {
          displayName: '灯',
          waitAfterSec: 1.5,
          lipSyncMode: 1,
          motions: [
            { characterId: 36, motionName: 'nnf02', expressionName: 'default', timingSyncValue: 0 },
          ],
          voice: {
            characterId: 36,
            voiceId: 'v-s90',
            volume: 1,
            textOverride: '長い日本語の全文テキストです',
          },
        }),
      ],
    });

    const first = repairStoryScriptDeterministically(story, { language: 'cn' });
    expect(first.applied).toContain('LINE_BREAK_SPLIT:s90');
    const pieces = first.story.beats.filter((b): b is SayBeat => b.kind === 'say');
    expect(pieces.length).toBeGreaterThan(1);

    for (const p of pieces) {
      expect(Array.from(p.body).length).toBeLessThanOrEqual(LINE_LIMITS.cnRowWarn);
      expect(p.body).not.toContain('\n');
      expect(p.speakerId).toBe(36);
      expect(p.displayName).toBe('灯');
      expect(p.lipSyncMode).toBe(1);
      expect(p.voice?.textOverride).toBeUndefined();
    }
    // Non-whitespace character sequence 100% identical to original.
    expect(pieces.map((p) => p.body.replace(NON_WHITESPACE, '')).join('')).toBe(
      ninetyPunct.replace(NON_WHITESPACE, ''),
    );
    // waitAfterSec only on last piece.
    for (const p of pieces.slice(0, -1)) expect(p.waitAfterSec).toBe(0);
    expect(pieces[pieces.length - 1]!.waitAfterSec).toBe(1.5);
    // motions only on first piece.
    expect(pieces[0]!.motions.length).toBe(1);
    for (const p of pieces.slice(1)) expect(p.motions).toEqual([]);
    // All beat IDs unique.
    const ids = first.story.beats.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);

    // After repair: no LINE_BREAK_MAX and no LINE_LEN_CN diagnostics.
    const afterLint = lintStoryScript(first.story, { language: 'cn' });
    expect(afterLint.diagnostics.some((d) => d.ruleId === 'LINE_BREAK_MAX')).toBe(false);
    expect(afterLint.diagnostics.some((d) => d.ruleId === 'LINE_LEN_CN')).toBe(false);

    // Strict idempotence on second pass.
    const second = repairStoryScriptDeterministically(first.story, { language: 'cn' });
    expect(second.applied).toEqual([]);
    expect(JSON.stringify(second.story)).toBe(JSON.stringify(first.story));
  });

  it('hard-cuts unpunctuated runs at width without dropping characters and stays idempotent', () => {
    const raw = '字'.repeat(90);
    const story = makeStory({
      castIds: [36],
      beats: [sayBeat('hard90', 36, raw)],
    });
    const first = expectIdempotent(story, 'cn');
    const pieces = first.story.beats.filter((b): b is SayBeat => b.kind === 'say');
    expect(pieces.map((p) => p.body).join('')).toBe(raw); // exact, no whitespace even
    expect(pieces.every((p) => Array.from(p.body).length <= LINE_LIMITS.cnRowWarn)).toBe(true);
  });

  it('keeps split wrapped-monologue pieces idempotent under MONOLOGUE_LIPSYNC normalization', () => {
    const body = `（${'内なる声が静かに響き続ける。'.repeat(6)}）`;
    expect(body.length).toBeGreaterThan(75);
    const story = makeStory({
      language: 'jp',
      castIds: [36],
      beats: [sayBeat('mono-long', 36, body, { language: undefined, lipSyncMode: 2 })],
    });
    const first = expectIdempotent(story, 'jp');
    expect(first.story.beats.filter((b) => b.kind === 'say').length).toBeGreaterThan(1);
    // Non-whitespace chars preserved 100%.
    const joined = first.story.beats
      .filter((b): b is SayBeat => b.kind === 'say')
      .map((b) => b.body)
      .join('');
    expect(joined).toBe(body);
  });
});

describe('P1-24 sanitizeDialogueTypography and unconditional WARN repair', () => {
  it('normalizes ♫ to ♪ without stripping canonical ♪ and stays idempotent', () => {
    const story = makeStory({
      castIds: [36],
      beats: [
        sayBeat('n1', 36, 'るんっ♫'),
        { kind: 'wait', id: 'w1', durationSec: 0.3 },
        sayBeat('n2', 36, 'もう一回♪'),
      ],
    });
    const first = expectIdempotent(story, 'cn');
    expect(first.applied).toContain('MUSIC_NOTE_SANITIZE');
    const bodies = first.story.beats
      .filter((b): b is SayBeat => b.kind === 'say')
      .map((b) => b.body);
    expect(bodies).toEqual(['るんっ♪', 'もう一回♪']);
  });

  it('caps leading and total ellipsis ratios on non-emotional lines and is idempotent', () => {
    const markers = [
      '苹果',
      '香蕉',
      '橘子',
      '葡萄',
      '西瓜',
      '桃子',
      '梨子',
      '李子',
      '杏子',
      '樱桃',
    ];
    const beats = markers.map((word, i) =>
      sayBeat(
        `e${i}`,
        36,
        i < 6 ? `……我们一起去吃${word}吧好不好` : `今天练习结束后想吃${word}。`,
        {
          lipSyncMode: 1,
        },
      ),
    );
    const story = makeStory({ castIds: [36], beats });
    const beforeLint = lintStoryScript(story, { language: 'cn' });
    expect(beforeLint.ok).toBe(true); // pure hygiene, no ERROR required for repair

    const first = repairStoryScriptDeterministically(story, { language: 'cn' });
    expect(first.applied).toContain('ELLIPSIS_RATIO_CAP');
    const says = first.story.beats.filter((b): b is SayBeat => b.kind === 'say');
    const leadCount = says.filter((b) => b.body.trim().startsWith('…')).length;
    const anyCount = says.filter((b) => b.body.includes('…')).length;
    expect(leadCount / says.length).toBeLessThanOrEqual(0.2 + 1e-9);
    expect(anyCount / says.length).toBeLessThanOrEqual(0.25 + 1e-9);

    // All spoken tail content (food words) survived — only ellipsis punctuation removed.
    const joined = says.map((b) => b.body).join('|');
    for (const word of markers) expect(joined).toContain(word);

    const second = repairStoryScriptDeterministically(first.story, { language: 'cn' });
    expect(second.applied).toEqual([]);
    expect(JSON.stringify(second.story)).toBe(JSON.stringify(first.story));
  });

  it('never strips protected sad/hesitant parenthetical ellipses (and leaves result unchanged)', () => {
    const beats = [
      ...Array.from({ length: 3 }, (_, i) =>
        sayBeat(`p${i}`, 36, `（难过）……今天心里空落落的${i}。`),
      ),
      ...Array.from({ length: 7 }, (_, i) => sayBeat(`q${i}`, 36, `普通の台詞そのまま${i}です。`)),
    ];
    const story = makeStory({ language: 'jp', castIds: [36], beats });
    const r = repairStoryScriptDeterministically(story, { language: 'jp' });
    expect(r.applied).not.toContain('ELLIPSIS_RATIO_CAP');
    expect(JSON.stringify(r.story)).toBe(JSON.stringify(story));
    expect(r.applied).toEqual([]);
  });

  it('reviewBandoriStory (polish.ts) repairs pure WARN drafts without !lint.ok gate', async () => {
    const story = makeStory({
      language: 'cn',
      castIds: [36],
      beats: [
        layoutEnter('lay-1', 36, 4),
        { kind: 'wait', id: 'w0', durationSec: 0.4 },
        sayBeat('warn-only', 36, 'これは普通のセリフです', { lipSyncMode: 2 }),
      ],
    });
    const before = lintStoryScript(story, { language: 'cn', maxOnStage: 2 });
    expect(before.ok).toBe(true);
    expect(before.warnCount).toBeGreaterThan(0);

    const llm = createMockLlmClient(() => JSON.stringify({ note: 'ok', patches: [] }));
    const res = await reviewBandoriStory({
      story,
      llm,
      lintOptions: { language: 'cn', maxOnStage: 2 },
    });
    const after = res.story.beats.find((b) => b.id === 'warn-only');
    expect(after?.kind === 'say' ? after.lipSyncMode : 0).toBe(1);
    expect(res.lint.warnCount).toBeLessThan(before.warnCount);
    expect(res.lint).toEqual(lintStoryScript(res.story, { language: 'cn', maxOnStage: 2 }));
  });
});

describe('P1-24 revise retranslates all split pieces after final repair', () => {
  it('clears stale overrides on split beats and includes every piece in dirty translation set', async () => {
    const body = Array.from({ length: 6 }, (_, i) => `第${i + 1}段` + '歌'.repeat(11) + '。').join(
      '',
    );
    const story = makeStory({
      castIds: [36],
      beats: [
        layoutEnter('lay-1', 36, 4),
        sayBeat('s1', 36, body, {
          voice: {
            characterId: 36,
            voiceId: 'v-old',
            volume: 1,
            textOverride: 'もともとの長い日本語全文です',
          },
        }),
      ],
    });
    const llm = createMockLlmClient(() => JSON.stringify({ ops: [] }));
    const seenBeatIds: string[] = [];
    const seenOverrides: string[] = [];
    const translateDirtyLines = vi.fn(
      async ({ story: s, beatIds }: { story: StoryScript; beatIds: readonly string[] }) => {
        seenBeatIds.push(...beatIds);
        for (const b of s.beats) {
          if (b.kind === 'say' && beatIds.includes(b.id)) {
            seenOverrides.push(b.voice?.textOverride ?? '');
          }
        }
        return {
          story: {
            ...s,
            beats: s.beats.map((b) =>
              b.kind === 'say' && beatIds.includes(b.id)
                ? {
                    ...b,
                    voice: {
                      characterId: b.voice?.characterId ?? b.speakerId,
                      voiceId: b.voice?.voiceId ?? 'v-new',
                      volume: b.voice?.volume ?? 1,
                      textOverride: '分割後の日本語訳です',
                    },
                  }
                : b,
            ),
          },
          failedBeatIds: [] as string[],
        };
      },
    );

    const res = await reviseBandoriStory({
      story,
      instruction: '保持意思不变',
      llm,
      translateDirtyLines,
    });
    expect(translateDirtyLines).toHaveBeenCalledTimes(1);
    expect(res.repairsApplied).toContain('LINE_BREAK_SPLIT:s1');

    const finalSays = res.story.beats.filter((b): b is SayBeat => b.kind === 'say');
    expect(finalSays.length).toBeGreaterThan(1);
    expect([...seenBeatIds].sort()).toEqual(finalSays.map((b) => b.id).sort());
    expect(seenOverrides.every((o) => o === '')).toBe(true); // stale JP stripped before translate
    for (const b of finalSays) {
      expect(b.voice?.textOverride).toBe('分割後の日本語訳です');
    }
    expect(res.ttsUntranslatedBeatIds).toEqual([]);
  });
});

describe('P1-24 /story/validate contract preservation and maxOnStage=2 consistency', () => {
  const emptyCatalog = {
    backgrounds: async () => [],
    bgm: async () => [],
    se: async () => [],
    outfits: async () => [],
  } as unknown as CatalogService;

  it('returns original diagnostics and only returns repairedStory when original lint failed', async () => {
    const service = buildStoryService(emptyCatalog, new LlmClient({}), null);

    // Non-cast speaker: repair refuses to reassign -> valid stays false and diagnostics honest.
    const nonCast = makeStory({
      castIds: [1, 2],
      beats: [sayBeat('s-nc', 21, '我没有参演。', { displayName: '友希那' })],
    });
    const nonCastRes = StoryValidateResponseSchema.parse(
      await service.validate!({ story: nonCast }),
    );
    expect(nonCastRes.valid).toBe(false);
    expect(
      nonCastRes.diagnostics.some((d) => d.code === 'VALID_ASSETS' && d.severity === 'ERROR'),
    ).toBe(true);
    expect(
      (nonCastRes.repairedDiagnostics ?? []).some(
        (d) => d.code === 'VALID_ASSETS' && d.severity === 'ERROR',
      ),
    ).toBe(true); // honest post-repair diagnostics
    const repSay = nonCastRes.repairedStory?.beats.find((b) => b.kind === 'say' && b.id === 's-nc');
    expect(repSay?.kind === 'say' ? repSay.speakerId : 0).toBe(21);

    // 90-char say (LINE_LEN_CN > 65 ERROR) -> original fails, repair splits to <= 20 rows -> valid true.
    const longStory = makeStory({
      castIds: [36],
      beats: [
        sayBeat('s-long', 36, '字'.repeat(90), {
          voice: {
            characterId: 36,
            voiceId: 'v-l',
            volume: 1,
            textOverride: '長い全文です',
          },
        }),
      ],
    });
    const longRes = StoryValidateResponseSchema.parse(
      await service.validate!({ story: longStory }),
    );
    expect(longRes.valid).toBe(true);
    expect(
      longRes.diagnostics.some((d) => d.code === 'LINE_LEN_CN' && d.severity === 'ERROR'),
    ).toBe(true);
    expect(
      (longRes.repairedDiagnostics ?? []).filter(
        (d) => d.code === 'LINE_LEN_CN' || d.code === 'LINE_BREAK_MAX',
      ),
    ).toEqual([]);
    expect(
      longRes.repairedStory?.beats.some(
        (b) => b.kind === 'say' && b.voice?.textOverride !== undefined,
      ),
    ).toBe(false);

    // 3-person script flagged by validate (maxOnStage 2) and revise linter (maxOnStage 2) alike.
    const trio = makeStory({
      castIds: [6, 7, 10],
      beats: [
        layoutEnter('l1', 6, 3),
        layoutEnter('l2', 7, 4),
        layoutEnter('l3', 10, 7),
        { kind: 'wait', id: 'wt', durationSec: 0.5 },
        sayBeat('t-say', 6, '三个人同台的测试句。'),
      ],
    });
    const trioVal = await service.validate!({ story: trio });
    expect(trioVal.valid).toBe(false);
    expect(
      trioVal.diagnostics.some((d) => d.code === 'STAGE_CROWDING' && d.severity === 'ERROR'),
    ).toBe(true);
    const reviseLint = lintStoryScript(trio, { maxOnStage: 2 });
    expect(
      reviseLint.diagnostics.some((d) => d.ruleId === 'STAGE_CROWDING' && d.severity === 'ERROR'),
    ).toBe(true);
  });
});

describe('P1-24 LLM lint repair loop (runLlmLintRepairLoop)', () => {
  function storyWithNonCastError(sayCount = 4): StoryScript {
    const beats: unknown[] = [layoutEnter('l-1', 1, 3)];
    for (let i = 0; i < sayCount; i += 1) {
      beats.push({ kind: 'wait', id: `w${i}`, durationSec: 0.3 });
      beats.push(
        sayBeat(`b${i}`, i === 0 ? 21 : 1, `第${i}句对话内容测试`, {
          lipSyncMode: 0, // avoid SPEAKER_VISIBLE noise; only VALID_ASSETS on i===0
          displayName: i === 0 ? '友希那' : '香澄',
        }),
      );
    }
    return makeStory({ castIds: [1, 2], beats });
  }

  it('calls LLM repair on remaining ERROR and reaches lint.ok === true when fixed', async () => {
    const input = storyWithNonCastError(4);
    expect(lintStoryScript(input).ok).toBe(false);

    let repairCalls = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'lint-repair') {
        repairCalls += 1;
        const user = request.messages.map((m) => m.content).join('\n');
        const jsonPart = user.split('Current StoryScript JSON:\n')[1]!;
        const cur = JSON.parse(jsonPart) as StoryScript;
        const beats = cur.beats.map((b) =>
          b.kind === 'say' && b.id === 'b0'
            ? { ...b, speakerId: 1, displayName: '香澄', lipSyncMode: 1 }
            : b,
        );
        return JSON.stringify({ story: { ...cur, beats } });
      }
      return '{}';
    });

    const res = await runLlmLintRepairLoop({
      story: input,
      lintOptions: {},
      llm,
      maxRounds: 2,
    });
    expect(repairCalls).toBe(1);
    expect(res.roundsRun).toBe(1);
    expect(res.appliedRounds).toBe(1);
    expect(res.lint.ok).toBe(true);
    expect(res.story.beats.find((b) => b.id === 'b0')).toMatchObject({ speakerId: 1 });
  });

  it('rejects lossy repair deleting 40% of dialogue lines and keeps original draft', async () => {
    const input = storyWithNonCastError(10);
    let repairCalls = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'lint-repair') {
        repairCalls += 1;
        const user = request.messages.map((m) => m.content).join('\n');
        const cur = JSON.parse(user.split('Current StoryScript JSON:\n')[1]!) as StoryScript;
        // Keep only 6 say lines (drop 4 = 40% loss) and fix speaker -> must still be rejected.
        const kept = cur.beats.filter(
          (b) => b.kind !== 'say' || ['b0', 'b1', 'b2', 'b6', 'b7', 'b8'].includes(b.id),
        );
        const mapped = kept.map((b) =>
          b.kind === 'say' ? { ...b, speakerId: 1, displayName: '香澄' } : b,
        );
        return JSON.stringify({ story: { ...cur, beats: mapped } });
      }
      return '{}';
    });

    const res = await runLlmLintRepairLoop({
      story: input,
      lintOptions: {},
      llm,
      maxRounds: 2,
    });
    expect(repairCalls).toBe(1); // rejection halts loop, never overwrites original
    expect(res.appliedRounds).toBe(0);
    expect(res.rejectedRounds).toBe(1);
    expect(JSON.stringify(res.story)).toBe(JSON.stringify(input));
    expect(res.lint.ok).toBe(false); // original lint state honestly reported
  });

  it('rejects cast tampering and never calls LLM on pure-WARN scripts', async () => {
    const castInput = storyWithNonCastError(5);
    let tamperCalls = 0;
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'lint-repair') {
        tamperCalls += 1;
        const user = request.messages.map((m) => m.content).join('\n');
        const cur = JSON.parse(user.split('Current StoryScript JSON:\n')[1]!) as StoryScript;
        const beats = cur.beats.map((b) => (b.kind === 'say' ? { ...b, speakerId: 1 } : b));
        // Tamper with cast by removing character 2
        const appearCharacters = cur.appearCharacters.filter((a) => a.characterId !== 2);
        return JSON.stringify({ story: { ...cur, beats, appearCharacters } });
      }
      return '{}';
    });
    const castRes = await runLlmLintRepairLoop({
      story: castInput,
      lintOptions: {},
      llm,
      maxRounds: 2,
    });
    expect(tamperCalls).toBe(1);
    expect(castRes.rejectedRounds).toBe(1);
    expect(castRes.appliedRounds).toBe(0);
    expect(JSON.stringify(castRes.story)).toBe(JSON.stringify(castInput));

    // Pure WARN only (non-cast name call WARN, speaker itself in cast): zero LLM calls.
    const warnOnly = makeStory({
      castIds: [1, 2],
      beats: [layoutEnter('l1', 1, 4), sayBeat('w1', 1, '高松灯ちゃん、聞こえる？')],
    });
    expect(lintStoryScript(warnOnly).ok).toBe(true);
    expect(lintStoryScript(warnOnly).warnCount).toBeGreaterThan(0);
    let warnCalls = 0;
    const warnLlm = createMockLlmClient(() => {
      warnCalls += 1;
      return '{}';
    });
    const warnRes = await runLlmLintRepairLoop({
      story: warnOnly,
      lintOptions: { language: 'cn' },
      llm: warnLlm,
      maxRounds: 2,
    });
    expect(warnCalls).toBe(0);
    expect(warnRes.roundsRun).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// longStory integration: non-cast speaker收口, clean no-op LLM loop, targetLines floor
// ---------------------------------------------------------------------------

const LS_BGS: BackgroundCatalogEntry[] = [
  {
    bgId: 'bg01000',
    bundleKey: 'bg/scenario100',
    region: 'cn',
    locationGroup: 'livehouse',
    labelCn: 'RiNG 练习室',
    timeOfDay: 'indoor',
    indoor: true,
    moodTags: ['energetic'],
    width: 1024,
    height: 1024,
    anamorphic: true,
    displayAspectRatio: 16 / 9,
  },
];
const LS_BGM: BgmCatalogEntry[] = [
  {
    id: '00_muon',
    kind: 'scenario',
    bundlePath: 'sound/scenario/bgm/00_muon',
    fileName: '00_Muon.mp3',
    region: 'cn',
    title: { jp: '00_muon', cn: '静音' },
    durationSec: 0,
    sampleRateHz: 32000,
    moodTags: ['calm'],
    intensity: 1,
    loopPolicy: 'play_once',
    isSilenceSentinel: true,
  },
];
const LS_SE: SeCatalogEntry[] = [];
const LS_OUTFITS: OutfitCatalogEntry[] = [
  {
    bundleKey: '036_casual-2023',
    characterId: 36,
    region: 'cn',
    runtime: 'cubism2',
    names: { jp: '私服', cn: '常服' },
    category: 'casual',
    occasionTags: ['casual'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: 'tomori_casual-2023.moc',
    modelManifestPath: 'cache/catalog/models/036_casual-2023.json',
  },
  {
    bundleKey: '037_casual-2023',
    characterId: 37,
    region: 'cn',
    runtime: 'cubism2',
    names: { jp: '私服', cn: '常服' },
    category: 'casual',
    occasionTags: ['casual'],
    visualSummary: '',
    hasPhysics: true,
    mocFile: 'anon_casual-2023.moc',
    modelManifestPath: 'cache/catalog/models/037_casual-2023.json',
  },
];
const LS_MODELS: Record<string, ModelManifestEntry> = {
  '036_casual-2023': {
    bundleKey: '036_casual-2023',
    characterId: 36,
    region: 'cn',
    runtime: 'cubism2',
    mocFile: 'tomori_casual-2023.moc',
    textures: [],
    motions: ['idle01', 'nnf01', 'nnf02', 'nnf03', 'sad01', 'smile01'],
    motionOverrides: [],
    expressions: ['default', 'sad01', 'smile01'],
    idleExpressionName: 'default',
    synthesizedModelJsonPath: 'live2d/chara/036_casual-2023/model.synthesized.json',
  },
};

function makeLongCatalog(): FullAssetCatalog {
  return {
    backgrounds: LS_BGS,
    bgm: LS_BGM,
    se: LS_SE,
    outfits: LS_OUTFITS,
    models: LS_MODELS,
  };
}

describe('P1-24 longStory non-cast speaker收口 / LLM lint loop wiring / targetLines floor', () => {
  it('stops reassigning non-cast speakers to cast[0], resolves cast aliases, and converts unassigned to narrator 0', async () => {
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') {
        return JSON.stringify({
          title: '测试',
          logline: '测试非参演说话人',
          understanding: {
            plotBeats: ['练习'],
            backstory: [],
            knowledgeBoundaries: [],
            pairwiseAddress: [],
            quotedLines: [],
            avoidList: [],
          },
          cast: [
            { characterId: 36, costumeType: '036_casual-2023' },
            { characterId: 37, costumeType: '037_casual-2023' },
          ],
          scenes: [
            {
              title: '练习室',
              mood: 'warm',
              locationHint: 'RiNG',
              telop: 'RiNG 练习室',
              bgId: 'bg01000',
              bgm: null,
              characterIds: [36, 37],
              lineBudget: 6,
              summary: '对话',
            },
          ],
        });
      }
      if (request.stage === 'dialogue' || request.stage === 'dialogue-expand') {
        return JSON.stringify({
          lines: [
            // Alias in cast: '爱音' -> 37 (NOT cast[0]=36 despite unknown numeric speakerId 999!)
            {
              sceneId: 'scene-1',
              speakerId: 999,
              displayName: '爱音',
              text: '这句应该由爱音本人来说。',
            },
            // Non-cast: 341 (祥子) NOT in cast [36, 37] -> must become narrator 0, never 36
            {
              sceneId: 'scene-1',
              speakerId: 341,
              displayName: '祥子',
              text: '这句祥子的话绝不能让灯来念。',
            },
            {
              sceneId: 'scene-1',
              speakerId: 36,
              displayName: '灯',
              text: 'え、刚才好像听到了别人的声音。',
            },
            {
              sceneId: 'scene-1',
              speakerId: 37,
              displayName: '爱音',
              text: '可能是门外路过的人吧。',
            },
          ],
        });
      }
      if (request.stage === 'storyboard') {
        return JSON.stringify({ cues: [] });
      }
      return '{}';
    });

    const res = await generateLongBandoriStory({
      prompt: '灯和爱音在练习室聊天',
      llm,
      catalog: makeLongCatalog(),
      targetLines: 10,
      translateTts: false,
      enablePolish: false,
      enableVoiceDirection: false,
      enableDirectorReview: false,
    });

    const says = res.story.beats.filter((b): b is SayBeat => b.kind === 'say');
    const aliasLine = says.find((b) => b.body.includes('爱音本人来说'));
    expect(aliasLine?.speakerId).toBe(37);

    const nonCastLine = says.find((b) => b.body.includes('祥子的话绝不能让灯'));
    expect(nonCastLine?.speakerId).toBe(0); // narrator sentinel, NOT cast[0] (36)
    expect(nonCastLine?.speakerId).not.toBe(36);
    expect(nonCastLine?.displayName).toBe('祥子');
    expect(nonCastLine?.lipSyncMode).toBe(0);

    expect(res.unassignedLines?.some((u) => u.name === '祥子' && u.speakerId === 341)).toBe(true);
    expect(res.warnings.some((w) => w.includes('Unassigned speaker') && w.includes('祥子'))).toBe(
      true,
    );
    expect(nonCastSpeakerErrors(res.story)).toEqual([]);
    expect(
      res.lint.diagnostics.some((d) => d.ruleId === 'VALID_ASSETS' && d.severity === 'ERROR'),
    ).toBe(false);
    // Pure-WARN / clean final script -> no LLM lint loop burn.
    expect(res.trace.some((t) => t.stage === 'lint-repair')).toBe(false);
  });

  it('lowers longStory targetLines lower bound from 16 to 6 while keeping 130 cap', async () => {
    const makeMock = () =>
      createMockLlmClient(({ request }) => {
        if (request.stage === 'plan') {
          return JSON.stringify({
            title: '短戏',
            logline: '15秒小剧场',
            understanding: {
              plotBeats: ['见面'],
              backstory: [],
              knowledgeBoundaries: [],
              pairwiseAddress: [],
              quotedLines: [],
              avoidList: [],
            },
            cast: [{ characterId: 36, costumeType: '036_casual-2023' }],
            scenes: [
              {
                title: '练习室',
                mood: 'warm',
                locationHint: 'RiNG',
                telop: 'RiNG',
                bgId: 'bg01000',
                bgm: null,
                characterIds: [36],
                lineBudget: 6,
                summary: '短对话',
              },
            ],
          });
        }
        if (request.stage === 'dialogue' || request.stage === 'dialogue-expand') {
          return JSON.stringify({
            lines: [
              { sceneId: 'scene-1', speakerId: 36, displayName: '灯', text: '你好呀。' },
              { sceneId: 'scene-1', speakerId: 36, displayName: '灯', text: '今天也要加油。' },
            ],
          });
        }
        if (request.stage === 'storyboard') return JSON.stringify({ cues: [] });
        return '{}';
      });

    const opts = {
      prompt: '15秒小剧场',
      catalog: makeLongCatalog(),
      translateTts: false,
      enablePolish: false,
      enableVoiceDirection: false,
      enableDirectorReview: false,
    };
    const rSmall = await generateLongBandoriStory({
      ...opts,
      llm: makeMock(),
      targetLines: 5,
    });
    expect(rSmall.plan.targetLines).toBe(6); // min raised from 16 -> 6 (5 clamps to 6)

    const rTen = await generateLongBandoriStory({
      ...opts,
      llm: makeMock(),
      targetLines: 10,
    });
    expect(rTen.plan.targetLines).toBe(10); // 10 no longer inflated to 16

    const rCap = await generateLongBandoriStory({
      ...opts,
      llm: makeMock(),
      targetLines: 200,
    });
    expect(rCap.plan.targetLines).toBe(130);
  });
});
