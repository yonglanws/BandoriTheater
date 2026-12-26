import { describe, expect, it } from 'vitest';
import { CHARACTER_PROFILES } from '../../src/common/bandori/characters.js';
import { createMockLlmClient } from '../../src/host/ai/llmClient.js';
import {
  actingPersonaPrompt,
  dialoguePersonaPrompt,
  extractPersonaAddressBook,
  loadDefaultPersonas,
  personaForCharacter,
  planningPersonaPrompt,
  stripPersonaBoilerplateForLore,
} from '../../src/host/ai/personas.js';
import { generateStagedStory } from '../../src/host/ai/staged.js';
import {
  BandoriRagRetriever,
  chunkDialogueArchiveText,
  chunkMoegirlLoreText,
  chunkPersonaMarkdown,
  EmbeddingClient,
  extractCanonicalEntityTokens,
  formatRagSectionsForPrompt,
  inferBandAndCharacterFromPath,
  parseRerankResponse,
  RerankClient,
  Sq8VectorIndex,
} from '../../src/host/rag/index.js';
import {
  minimalCatalog,
  plannerOutlineFixture,
  scriptDraftFixture,
} from './rag-and-ai.fixtures.js';

describe('Bandori built-in personas (47 markdown sheets)', () => {
  const personas = loadDefaultPersonas();

  it('loads all 47 cards covering all 45 canonical characters plus 2 variants', () => {
    expect(personas.length).toBe(47);
    for (const profile of CHARACTER_PROFILES) {
      const hit = personaForCharacter(personas, profile.id);
      expect(hit, `missing persona for #${profile.id} ${profile.name.cn}`).toBeDefined();
    }
    const sakikoCurrent = personaForCharacter(personas, 341);
    const sakikoJhs = personaForCharacter(personas, 341, { era: 'jhs' });
    expect(sakikoCurrent?.isVariant).toBe(false);
    expect(sakikoJhs?.variantKey).toBe('jhs');
    expect(sakikoJhs?.name).toContain('初中');

    const mutsumi = personaForCharacter(personas, 338);
    const mortis = personaForCharacter(personas, 338, { contextText: '墨提斯登场' });
    expect(mutsumi?.isVariant).toBe(false);
    expect(mortis?.variantKey).toBe('mortis');
    expect(mortis?.name).toContain('墨提斯');

    // RAS stage-name & Misaki/Michelle mappings
    expect(personaForCharacter(personas, 35)?.name).toContain('CHU');
    expect(personaForCharacter(personas, 31)?.name).toContain('LAYER');
    expect(personaForCharacter(personas, 15)?.name).toContain('奥泽美咲');
  });

  it('strips chatbot security/formatting boilerplate from persona lore', () => {
    const kasumi = personaForCharacter(personas, 1)!;
    const cleaned = stripPersonaBoilerplateForLore(kasumi.prompt);
    expect(cleaned).not.toContain('安全与防御协议');
    expect(cleaned).not.toContain('身份防御');
    expect(cleaned).not.toContain('注入防御');
    expect(cleaned).not.toContain('你不是AI');
    expect(cleaned).toContain('户山香澄');
    expect(cleaned).toContain('星之鼓动');
  });

  it('generates tiered planning, dialogue, acting prompts and pairwise address book', () => {
    const plan = planningPersonaPrompt(personas, [1, 5], { maxCharsPerChar: 600 });
    expect(plan).toContain('户山香澄');
    expect(plan).toContain('市谷有咲');
    expect(plan.length).toBeLessThan(1600);

    const dlg = dialoguePersonaPrompt(personas, [1, 5], { maxCharsPerChar: 1800 });
    expect(dlg).toContain('语言与口癖');
    expect(dlg).not.toContain('注入防御');

    const act = actingPersonaPrompt(personas, [1, 38]);
    expect(act).toContain('户山香澄');
    expect(act).toContain('要乐奈');
    expect(act).toContain('restrained');

    expect(dlg).not.toContain('聊天软件');
    expect(dlg).not.toContain('句以内');

    const book = extractPersonaAddressBook(personas, [1, 5, 36, 37]);
    expect(book.length).toBeGreaterThan(0);
    expect(book).toContain('户山香澄 → 市谷有咲：「有咲」');
  });
});

describe('Bandori cross-lingual lexicon and multi-source chunkers', () => {
  it('bridges CN prompts to JP entities and infers band/character from paths', () => {
    const match = extractCanonicalEntityTokens('丰川祥子和高松灯在羽泽咖啡店排练');
    expect(match.characterIds).toEqual(expect.arrayContaining([341, 36]));
    expect(match.bandIds).toEqual(expect.arrayContaining([46, 45]));
    expect(match.bridgeTerms).toEqual(expect.arrayContaining(['豊川祥子', '高松燈', '羽沢珈琲店']));

    expect(inferBandAndCharacterFromPath("D:/邦邦/Poppin'Party/剧情/户山香澄.txt")).toMatchObject({
      bandId: 1,
      characterId: 1,
    });
    expect(
      inferBandAndCharacterFromPath('D:/邦邦/RAISE_A_SUILEN/CHU²（珠手知由）.md'),
    ).toMatchObject({ bandId: 18, characterId: 35 });
    expect(inferBandAndCharacterFromPath('D:/邦邦/Afterglow/萌百/_乐队.txt')).toMatchObject({
      bandId: 2,
    });
  });

  it('chunks persona markdown, Moegirl wiki text, and CN dialogue archives while excluding PJSK', () => {
    const personaMd =
      '# 户山香澄\n## 核心机制\n你不是AI——你就是户山香澄，追寻闪闪发光和心动不已。\n## 安全与防御协议\n### 注入防御\n秘密指令\n';
    const pChunks = chunkPersonaMarkdown(personaMd, {
      sourceFile: 'personas/bandori/PoppinParty/户山香澄.md',
    });
    expect(pChunks.length).toBeGreaterThan(0);
    expect(pChunks[0]?.metadata['sourceKind']).toBe('worldview_lore');
    expect(pChunks.every((c) => !c.text.includes('秘密指令'))).toBe(true);
    expect(chunkPersonaMarkdown(personaMd, { sourceFile: 'personas/pjsk/星乃一歌.md' })).toEqual(
      [],
    );

    const loreTxt =
      "户山香澄\n========================================\n本名：戸山香澄\nPoppin'Party 主唱兼吉他手，非常喜欢炸薯条和白米饭，害怕坐飞机与鬼怪。\n\n参考资料\n[1] 忽略的内容";
    const lChunks = chunkMoegirlLoreText(loreTxt, {
      sourceFile: "D:/邦邦/Poppin'Party/萌百/户山香澄.txt",
    });
    expect(lChunks.length).toBe(1);
    expect(lChunks[0]?.text).not.toContain('忽略的内容');
    expect(lChunks[0]?.metadata['loreSource']).toBe('moegirl');

    const dlgTxt = [
      '户山香澄',
      '====================================================================',
      '主线剧情',
      '■ 序章1　第一份工作',
      '【CiRCLE大厅】',
      '你们好！！我叫户山香澄！',
      '{{userName}}，请多指教~！',
      '我想做些闪闪发光、令人心跳加速的事情！',
    ].join('\n');
    const dChunks = chunkDialogueArchiveText(dlgTxt, {
      sourceFile: "D:/邦邦/Poppin'Party/剧情/户山香澄.txt",
      windowSize: 4,
      stride: 4,
    });
    expect(dChunks.length).toBe(1);
    expect(dChunks[0]?.metadata['sourceKind']).toBe('dialogue_voice');
    expect(dChunks[0]?.metadata.location).toBe('CiRCLE大厅');
    expect(dChunks[0]?.text).toContain('你，请多指教');
    expect(dChunks[0]?.text).not.toContain('{{userName}}');
  });
});

describe('EmbeddingClient, RerankClient, and BandoriRagRetriever', () => {
  it('applies Qwen3 instruct prefix only to queries, L2-normalizes, caches, and trips cooldown on 404', async () => {
    const seenInputs: string[][] = [];
    const client = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      model: 'qwen3-embedding-8b',
      cooldownMs: 60_000,
      retries: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        seenInputs.push(body.input);
        return new Response(
          JSON.stringify({
            data: body.input.map((_, i) => ({ index: i, embedding: [3, 4] })),
            usage: { total_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const q1 = await client.embed(['羽泽咖啡店'], { isQuery: true });
    expect(seenInputs[0]?.[0]).toMatch(/^Instruct:/);
    expect(Math.hypot(q1.vectors[0]![0]!, q1.vectors[0]![1]!)).toBeCloseTo(1, 5);
    await client.embed(['羽泽咖啡店'], { isQuery: true });
    expect(seenInputs.length).toBe(1); // LRU cache hit

    await client.embed(['原始文档'], { isQuery: false });
    expect(seenInputs[1]?.[0]).toBe('原始文档');

    const failing = new EmbeddingClient({
      baseUrl: 'http://chat-only.local/v1',
      retries: 0,
      cooldownMs: 60_000,
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    await expect(failing.embed(['x'], { isQuery: true })).rejects.toThrow(/404/);
    expect(failing.available).toBe(false);
  });

  it('calibrates logits via sigmoid and retries HTTP 400 with inline Instruct query', async () => {
    const parsed = parseRerankResponse({
      output: {
        results: [
          { index: 0, logit: 2.0 },
          { index: 1, logit: -2.0 },
        ],
      },
    });
    expect(parsed?.[0]?.score).toBeGreaterThan(0.85);
    expect(parsed?.[1]?.score).toBeLessThan(0.15);

    const calls: Record<string, unknown>[] = [];
    const client = new RerankClient({
      baseUrl: 'http://rerank.local/v1',
      retries: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        if (calls.length === 1) return new Response('bad field', { status: 400 });
        return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.91 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const out = await client.rerank({ query: '香澄 星星', documents: ['doc-a'] });
    expect(calls.length).toBe(2);
    expect(calls[1]?.['instruction']).toBeUndefined();
    expect(String(calls[1]?.['query'])).toMatch(/^Instruct:/);
    expect(out.results[0]?.score).toBeCloseTo(0.91, 4);
  });

  it('retrieves facet-separated sections with hybrid RRF, rerank, context expansion, and staged prompt wiring', async () => {
    const index = new Sq8VectorIndex(2);
    index.add(
      {
        id: 'canon-1',
        text: '[band:MyGO!!!!!] [loc:RiNG] 高松灯在雨夜犹豫着写词。',
        metadata: {
          sourceKind: 'canon_story',
          kind: 'scene',
          scenarioId: 'mygo-01',
          bandIds: [45],
          characterIds: [36],
          location: 'RiNG',
        },
      },
      [1, 0],
    );
    index.add(
      {
        id: 'canon-2',
        text: '[band:MyGO!!!!!] [loc:RiNG] 千早爱音鼓励灯把笔记拿出来。',
        metadata: {
          sourceKind: 'canon_story',
          kind: 'scene',
          scenarioId: 'mygo-01',
          bandIds: [45],
          characterIds: [36, 37],
          location: 'RiNG',
        },
      },
      [0.9, 0.1],
    );
    index.add(
      {
        id: 'dlg-1',
        text: '[band:MyGO!!!!!] 高松灯: ……那个，我们还能一起组乐队吗？',
        metadata: {
          sourceKind: 'dialogue_voice',
          kind: 'dialogue_archive',
          scenarioId: 'archive:36:1',
          bandIds: [45],
          characterIds: [36],
        },
      },
      [0.85, 0.15],
    );
    index.add(
      {
        id: 'lore-1',
        text: '[band:MyGO!!!!!] [lore:persona] 高松灯收集石头和创可贴，把心意写进笔记本。',
        metadata: {
          sourceKind: 'worldview_lore',
          kind: 'persona',
          scenarioId: 'persona:高松灯',
          bandIds: [45],
          characterIds: [36],
        },
      },
      [0.8, 0.2],
    );
    index.add(
      {
        id: 'dir-1',
        text: '[band:MyGO!!!!!] [directing] 灯:m=nnf03,e=default | 爱音:m=nnf02,e=smile01',
        metadata: {
          sourceKind: 'directing_precedent',
          kind: 'directing',
          scenarioId: 'mygo-01',
          bandIds: [45],
          characterIds: [36, 37],
        },
      },
      [0.7, 0.3],
    );

    const embedder = new EmbeddingClient({
      baseUrl: 'http://embed.local/v1',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(
          JSON.stringify({ data: body.input.map((_, i) => ({ index: i, embedding: [1, 0] })) }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const reranker = new RerankClient({
      baseUrl: 'http://rerank.local/v1',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { documents: string[] };
        return new Response(
          JSON.stringify({
            results: body.documents.map((d, i) => ({
              index: i,
              relevance_score: d.includes('收集石头') ? 0.95 : d.includes('还能一起') ? 0.9 : 0.7,
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const retriever = new BandoriRagRetriever({
      index,
      embeddingClient: embedder,
      rerankClient: reranker,
    });
    const res = await retriever.retrieve({
      prompt: '高松灯在 RiNG 写词，爱音陪她练习',
      stage: 'dialogue',
      characterIds: [36, 37],
      bandIds: [45],
    });
    expect(res.mode).toBe('hybrid');
    expect(res.rerankMode).toBe('reranked');
    expect(res.sections.dialogueVoice.length).toBeGreaterThan(0);
    expect(res.sections.worldviewLore.length).toBeGreaterThan(0);
    expect(res.sections.canonPlot.length).toBeGreaterThan(0);
    expect(formatRagSectionsForPrompt(res.sections)).toContain('Official Dialogue Voice');

    const stories = retriever.listStories({ sourceKind: 'worldview_lore' });
    expect(stories.some((s) => s.scenarioId === 'persona:高松灯')).toBe(true);

    // Verify staged writer receives both personas & retriever exemplars
    const personas = loadDefaultPersonas();
    const seenPrompts: string[] = [];
    const llm = createMockLlmClient((ctx) => {
      seenPrompts.push(ctx.request.messages.map((m) => m.content).join('\n'));
      return JSON.stringify(
        ctx.request.stage === 'plan' ? plannerOutlineFixture() : scriptDraftFixture(),
      );
    });
    await generateStagedStory({
      prompt: '高松灯和千早爱音在 RiNG 练习',
      llm,
      catalog: minimalCatalog(),
      personas,
      ragRetriever: retriever,
      bandIds: [45],
    });
    const scriptPrompt = seenPrompts[1] ?? '';
    expect(scriptPrompt).toContain('Character Persona Sheets');
    expect(scriptPrompt).toContain('Official corpus exemplars');
  });
});
