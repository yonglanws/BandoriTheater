/**
 * Wave 2 P1-25 single-source LINE_LIMITS / DEFAULT_MAX_ON_STAGE and orphan
 * `official-targets.json` removal tests.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { StoryValidateResponseSchema } from '../../src/common/apiSchema.js';
import { DEFAULT_MAX_ON_STAGE as COMMON_MAX_ON_STAGE } from '../../src/common/bandori/lintLimits.js';
import { LINE_LIMITS as COMMON_LINE_LIMITS } from '../../src/common/bandori/lintLimits.js';
import { parseStoryScript, STORY_SCRIPT_FORMAT } from '../../src/common/storySchema.js';
import {
  BANDORI_LINTER_RULES,
  DEFAULT_MAX_ON_STAGE as LINTER_MAX_ON_STAGE,
  LINE_LIMITS as LINTER_LINE_LIMITS,
  ROW_WARN_CN,
  ROW_WARN_JP,
  lintStoryScript,
} from '../../src/host/ai/bandoriLinter.js';
import { LlmClient } from '../../src/host/ai/llmClient.js';
import {
  DEFAULT_MAX_ON_STAGE as PROMPTS_MAX_ON_STAGE,
  LINE_LIMITS as PROMPTS_LINE_LIMITS,
} from '../../src/host/ai/prompts.js';
import type { CatalogService } from '../../src/host/api/server.js';
import { buildLintOptions, buildStoryService } from '../../src/host/main.js';

function storyWith(
  beats: unknown[],
  characterIds: readonly number[],
  language: 'cn' | 'jp' = 'cn',
) {
  return parseStoryScript({
    format: STORY_SCRIPT_FORMAT,
    id: 'p125-story',
    title: 'Limits',
    language,
    meta: { bandIds: [45], era: 'modern_s3', source: 'ai', allowEnsembleWide: false },
    appearCharacters: characterIds.map((id) => ({
      characterId: id,
      costumeType: `0${id}_casual-2023`,
      displayName: `角色${id}`,
    })),
    initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
    beats,
  });
}

const TRIO_BEATS = [
  { kind: 'layout', id: 'l1', layoutType: 2, characterId: 6, sideTo: 3, durationSec: 0 },
  { kind: 'layout', id: 'l2', layoutType: 2, characterId: 7, sideTo: 4, durationSec: 0 },
  { kind: 'layout', id: 'l3', layoutType: 2, characterId: 10, sideTo: 7, durationSec: 0 },
  { kind: 'wait', id: 'w1', durationSec: 0.4 },
  { kind: 'say', id: 's', speakerId: 6, displayName: '角色6', body: '……', lipSyncMode: 1 },
];

describe('P1-25 single-source LINE_LIMITS and DEFAULT_MAX_ON_STAGE', () => {
  it('shares identical DEFAULT_MAX_ON_STAGE (2) and LINE_LIMITS references across modules', () => {
    expect(COMMON_MAX_ON_STAGE).toBe(2);
    expect(PROMPTS_MAX_ON_STAGE).toBe(COMMON_MAX_ON_STAGE);
    expect(LINTER_MAX_ON_STAGE).toBe(COMMON_MAX_ON_STAGE);
    expect(PROMPTS_LINE_LIMITS).toBe(COMMON_LINE_LIMITS);
    expect(LINTER_LINE_LIMITS).toBe(COMMON_LINE_LIMITS);

    expect(LINE_LIMITS_FIELD('cnRowWarn')).toBe(20);
    expect(LINE_LIMITS_FIELD('jpRowWarn')).toBe(26);
    expect(ROW_WARN_CN).toBe(COMMON_LINE_LIMITS.cnRowWarn);
    expect(ROW_WARN_JP).toBe(COMMON_LINE_LIMITS.jpRowWarn);
    expect(BANDORI_LINTER_RULES).toHaveLength(19);
  });

  function LINE_LIMITS_FIELD(key: 'cnRowWarn' | 'jpRowWarn'): number {
    return COMMON_LINE_LIMITS[key];
  }

  it('flags >2 on stage consistently on bare linter default without ±95px encouragement', () => {
    const trio = storyWith(TRIO_BEATS, [6, 7, 10]);
    const bare = lintStoryScript(trio);
    const explicitTwo = lintStoryScript(trio, { maxOnStage: COMMON_MAX_ON_STAGE });
    const bareCrowding = bare.diagnostics.filter((d) => d.ruleId === 'STAGE_CROWDING');
    expect(bareCrowding.length).toBeGreaterThan(0);
    expect(bareCrowding.every((d) => d.severity === 'ERROR')).toBe(true);
    expect(bareCrowding.every((d) => !(d.hint ?? '').includes('±95'))).toBe(true);
    expect(bareCrowding).toEqual(
      explicitTwo.diagnostics.filter((d) => d.ruleId === 'STAGE_CROWDING'),
    );

    const duo = storyWith(TRIO_BEATS.slice(0, 2).concat([TRIO_BEATS[3]!, TRIO_BEATS[4]!]), [6, 7]);
    const duoReport = lintStoryScript(duo);
    expect(duoReport.diagnostics.filter((d) => d.ruleId === 'STAGE_CROWDING')).toEqual([]);
    expect(duoReport.ok).toBe(true);
  });

  it('aligns LINE_BREAK_MAX single-row WARN width with LINE_LIMITS (CN 20 / JP 26)', () => {
    const makeRow = (text: string, language: 'cn' | 'jp') =>
      storyWith(
        [
          { kind: 'layout', id: 'l1', layoutType: 2, characterId: 6, sideTo: 4, durationSec: 0 },
          { kind: 'say', id: 's', speakerId: 6, displayName: '角色6', body: text, lipSyncMode: 1 },
        ],
        [6],
        language,
      );
    const cnAt20 = lintStoryScript(makeRow('あ'.repeat(20), 'cn'));
    const cnAt21 = lintStoryScript(makeRow('あ'.repeat(21), 'cn'));
    expect(cnAt20.diagnostics.some((d) => d.ruleId === 'LINE_BREAK_MAX')).toBe(false);
    expect(
      cnAt21.diagnostics.some((d) => d.ruleId === 'LINE_BREAK_MAX' && d.severity === 'WARN'),
    ).toBe(true);

    const jpAt26 = lintStoryScript(makeRow('あ'.repeat(26), 'jp'));
    const jpAt27 = lintStoryScript(makeRow('あ'.repeat(27), 'jp'));
    expect(jpAt26.diagnostics.some((d) => d.ruleId === 'LINE_BREAK_MAX')).toBe(false);
    expect(jpAt26.ok).toBe(true);
    expect(
      jpAt27.diagnostics.some((d) => d.ruleId === 'LINE_BREAK_MAX' && d.severity === 'WARN'),
    ).toBe(true);
    expect(jpAt27.ok).toBe(true); // WARN does not break lint.ok
  });

  it('buildLintOptions and StoryService.validate share maxOnStage=2 without changing HTTP response schema', async () => {
    const emptyCatalog = {
      backgrounds: async () => [],
      bgm: async () => [],
      se: async () => [],
      outfits: async () => [],
    } as unknown as CatalogService;
    const opts = await buildLintOptions(emptyCatalog);
    expect(opts.maxOnStage).toBe(2);

    const throwingCatalog = {
      backgrounds: async () => {
        throw new Error('no catalog');
      },
      bgm: async () => [],
      se: async () => [],
      outfits: async () => [],
    } as unknown as CatalogService;
    expect((await buildLintOptions(throwingCatalog)).maxOnStage).toBe(2);

    const service = buildStoryService(emptyCatalog, new LlmClient({}), null);
    const trioRes = await service.validate!({ story: storyWith(TRIO_BEATS, [6, 7, 10]) });
    const parsed = StoryValidateResponseSchema.parse(trioRes);
    expect(parsed.valid).toBe(false);
    expect(
      parsed.diagnostics.some((d) => d.code === 'STAGE_CROWDING' && d.severity === 'ERROR'),
    ).toBe(true);
  });

  it('removes orphan official-targets.json while keeping loader-consumed mined JSON files', () => {
    const dir = path.resolve(__dirname, '../../src/host/assets/semantics');
    expect(existsSync(path.join(dir, 'official-targets.json'))).toBe(false);
    for (const kept of [
      'mined-backgrounds.json',
      'mined-bgm.json',
      'mined-se.json',
      'mined-motions.json',
    ]) {
      expect(existsSync(path.join(dir, kept))).toBe(true);
    }
  });
});
