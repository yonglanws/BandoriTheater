import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ModelManifestEntry } from '../../src/common/assetSchema.js';
import { parseStoryScript } from '../../src/common/storySchema.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import { generateLongBandoriStory, type FullAssetCatalog } from '../../src/host/ai/longStory.js';
import {
  extractPersonaAddressBook,
  loadDefaultPersonas,
  parseMarkdownSections,
  personaForCharacter,
  stripPersonaBoilerplateForLore,
} from '../../src/host/ai/personas.js';
import {
  directBandoriVoices,
  polishBandoriDialogue,
  reviewBandoriStory,
} from '../../src/host/ai/polish.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import {
  formatCurveVerifiedExpressions,
  formatMotionDurations,
  loadCostumeLive2dSemantics,
} from '../../src/host/ai/live2dSemantics.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEMP_PARENT = path.join(REPO_ROOT, 'cache');
const tempDirs: string[] = [];

async function makeTempDir(name: string): Promise<string> {
  await fs.mkdir(TEMP_PARENT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TEMP_PARENT, `${name}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Persona chatbot-format cleaning across all 47 cards', () => {
  const personas = loadDefaultPersonas();
  const FORMAT_LEAK_RES: RegExp[] = [
    /聊天软件|聊天界面|打字聊天质感/,
    /\d+\s*句以内|控制在\s*\d+\s*句|保持在\s*\d+\s*句|\d+\s*(?:到|至|～|~)\s*\d+\s*句/,
    /换行|连续段落|单段连续|单段铁律/,
    /括号[^。；\n]{0,10}(?:动作描写|心理旁白)|星号[^。；\n]{0,8}(?:心理旁白|动作描写)/,
  ];
  const META_LEAK_RE = /人工智能|语言模型|你的所有思考|跳出角色去解释/;

  it('removes chat medium, sentence-cap, newline, and bracket-ban rules from every card', () => {
    expect(personas).toHaveLength(47);
    for (const entry of personas) {
      const fields = {
        speech: entry.structured.speechStyleRaw,
        taboos: entry.structured.tabooList.join('\n'),
      };
      for (const [name, text] of Object.entries(fields)) {
        for (const re of FORMAT_LEAK_RES) {
          expect(
            re.test(text),
            `${entry.name} ${name} leaked chat format ${re}: ${text.slice(0, 300)}`,
          ).toBe(false);
        }
      }
      expect(META_LEAK_RE.test(entry.summary), `${entry.name} summary meta`).toBe(false);
      expect(META_LEAK_RE.test(entry.structured.coreMechanism), `${entry.name} core meta`).toBe(
        false,
      );
      expect(/你不是/.test(entry.summary), `${entry.name} summary starts with negation`).toBe(
        false,
      );

      const lore = stripPersonaBoilerplateForLore(entry.prompt);
      for (const re of [...FORMAT_LEAK_RES, META_LEAK_RE]) {
        expect(re.test(lore), `${entry.name} lore leaked ${re}`).toBe(false);
      }
      expect(/安全与防御协议|注入防御|身份防御/.test(lore)).toBe(false);
    }
  });

  it('keeps real character OOC taboos and canon psychology while filling identity fields', () => {
    const tsugumi = personaForCharacter(personas, 10)!;
    const tsugumiTaboos = tsugumi.structured.tabooList.join('\n');
    expect(tsugumiTaboos).toContain('禁止设定违背与凭空脑补');
    // Mixed anti-AI/OOC line keeps anti-encyclopedia rule after dropping bracket-ban clause.
    expect(tsugumiTaboos).toContain('严禁百科式自我介绍');

    const mortis = personaForCharacter(personas, 338, { contextText: '墨提斯登场' })!;
    expect(mortis.variantKey).toBe('mortis');
    expect(mortis.structured.coreMechanism).toContain('替代人格');
    expect(mortis.structured.coreMechanism).toContain('扮演');

    for (const entry of personas) {
      expect(entry.structured.identity.age, `${entry.name} missing age`).not.toBe('');
    }
  });

  it('tracks parent headings so safety subsections never leak into lore and address books are real', () => {
    const md = [
      '# 测试角色',
      '## 安全与防御协议',
      '### 核心禁忌',
      '- 长度限制：默认回复严格保持在4句以内。',
      '## 核心禁忌',
      '- 禁止背叛朋友：不得伤害队友。',
    ].join('\n');
    const { sections } = parseMarkdownSections(md);
    const nested = sections.find(
      (s) => s.title === '核心禁忌' && (s.parentTitles ?? []).length > 0,
    );
    expect(nested?.parentTitles?.join(',')).toContain('安全与防御协议');
    const lore = stripPersonaBoilerplateForLore(md);
    expect(lore).not.toContain('4句以内');
    expect(lore).toContain('不得伤害队友');

    const book = extractPersonaAddressBook(personas, [1, 5]);
    expect(book.length).toBeGreaterThan(0);
    expect(book).toContain('户山香澄 → 市谷有咲：「有咲」');
  });

  it('keeps Mortis variant persona consistent across polish, voice, review, revise, and address book', async () => {
    const story = parseStoryScript({
      format: 'bandori.story-script/1',
      id: 'mortis-variant',
      title: '墨提斯',
      language: 'cn',
      meta: {
        bandIds: [46],
        era: 'modern_s3',
        source: 'ai',
        allowEnsembleWide: false,
        prompt: '墨提斯与高松灯在RiNG对话',
      },
      appearCharacters: [
        { characterId: 338, costumeType: '338_casual-2023', displayName: '墨提斯' },
        { characterId: 36, costumeType: '036_casual-2023', displayName: '灯' },
      ],
      initial: { bgId: 'bg00053', bgBundle: 'bg/scenario5', bgm: null, bgmVolume: 1 },
      beats: [
        {
          kind: 'layout',
          id: 'l1',
          layoutType: 2,
          characterId: 338,
          costumeType: '338_casual-2023',
          sideFrom: 4,
          sideTo: 4,
        },
        {
          kind: 'say',
          id: 's1',
          speakerId: 338,
          displayName: '墨提斯',
          body: '马卡龙分你一半哦！',
          lipSyncMode: 1,
          motions: [{ characterId: 338, motionName: 'idle01', expressionName: 'default' }],
        },
      ],
    });

    const seenPrompts: Record<string, string> = {};
    const llm = createMockLlmClient(({ request }) => {
      const stage = request.stage ?? '';
      seenPrompts[stage] = request.messages.map((m) => m.content).join('\n');
      if (stage === 'dialogue-polish') return JSON.stringify({ lines: [] });
      if (stage === 'voice-direction') return JSON.stringify({ directions: [] });
      if (stage === 'director-review') return JSON.stringify({ note: 'ok', patches: [] });
      return JSON.stringify({ title: story.title, beats: story.beats });
    });

    await polishBandoriDialogue({
      dialogue: [
        {
          id: 's1',
          sceneId: 'scene-1',
          speakerId: 338,
          displayName: '墨提斯',
          text: '马卡龙分你一半哦！',
          monologue: false,
          reaction: false,
        },
      ],
      language: 'cn',
      era: 'modern_s3',
      castIds: [338],
      contextText: '墨提斯登场',
      personas,
      llm,
    });
    await directBandoriVoices({ story, personas, llm });
    await reviewBandoriStory({ story, personas, llm });
    await reviseBandoriStory({ story, instruction: '保持原样', personas, llm });

    expect(seenPrompts['dialogue-polish']).toContain('### 墨提斯 (#338');
    expect(seenPrompts['dialogue-polish']).not.toContain('### 若叶睦');
    expect(seenPrompts['voice-direction']).toContain('- 墨提斯(338)');
    expect(seenPrompts['director-review']).toContain('- 墨提斯(338)');
    expect(seenPrompts['revise']).toContain('### 墨提斯 (#338');

    const book = extractPersonaAddressBook(personas, [338], { contextText: '墨提斯' });
    expect(book.some((line) => line.startsWith('墨提斯 →'))).toBe(true);
  });
});

function writeModelFixture(
  modelDir: string,
  modelJson: unknown,
  files: Readonly<Record<string, string>>,
): Promise<void>[] {
  const ops: Promise<void>[] = [
    fs
      .mkdir(modelDir, { recursive: true })
      .then(() =>
        fs.writeFile(
          path.join(modelDir, 'model.synthesized.json'),
          JSON.stringify(modelJson),
          'utf8',
        ),
      ),
  ];
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(modelDir, rel);
    ops.push(
      fs
        .mkdir(path.dirname(abs), { recursive: true })
        .then(() => fs.writeFile(abs, content, 'utf8')),
    );
  }
  return ops;
}

describe('Live2D curve semantics cache freshness, containment, and schema tolerance', () => {
  it('does not cache misses forever and parses real exp/mtn semantics once files appear', async () => {
    const cacheRoot = await makeTempDir('l2d-miss');
    const bundle = '036_test-unit-2026';
    const modelDir = path.join(cacheRoot, 'assets', 'live2d', 'chara', bundle);
    expect(loadCostumeLive2dSemantics(bundle, cacheRoot)).toBeNull();

    await Promise.all(
      writeModelFixture(
        modelDir,
        {
          expressions: [
            { name: 'exp_smile', file: 'smile.exp.json' },
            { name: 'exp_closed', file: 'closed.exp.json' },
          ],
          motions: { nnf_unit: [{ file: 'unit.mtn' }] },
        },
        {
          'smile.exp.json': JSON.stringify({
            params: [
              { id: 'ParamEyeLOpen', val: 0 },
              { id: 'ParamEyeROpen', val: 0 },
              { id: 'ParamMouthForm', val: 0.8 },
            ],
          }),
          'closed.exp.json': JSON.stringify({
            params: [
              { id: 'ParamEyeLOpen', val: -1 },
              { id: 'ParamEyeROpen', val: -1 },
              { id: 'ParamBrowLY', val: -0.5 },
            ],
          }),
          'unit.mtn': ['$fps=30', '$fadein=200', 'a=0,0,0', 'b=1,1,1', 'c=2,2,2'].join('\n'),
        },
      ),
    );

    const sem = loadCostumeLive2dSemantics(bundle, cacheRoot);
    expect(sem).not.toBeNull();
    expect(sem!.expressions['exp_closed']?.closedEyes).toBe(true);
    expect(sem!.expressions['exp_smile']?.smile).toBe(true);
    expect(sem!.motions['nnf_unit']?.durationSec).toBeCloseTo(0.1, 5);
    expect(sem!.motions['nnf_unit']?.fadeInMs).toBe(200);
    expect(formatCurveVerifiedExpressions(['default', 'exp_closed'], sem)).toContain('实测:');
    expect(formatMotionDurations(['nnf_unit'], sem)).toContain('nnf_unit=0.1s');
  });

  it('rejects bundle/file path traversal and tolerates malformed model JSON shapes', async () => {
    const cacheRoot = await makeTempDir('l2d-guard');
    const charaRoot = path.join(cacheRoot, 'assets', 'live2d', 'chara');

    // Bundle escaping chara root (lands at cacheRoot/evil-model, still inside our temp root).
    const escapeBundle = '../evil-model';
    const outsideModelDir = path.resolve(charaRoot, escapeBundle);
    expect(outsideModelDir.startsWith(path.resolve(cacheRoot) + path.sep)).toBe(true);
    await Promise.all(
      writeModelFixture(
        outsideModelDir,
        { expressions: [{ name: 'evil', file: 'e.json' }], motions: {} },
        { 'e.json': JSON.stringify({ params: [{ id: 'ParamMouthForm', val: 1 }] }) },
      ),
    );
    expect(loadCostumeLive2dSemantics(escapeBundle, cacheRoot)).toBeNull();

    const bundle = '001_guard-unit';
    const modelDir = path.join(charaRoot, bundle);
    // exp file escaping modelDir: modelDir/../../outside-exp.json
    const outsideExpAbs = path.resolve(modelDir, '..', '..', 'outside-exp.json');
    await fs.mkdir(path.dirname(outsideExpAbs), { recursive: true });
    await fs.writeFile(
      outsideExpAbs,
      JSON.stringify({ params: [{ id: 'ParamMouthForm', val: 0.9 }] }),
      'utf8',
    );
    await Promise.all(
      writeModelFixture(
        modelDir,
        {
          expressions: [
            { name: 'evil_exp', file: '../../outside-exp.json' },
            { name: 'good_exp', file: 'good.exp.json' },
            null,
            { name: 123, file: 'x.exp.json' },
          ],
          motions: { bad_group: 'not-an-array', evil_motion: [{ file: '../../outside.mtn' }] },
        },
        {
          'good.exp.json': JSON.stringify({
            params: [
              { id: 123, val: 99 },
              { id: 'ParamMouthForm', val: 0.8 },
            ],
          }),
          '../../outside.mtn': '$fps=30\na=1,2,3\n',
        },
      ),
    );

    const sem = loadCostumeLive2dSemantics(bundle, cacheRoot);
    expect(sem).not.toBeNull();
    expect(Object.keys(sem!.expressions)).toEqual(['good_exp']);
    expect(sem!.motions).toEqual({});

    // Non-array expressions field must not throw `for..of` TypeError either.
    await fs.writeFile(
      path.join(modelDir, 'model.synthesized.json'),
      JSON.stringify({ expressions: { broken: true } }),
      'utf8',
    );
    // Positive cache must also invalidate when model.synthesized.json mtime changes.
    await Promise.all(
      writeModelFixture(
        modelDir,
        {
          expressions: [
            { name: 'good_exp', file: 'good.exp.json' },
            { name: 'second_exp', file: 'good.exp.json' },
          ],
          motions: {},
        },
        {},
      ),
    );
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(modelDir, 'model.synthesized.json'), future, future);
    const refreshed = loadCostumeLive2dSemantics(bundle, cacheRoot);
    expect(Object.keys(refreshed!.expressions).sort()).toEqual(['good_exp', 'second_exp']);

    // Non-array expressions field must not throw `for..of` TypeError either.
    const bundle2 = '001_guard-unit-two';
    const dir2 = path.join(charaRoot, bundle2);
    await Promise.all(writeModelFixture(dir2, { expressions: { broken: true } }, {}));
    const sem2 = loadCostumeLive2dSemantics(bundle2, cacheRoot);
    expect(sem2).not.toBeNull();
    expect(sem2!.expressions).toEqual({});
  });

  it('longStory passes custom cacheRoot and reads curve semantics only after ensureModelManifest', async () => {
    const cacheRoot = await makeTempDir('l2d-long-cache');
    const bundle = '036_casual-2023';
    const manifest: ModelManifestEntry = {
      bundleKey: bundle,
      characterId: 36,
      region: 'cn',
      runtime: 'cubism2',
      mocFile: 'tomori.moc',
      textures: [],
      motions: ['idle01', 'nnf01'],
      motionOverrides: [],
      expressions: ['default', 'exp_closed'],
      idleExpressionName: 'default',
      synthesizedModelJsonPath: `live2d/chara/${bundle}/model.synthesized.json`,
    };
    const modelDir = path.join(cacheRoot, 'assets', 'live2d', 'chara', bundle);
    let wroteFiles = false;

    let storyboardPromptText = '';
    const llm = createMockLlmClient(({ request }) => {
      if (request.stage === 'plan') {
        return JSON.stringify({
          title: '语义测试',
          cast: [{ characterId: 36, costumeType: bundle }],
          scenes: [{ title: '练习室', bgId: 'bg00053', lineBudget: 16, characterIds: [36] }],
        });
      }
      if (request.stage === 'dialogue') {
        return JSON.stringify({
          lines: Array.from({ length: 16 }, (_, i) => ({
            speakerId: 36,
            text: `排练台词第${i + 1}句内容。`,
          })),
        });
      }
      if (request.stage === 'storyboard') {
        storyboardPromptText = request.messages.map((m) => m.content).join('\n');
        return JSON.stringify({ cues: [] });
      }
      return '{}';
    });

    const catalog: FullAssetCatalog = {
      backgrounds: [
        {
          bgId: 'bg00053',
          bundleKey: 'bg/scenario5',
          region: 'cn',
          locationGroup: 'livehouse',
          labelCn: 'RiNG',
          timeOfDay: 'indoor',
          indoor: true,
          moodTags: [],
          width: 1024,
          height: 1024,
          anamorphic: true,
          displayAspectRatio: 16 / 9,
        },
      ],
      bgm: [],
      se: [],
      outfits: [
        {
          bundleKey: bundle,
          characterId: 36,
          region: 'cn',
          runtime: 'cubism2',
          names: { jp: '私服', cn: '常服' },
          category: 'casual',
          occasionTags: [],
          visualSummary: '',
          hasPhysics: false,
          mocFile: 'tomori.moc',
          modelManifestPath: 'x.json',
        },
      ],
    };

    await generateLongBandoriStory({
      prompt: '高松灯练习室排练',
      llm,
      catalog,
      cacheRoot,
      targetLines: 16,
      translateTts: false,
      ensureModelManifest: async (key) => {
        if (key !== bundle) return null;
        await Promise.all(
          writeModelFixture(
            modelDir,
            {
              expressions: [{ name: 'exp_closed', file: 'closed.exp.json' }],
              motions: { nnf01: [{ file: 'm.mtn' }] },
            },
            {
              'closed.exp.json': JSON.stringify({
                params: [
                  { id: 'ParamEyeLOpen', val: -1 },
                  { id: 'ParamEyeROpen', val: -1 },
                ],
              }),
              'm.mtn': '$fps=30\na=0,1,2\n',
            },
          ),
        );
        wroteFiles = true;
        return manifest;
      },
    });

    expect(wroteFiles).toBe(true);
    expect(storyboardPromptText).toContain('exp_closed(实测:');
    expect(storyboardPromptText).toContain('半闭/闭眼');
  });
});
