/**
 * Wave 4 optional `P2-3` tests:
 * - `staged.ts` English name matching uses ASCII word boundaries
 *   `(?<![a-zA-Z])…(?![a-zA-Z])` + `i` (`Ran` never matches `"the grand plan for orange juice"`
 *   or `"Rana"`, matches `"Ran said"` / `"Ran!"` / `"ran"`); CJK substring & absent
 *   masking behavior preserved; absent ranges also respect ASCII boundaries.
 * - `personas.ts` `cnGiven` only maps `count === 1` given names (`buildUniqueCnGivenMap`),
 *   `inferCharacterId` runs exact matches first and only falls back to `includes`
 *   for full names with `>= 3` Han characters.
 */
import { describe, expect, it } from 'vitest';

import { CHARACTER_PROFILES } from '../../src/common/bandori/characters.js';
import { computeAbsentRanges, extractPromptMentionedModels } from '../../src/host/ai/staged.js';
import {
  buildUniqueCnGivenMap,
  inferCharacterId,
  parsePersonaMarkdown,
} from '../../src/host/ai/personas.js';

describe('P2-3 staged.ts ASCII word-boundary English name matching', () => {
  it('"the grand plan for orange juice" never matches Ran (id 6), neither mentioned nor absent', () => {
    const m = extractPromptMentionedModels('the grand plan for orange juice');
    expect(m.characterIds).not.toContain(6);
    expect(m.absentCharacterIds).not.toContain(6);
    expect(m.absentRanges).toEqual([]);
    expect(computeAbsentRanges('the grand plan for orange juice', ['Ran'])).toEqual([]);
  });

  it('Ran matches standalone English occurrences with ASCII boundaries ("Ran said", "Ran!", "ran")', () => {
    for (const prompt of [
      'Ran said she will practice.',
      'Ran!',
      'ran smiled quietly',
      'Ran和Rana一起练习',
    ]) {
      const m = extractPromptMentionedModels(prompt);
      expect(m.characterIds, prompt).toContain(6);
    }
    const both = extractPromptMentionedModels('Ran和Rana一起练习');
    expect(both.characterIds).toEqual(expect.arrayContaining([6, 38]));
  });

  it('"Rana" / "Rana Kaname" matches Rana (id 38) without forcing Ran (id 6) onstage', () => {
    for (const prompt of ['Rana said hi', 'Rana Kaname waved', 'Let Rana play guitar']) {
      const m = extractPromptMentionedModels(prompt);
      expect(m.characterIds, prompt).toContain(38);
      expect(m.characterIds, prompt).not.toContain(6);
    }
  });

  it('absent-mention masking works with ASCII boundaries for English names', () => {
    const m = extractPromptMentionedModels('大家聊起Ran的演出，灯在旁边听');
    expect(m.characterIds).toContain(36);
    expect(m.characterIds).not.toContain(6);
    expect(m.absentCharacterIds).toContain(6);

    // Substring 'Ran' inside 'Rana' must not be masked as Ran's absent mention.
    const ranaOnly = extractPromptMentionedModels('大家聊起Rana的演出');
    expect(ranaOnly.absentCharacterIds).toContain(38);
    expect(ranaOnly.absentCharacterIds).not.toContain(6);
  });

  it('CJK substring mention and absent behavior stays intact', () => {
    const m = extractPromptMentionedModels('她们在聊起千早爱音的事，灯在旁边听着');
    expect(m.characterIds).toContain(36);
    expect(m.characterIds).not.toContain(37);
    expect(m.absentCharacterIds).toContain(37);
  });
});

describe('P2-3 personas.ts unique cnGiven and exact-first >=3-Han full-name substring matching', () => {
  it('buildUniqueCnGivenMap maps only count === 1 given names and omits shared given names', () => {
    const synthetic = [
      { id: 101, name: { cn: '林 小明' } },
      { id: 102, name: { cn: '王 小明' } },
      { id: 103, name: { cn: '张 小红' } },
      { id: 104, name: { cn: '陈 兰' } },
    ];
    const map = buildUniqueCnGivenMap(synthetic);
    expect(map.has('小明')).toBe(false); // count = 2 -> ambiguous, omitted
    expect(map.get('小红')).toBe(103); // count = 1 -> unique
    expect(map.has('兰')).toBe(false); // length < 2 excluded as before
  });

  it('real CHARACTER_PROFILES buildUniqueCnGivenMap agrees with count === 1 tally and never overwrites full names', () => {
    const tally = new Map<string, number>();
    for (const p of CHARACTER_PROFILES) {
      const g =
        p.name.cn
          .trim()
          .split(/[\s\u3000]+/)
          .pop() ?? '';
      if (g.length >= 2) tally.set(g, (tally.get(g) ?? 0) + 1);
    }
    const map = buildUniqueCnGivenMap(CHARACTER_PROFILES);
    for (const [given, count] of tally) {
      if (count > 1) expect(map.has(given)).toBe(false);
      else expect(map.has(given)).toBe(true);
    }
    // Full names always resolve to their own canonical id.
    for (const p of CHARACTER_PROFILES) {
      expect(inferCharacterId(p.name.cn, 'unrelated-file')).toBe(p.id);
    }
  });

  it('inferCharacterId prefers exact match on any candidate over substring match in filename', () => {
    // fileStem contains full name 高松灯 as substring, but name is exact 千早爱音 -> exact wins.
    expect(inferCharacterId('千早爱音', '高松灯-extra')).toBe(37);
    expect(inferCharacterId('高松灯', 'unknown-file')).toBe(36);
  });

  it('substring fallback matches >=3-Han full names in filename/H1 and ignores 1-2 char fragments', () => {
    expect(inferCharacterId('未知标题', '高松灯角色小传')).toBe(36);
    expect(inferCharacterId('《千早爱音》番外篇', 'notes')).toBe(37);
    // Short fragment without full name never triggers substring fallback.
    expect(inferCharacterId('灯与祥子', '灯与祥子')).toBeUndefined();
    expect(inferCharacterId('灯', '灯')).toBeUndefined();

    // H1 title exact name resolves canonical characterId in parsePersonaMarkdown.
    const entry = parsePersonaMarkdown(
      '# 高松灯\n\n## 基本信息\n\n- 姓名：高松灯\n',
      'unrelated-file-name.md',
    );
    expect(entry.characterId).toBe(36);
  });
});
