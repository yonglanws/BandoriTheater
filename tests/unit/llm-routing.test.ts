/**
 * Wave 2 P1-8 LLM extraBody / modelExtraBody / reasoningEffort / thinkingConfig
 * routing and `completeJson` truncation/parse retry tests.
 *
 * Uses an injected fake `deps.fetch` (not the `mock` handler) so real HTTP body
 * builders and model-chain rotation are exercised end-to-end.
 */
import { describe, expect, it } from 'vitest';

import { AI_MAX_TOKENS_MAX, AiConfigSchema } from '../../src/common/configSchema.js';
import { LlmClient, createLlmClient } from '../../src/host/ai/llmClient.js';

interface FakeReply {
  content: string;
  finishReason?: string;
}

function makeFakeFetch(handler: (url: string, body: Record<string, unknown>) => FakeReply): {
  fetchImpl: typeof fetch;
  bodies: Array<Record<string, unknown>>;
  urls: string[];
} {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(parsed);
    urls.push(url);
    const out = handler(url, parsed);
    const isGemini = url.includes(':generateContent');
    const payload = isGemini
      ? {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: out.content }] },
              finishReason: out.finishReason ?? 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
        }
      : {
          model: typeof parsed['model'] === 'string' ? parsed['model'] : 'unknown',
          choices: [
            {
              message: { role: 'assistant', content: out.content },
              finish_reason: out.finishReason ?? 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, bodies, urls };
}

const USER_MSGS = [{ role: 'user' as const, content: '你好' }];

describe('P1-8 OpenAI extraBody / modelExtraBody / reasoningEffort', () => {
  it('merges global < modelExtraBody < stage extraBody and protects core model/messages/max_tokens', async () => {
    const fake = makeFakeFetch((_url, body) => ({
      content: JSON.stringify({ ok: true, echoedModel: body['model'] }),
    }));
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'primary-model',
        maxTokens: 1234,
        extraBody: {
          service_tier: 'default',
          global_flag: true,
          model: 'evil-global-model',
          reasoning_effort: 'low',
        },
        modelExtraBody: {
          'primary-model': {
            service_tier: 'priority',
            model_flag: 7,
            messages: 'hijacked-messages',
            max_tokens: 99_999,
          },
        },
        stageModels: {
          script: {
            model: 'primary-model',
            extraBody: { service_tier: 'stage-flex', stage_flag: 'yes' },
            reasoningEffort: 'medium',
          },
        },
      },
      { fetch: fake.fetchImpl },
    );

    const { data } = await client.completeJson<{ ok: boolean; echoedModel: string }>({
      stage: 'script',
      messages: USER_MSGS,
      json: true,
    });

    expect(data).toEqual({ ok: true, echoedModel: 'primary-model' });
    expect(fake.bodies).toHaveLength(1);
    const body = fake.bodies[0]!;
    expect(body['model']).toBe('primary-model');
    expect(body['messages']).toEqual([{ role: 'user', content: '你好' }]);
    expect(body['max_tokens']).toBe(1234);
    expect(body['stream']).toBe(false);
    expect(body['service_tier']).toBe('stage-flex');
    expect(body['model_flag']).toBe(7);
    expect(body['global_flag']).toBe(true);
    expect(body['stage_flag']).toBe('yes');
    expect(body['reasoning_effort']).toBe('medium');
    expect(body['response_format']).toEqual({ type: 'json_object' });
  });

  it('request-level extraBody overrides stage extraBody and strips prototype-polluting keys', async () => {
    const polluted = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"custom_opt":{"a":1}}',
    ) as Record<string, unknown>;
    const fake = makeFakeFetch(() => ({ content: '{"ok":1}' }));
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'm1',
        stageModels: { script: { extraBody: { custom_opt: { b: 2 }, keep_me: 'stage' } } },
      },
      { fetch: fake.fetchImpl },
    );
    await client.complete({
      stage: 'script',
      messages: USER_MSGS,
      extraBody: polluted,
    });
    const body = fake.bodies[0]!;
    expect(Object.hasOwn(body, '__proto__')).toBe(false);
    expect(Object.hasOwn(body, 'constructor')).toBe(false);
    expect(body['custom_opt']).toEqual({ a: 1 });
    expect(body['keep_me']).toBe('stage');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('reasoningEffort priority and empty-string deletion of reasoning_effort', async () => {
    const fake = makeFakeFetch(() => ({ content: 'ok' }));
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'm1',
        extraBody: { reasoning_effort: 'low' },
        reasoningEffort: 'medium',
        stageModels: { hard: { reasoningEffort: 'high' }, off: { reasoningEffort: '' } },
      },
      { fetch: fake.fetchImpl },
    );

    await client.complete({ stage: 'hard', messages: USER_MSGS });
    expect(fake.bodies[0]!['reasoning_effort']).toBe('high');

    await client.complete({ stage: 'hard', messages: USER_MSGS, reasoningEffort: 'minimal' });
    expect(fake.bodies[1]!['reasoning_effort']).toBe('minimal');

    // Stage '' beats merged extraBody.reasoning_effort and global reasoningEffort.
    await client.complete({ stage: 'off', messages: USER_MSGS });
    expect('reasoning_effort' in fake.bodies[2]!).toBe(false);

    // Explicit request '' beats everything.
    await client.complete({ stage: 'hard', messages: USER_MSGS, reasoningEffort: '' });
    expect('reasoning_effort' in fake.bodies[3]!).toBe(false);

    // Plain request falls back to merged extraBody.reasoning_effort ('low' beats global 'medium').
    await client.complete({ messages: USER_MSGS });
    expect(fake.bodies[4]!['reasoning_effort']).toBe('low');
  });

  it('createLlmClient forwards extraBody/modelExtraBody/reasoningEffort from AiConfig', async () => {
    const ai = AiConfigSchema.parse({
      baseUrl: 'https://api.example.test/v1',
      model: 'cfg-model',
      reasoningEffort: 'high',
      extraBody: { top_p: 0.9 },
      modelExtraBody: { 'cfg-model': { seed: 42 } },
    });
    expect('extraBody' in AiConfigSchema.parse({})).toBe(false);
    expect('modelExtraBody' in AiConfigSchema.parse({})).toBe(false);

    const fake = makeFakeFetch(() => ({ content: 'done' }));
    const client = createLlmClient(ai, { fetch: fake.fetchImpl });
    await client.complete({ messages: USER_MSGS });
    const body = fake.bodies[0]!;
    expect(body['top_p']).toBe(0.9);
    expect(body['seed']).toBe(42);
    expect(body['reasoning_effort']).toBe('high');
  });
});

describe('P1-8 stageModels prototype safety and suffix normalization', () => {
  it('ignores prototype keys (`constructor` stage or inherited stageModels entries)', async () => {
    const fake = makeFakeFetch(() => ({ content: 'ok' }));
    const inheritedTable = Object.create({ script: 'inherited-should-not-match' }) as Record<
      string,
      string
    >;
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'safe-default-model',
        stageModels: inheritedTable,
      },
      { fetch: fake.fetchImpl },
    );

    await client.complete({ stage: 'constructor', messages: USER_MSGS });
    expect(fake.bodies[0]!['model']).toBe('safe-default-model');

    await client.complete({ stage: '__proto__', messages: USER_MSGS });
    expect(fake.bodies[1]!['model']).toBe('safe-default-model');

    await client.complete({ stage: 'script', messages: USER_MSGS });
    expect(fake.bodies[2]!['model']).toBe('safe-default-model');
  });

  it('normalizes `-retry`/`-repair` suffixes and `agent-` prefix for stage model lookup', async () => {
    const fake = makeFakeFetch(() => ({ content: 'ok' }));
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'default-model',
        stageModels: {
          storyboard: 'storyboard-model',
          plan: { model: 'plan-model' },
        },
      },
      { fetch: fake.fetchImpl },
    );

    await client.complete({ stage: 'storyboard-repair', messages: USER_MSGS });
    expect(fake.bodies[0]!['model']).toBe('storyboard-model');

    await client.complete({ stage: 'storyboard-retry', messages: USER_MSGS });
    expect(fake.bodies[1]!['model']).toBe('storyboard-model');

    await client.complete({ stage: 'agent-plan', messages: USER_MSGS });
    expect(fake.bodies[2]!['model']).toBe('plan-model');
  });
});

describe('P1-8 completeJson retry budget and model rotation', () => {
  it('retries finish_reason="length" with maxTokens*1.5 on the next model in the chain', async () => {
    const fake = makeFakeFetch((_url, body) =>
      body['model'] === 'model-a'
        ? { content: '{"ok":', finishReason: 'length' }
        : { content: '{"ok":true,"via":"model-b"}', finishReason: 'stop' },
    );
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'model-a',
        fallbackModels: ['model-b', 'model-c'],
        maxTokens: 4000,
      },
      { fetch: fake.fetchImpl },
    );

    const { data, response } = await client.completeJson<{ ok: boolean; via: string }>({
      messages: USER_MSGS,
    });
    expect(data).toEqual({ ok: true, via: 'model-b' });
    expect(response.model).toBe('model-b');
    expect(fake.bodies).toHaveLength(2);
    expect(fake.bodies[0]!['model']).toBe('model-a');
    expect(fake.bodies[0]!['max_tokens']).toBe(4000);
    expect(fake.bodies[1]!['model']).toBe('model-b');
    expect(fake.bodies[1]!['max_tokens']).toBe(6000);
  });

  it('caps retry maxTokens at AI_MAX_TOKENS_MAX and retries JSON parse failures on next model', async () => {
    const fake = makeFakeFetch((_url, body) =>
      body['model'] === 'model-a'
        ? { content: '{"recovered": truX}', finishReason: 'stop' }
        : { content: '{"recovered":true}', finishReason: 'stop' },
    );
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'model-a',
        fallbackModels: ['model-b'],
        maxTokens: 60_000,
      },
      { fetch: fake.fetchImpl },
    );

    const { data } = await client.completeJson<{ recovered: boolean }>({
      messages: USER_MSGS,
      maxTokens: 60_000,
    });
    expect(data).toEqual({ recovered: true });
    expect(fake.bodies).toHaveLength(2);
    expect(fake.bodies[1]!['model']).toBe('model-b');
    expect(fake.bodies[1]!['max_tokens']).toBe(AI_MAX_TOKENS_MAX);
    expect(fake.bodies[1]!['max_tokens']).toBe(65_536);
  });

  it('wraps deterministically on single-model chain when retrying truncation', async () => {
    let call = 0;
    const fake = makeFakeFetch(() => {
      call += 1;
      return call === 1
        ? { content: '{"cut":', finishReason: 'length' }
        : { content: '{"wrapped":true}', finishReason: 'stop' };
    });
    const client = new LlmClient(
      {
        baseUrl: 'https://api.example.test/v1',
        model: 'only-model',
        fallbackModels: [],
        maxTokens: 2000,
      },
      { fetch: fake.fetchImpl },
    );

    const { data } = await client.completeJson<{ wrapped: boolean }>({ messages: USER_MSGS });
    expect(data.wrapped).toBe(true);
    expect(fake.bodies[0]!['model']).toBe('only-model');
    expect(fake.bodies[1]!['model']).toBe('only-model');
    expect(fake.bodies[1]!['max_tokens']).toBe(3000);
  });
});

describe('P1-8 Gemini generationConfig / thinkingConfig merge', () => {
  it('merges extraBody.generationConfig and thinkingConfig into generationConfig without illegal root keys', async () => {
    const fake = makeFakeFetch(() => ({ content: '{"gem":"ok"}' }));
    const client = new LlmClient(
      {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        provider: 'gemini',
        model: 'gemini-test',
        maxTokens: 8192,
        extraBody: {
          generationConfig: { topK: 40, candidateCount: 1 },
          reasoning_effort: 'high',
          top_p: 0.95,
          service_tier: 'should-not-leak-to-gemini-root',
        },
        stageModels: {
          plan: {
            extraBody: { thinkingConfig: { thinkingBudget: 4096, includeThoughts: true } },
          },
        },
      },
      { fetch: fake.fetchImpl },
    );

    const { data } = await client.completeJson<{ gem: string }>({
      stage: 'plan',
      messages: USER_MSGS,
      json: true,
    });
    expect(data).toEqual({ gem: 'ok' });
    expect(fake.bodies).toHaveLength(1);

    const body = fake.bodies[0]!;
    expect(Array.isArray(body['contents'])).toBe(true);
    expect(body['systemInstruction']).toBeUndefined();
    // OpenAI-only root extras are NOT emitted on Gemini bodies.
    expect('model' in body).toBe(false);
    expect('max_tokens' in body).toBe(false);
    expect('top_p' in body).toBe(false);
    expect('service_tier' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);

    const genCfg = body['generationConfig'] as Record<string, unknown>;
    expect(genCfg['topK']).toBe(40);
    expect(genCfg['responseMimeType']).toBe('application/json');
    expect(genCfg['maxOutputTokens']).toBe(8192);
    const tc = genCfg['thinkingConfig'] as Record<string, unknown>;
    expect(tc).toBeDefined();
    expect(tc['thinkingBudget']).toBe(4096);
    expect(tc['includeThoughts']).toBe(true);
  });

  it('maps stage reasoningEffort onto thinkingBudget when thinkingBudget is not explicit', async () => {
    const fake = makeFakeFetch(() => ({ content: 'hello' }));
    const client = new LlmClient(
      {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        provider: 'gemini',
        model: 'gemini-test',
        stageModels: { quick: { reasoningEffort: 'low' } },
      },
      { fetch: fake.fetchImpl },
    );

    await client.complete({ stage: 'quick', messages: USER_MSGS });
    const genCfg = fake.bodies[0]!['generationConfig'] as Record<string, unknown>;
    const tc = genCfg['thinkingConfig'] as Record<string, unknown>;
    expect(tc['thinkingBudget']).toBe(1024);
  });
});
