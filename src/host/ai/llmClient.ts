/**
 * LLM transport client — OpenAI-compatible `/chat/completions` plus a Gemini
 * `:generateContent` fallback, with per-stage model chains, retry/backoff,
 * abort propagation, `jsonMode: 'auto'` and truncated-JSON salvage.
 *
 * Zero external SDKs: a single injectable `fetch` (plus an injectable `sleep`
 * and an optional scripted `mock`) keeps the whole module hermetic in tests.
 */
import type { AiConfig } from '../../common/configSchema.js';

// ---------------------------------------------------------------------------
// Messages & config
// ---------------------------------------------------------------------------

export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  readonly role: LlmRole;
  readonly content: string;
}

export type LlmProvider = 'auto' | 'openai' | 'gemini';

export interface LlmClientConfig {
  /** OpenAI-compatible root (`http://localhost:11434/v1`) or Gemini root. */
  baseUrl?: string;
  apiKey?: string;
  /** Primary model id. */
  model?: string;
  /** Tried in order when the primary model fails or is unavailable. */
  fallbackModels?: readonly string[];
  provider?: LlmProvider;
  /** Per-request timeout in ms (default 120 000). */
  timeoutMs?: number;
  /** Retry budget per model for 429/5xx/transport errors (default 2). */
  maxRetries?: number;
  /** Exponential backoff base in ms (default 250). */
  retryBaseMs?: number;
  temperature?: number;
  maxTokens?: number;
  /** `'auto'` sends `response_format: json_object` and drops it on 400/422. */
  jsonMode?: 'auto' | 'off';
  /** Per-stage primary model override (`{ plan: 'qwen3:32b', script: '…' }`). */
  stageModels?: Readonly<Record<string, string>>;
  /** Extra HTTP headers. */
  headers?: Readonly<Record<string, string>>;
}

export interface LlmRequest {
  readonly messages: readonly LlmMessage[];
  /** Stage label (`plan` | `script` | `repair` | …) used for routing + mocks. */
  readonly stage?: string;
  temperature?: number;
  maxTokens?: number;
  /** Ask the provider for JSON output. */
  json?: boolean;
  /** Explicit model chain override for this request. */
  models?: readonly string[];
  signal?: AbortSignal;
  /** Stable cache key for provider-side prompt caching. */
  promptCacheKey?: string;
}

export interface LlmUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface LlmResponse {
  readonly content: string;
  readonly model: string;
  readonly provider: 'openai' | 'gemini' | 'mock';
  readonly usage: LlmUsage;
  /** Total HTTP/mock attempts consumed across the model chain. */
  readonly attempts: number;
  readonly jsonMode: boolean;
  /** Provider finish reason (e.g. `'stop'`, `'length'`, `'MAX_TOKENS'`). */
  readonly finishReason?: string;
}

export interface LlmClientDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Scripted mock — bypasses HTTP entirely when provided. */
  mock?: LlmMockHandler;
}

export interface LlmMockContext {
  readonly model: string;
  readonly attempt: number;
  readonly request: LlmRequest;
}

export type LlmMockHandler = (context: LlmMockContext) => string | Promise<string>;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmError';
  }
}

export class LlmConfigError extends LlmError {
  constructor(message: string) {
    super(message);
    this.name = 'LlmConfigError';
  }
}

export class LlmAbortError extends LlmError {
  constructor(message = 'LLM request aborted') {
    super(message);
    this.name = 'LlmAbortError';
  }
}

export class LlmHttpError extends LlmError {
  readonly status: number;
  readonly body: string;
  readonly retryable: boolean;

  constructor(status: number, body: string) {
    super(`LLM HTTP ${status}: ${body.slice(0, 400)}`);
    this.name = 'LlmHttpError';
    this.status = status;
    this.body = body;
    this.retryable = status === 408 || status === 409 || status === 429 || status >= 500;
  }
}

export class LlmTransportError extends LlmError {
  constructor(message: string) {
    super(message);
    this.name = 'LlmTransportError';
  }
}

export class LlmJsonError extends LlmError {
  readonly raw: string;

  constructor(message: string, raw: string) {
    super(message);
    this.name = 'LlmJsonError';
    this.raw = raw;
  }
}

// ---------------------------------------------------------------------------
// JSON extraction + truncated JSON salvage
// ---------------------------------------------------------------------------

/** Strip ```json fences and return the first balanced JSON object/array. */
export function extractJsonPayload(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.search(/[[{]/);
  if (start < 0) return body;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return body.slice(start, i + 1);
    }
  }
  return body.slice(start);
}

/**
 * Best-effort salvage of a truncated JSON payload (stream cut mid-object).
 * Returns the parsed value, or `null` when it cannot be recovered.
 */
export function repairTruncatedJson(text: string): unknown | null {
  const candidate = extractJsonPayload(text);
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    // fall through to the repair pass
  }

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let out = '';
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate.charAt(i);
    out += ch;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) out += '"';
  out = out.replace(/,\s*$/, '');
  while (stack.length > 0) out += stack.pop() as string;
  out = out.replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return null;
  }
}

/** Parse an LLM JSON response, salvaging truncated payloads when possible. */
export function parseJsonResponse<T = unknown>(text: string): T {
  const candidate = extractJsonPayload(text);
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const salvaged = repairTruncatedJson(text);
    if (salvaged !== null) return salvaged as T;
    throw new LlmJsonError('LLM response is not valid JSON', text);
  }
}

// ---------------------------------------------------------------------------
// Provider detection + endpoint helpers
// ---------------------------------------------------------------------------

export function detectProvider(
  baseUrl: string,
  provider: LlmProvider = 'auto',
): 'openai' | 'gemini' {
  if (provider !== 'auto') return provider;
  return /generativelanguage\.googleapis\.com|\bgemini\b/i.test(baseUrl) ? 'gemini' : 'openai';
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export function openAiChatUrl(baseUrl: string): string {
  const root = trimTrailingSlash(baseUrl);
  return root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
}

export function geminiGenerateUrl(baseUrl: string, model: string): string {
  const root = trimTrailingSlash(baseUrl);
  const versioned = /\/v\d+(?:beta)?$/.test(root) ? root : `${root}/v1beta`;
  return `${versioned}/models/${encodeURIComponent(model)}:generateContent`;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_TEMPERATURE = 0.8;
const DEFAULT_MAX_TOKENS = 16_384;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export class LlmClient {
  private readonly config: Required<
    Pick<
      LlmClientConfig,
      | 'baseUrl'
      | 'apiKey'
      | 'model'
      | 'provider'
      | 'timeoutMs'
      | 'maxRetries'
      | 'retryBaseMs'
      | 'temperature'
      | 'maxTokens'
      | 'jsonMode'
    >
  > &
    LlmClientConfig;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly mock: LlmMockHandler | undefined;
  private readonly controllers = new Set<AbortController>();

  constructor(config: LlmClientConfig = {}, deps: LlmClientDeps = {}) {
    this.config = {
      ...config,
      baseUrl: config.baseUrl ?? '',
      apiKey: config.apiKey ?? '',
      model: config.model ?? '',
      fallbackModels: config.fallbackModels ?? [],
      provider: config.provider ?? 'auto',
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryBaseMs: config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      temperature: config.temperature ?? DEFAULT_TEMPERATURE,
      maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
      jsonMode: config.jsonMode ?? 'auto',
    };
    this.fetchImpl = deps.fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.mock = deps.mock;
  }

  /** True when a scripted mock or a usable transport is configured. */
  get available(): boolean {
    if (this.mock !== undefined) return true;
    return this.config.baseUrl !== '' && this.config.model !== '';
  }

  /** Model chain for a stage: primary → `fallbackModels`, de-duplicated. */
  chainFor(stage?: string): string[] {
    const stageModel = stage === undefined ? undefined : this.config.stageModels?.[stage];
    const raw = [stageModel ?? this.config.model, ...(this.config.fallbackModels ?? [])];
    return [
      ...new Set(raw.filter((model): model is string => typeof model === 'string' && model !== '')),
    ];
  }

  /** Abort every in-flight request (graceful shutdown). */
  abortAll(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  private linkAbort(signal: AbortSignal | undefined): AbortController {
    const controller = new AbortController();
    this.controllers.add(controller);
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    return controller;
  }

  private releaseAbort(controller: AbortController): void {
    this.controllers.delete(controller);
  }

  private throwIfAborted(controller: AbortController, signal: AbortSignal | undefined): void {
    if (controller.signal.aborted || signal?.aborted === true) throw new LlmAbortError();
  }

  /** Complete a chat request through the model chain (mock-aware). */
  async complete(request: LlmRequest): Promise<LlmResponse> {
    const chain =
      request.models !== undefined && request.models.length > 0
        ? [...request.models]
        : this.chainFor(request.stage);
    const models = chain.length > 0 ? chain : [this.config.model || 'mock-model'];

    if (this.mock !== undefined) {
      return this.completeWithMock(models, request);
    }

    if (this.config.baseUrl === '') {
      throw new LlmConfigError(
        'No LLM baseUrl configured (set BANDORI_LLM_BASE_URL or inject a mock)',
      );
    }

    let attempts = 0;
    let lastError: unknown = null;
    for (const model of models) {
      let jsonMode = this.jsonModeFor(request);
      for (let attempt = 0; attempt <= this.config.maxRetries; attempt += 1) {
        attempts += 1;
        try {
          const response = await this.callOnce(model, request, jsonMode);
          return { ...response, attempts };
        } catch (error) {
          lastError = error;
          if (error instanceof LlmAbortError) throw error;
          if (error instanceof LlmHttpError) {
            if (error.status === 401 || error.status === 403) throw error;
            if (jsonMode && (error.status === 400 || error.status === 422)) {
              jsonMode = false;
              attempt -= 1;
              continue;
            }
            if (!error.retryable) break;
          } else if (!(error instanceof LlmTransportError)) {
            throw error;
          }
          if (attempt >= this.config.maxRetries) break;
          await this.sleep(this.config.retryBaseMs * 2 ** attempt);
        }
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError('All LLM models failed');
  }

  /**
   * Complete and parse a JSON payload.
   *
   * Rejects `finishReason: 'length' | 'MAX_TOKENS'` responses so truncated
   * scripts cannot silently lose tail beats via bracket salvage, and retries
   * once on `LlmJsonError` before failing.
   */
  async completeJson<T = unknown>(
    request: LlmRequest,
  ): Promise<{ data: T; response: LlmResponse }> {
    const req = { ...request, json: request.json ?? true };
    let lastError: unknown;
    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      const response = await this.complete(req);
      if (response.finishReason === 'length' || response.finishReason === 'MAX_TOKENS') {
        lastError = new LlmJsonError(
          `LLM response truncated (finishReason=${response.finishReason})`,
          response.content.slice(0, 200),
        );
        if (tryIndex === 0 && this.mock === undefined) continue;
        throw lastError;
      }
      try {
        return { data: parseJsonResponse<T>(response.content), response };
      } catch (error) {
        lastError = error;
        if (this.mock !== undefined || tryIndex >= 1) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new LlmJsonError('Invalid JSON response', '');
  }

  private jsonModeFor(request: LlmRequest): boolean {
    if (request.json !== true) return false;
    return this.config.jsonMode !== 'off';
  }

  private async completeWithMock(
    models: readonly string[],
    request: LlmRequest,
  ): Promise<LlmResponse> {
    const mock = this.mock as LlmMockHandler;
    const model = models[0] ?? 'mock-model';
    const content = await mock({ model, attempt: 1, request });
    return {
      content,
      model,
      provider: 'mock',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      attempts: 1,
      jsonMode: this.jsonModeFor(request),
    };
  }

  private async callOnce(
    model: string,
    request: LlmRequest,
    jsonMode: boolean,
  ): Promise<Omit<LlmResponse, 'attempts'>> {
    const provider = detectProvider(this.config.baseUrl, this.config.provider);
    const controller = this.linkAbort(request.signal);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeoutMs);
    try {
      this.throwIfAborted(controller, request.signal);
      const fetchImpl = this.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') {
        throw new LlmConfigError('No fetch implementation available for LLM requests');
      }

      const { url, init } =
        provider === 'gemini'
          ? this.buildGeminiRequest(model, request, jsonMode)
          : this.buildOpenAiRequest(model, request, jsonMode);

      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, signal: controller.signal });
      } catch (error) {
        if (request.signal?.aborted === true) throw new LlmAbortError();
        if (timedOut) {
          throw new LlmTransportError(`LLM request timed out after ${this.config.timeoutMs}ms`);
        }
        if (controller.signal.aborted) throw new LlmAbortError();
        throw new LlmTransportError(`LLM transport failure: ${(error as Error).message}`);
      }

      const bodyText = await response.text();
      if (!response.ok) throw new LlmHttpError(response.status, bodyText);

      let payload: unknown;
      try {
        payload = JSON.parse(bodyText);
      } catch {
        throw new LlmTransportError('LLM response body is not JSON');
      }

      return provider === 'gemini'
        ? parseGeminiResponse(payload, model, jsonMode)
        : parseOpenAiResponse(payload, model, jsonMode);
    } finally {
      clearTimeout(timeout);
      this.releaseAbort(controller);
    }
  }

  private buildOpenAiRequest(
    model: string,
    request: LlmRequest,
    jsonMode: boolean,
  ): { url: string; init: RequestInit } {
    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      temperature: request.temperature ?? this.config.temperature,
      max_tokens: request.maxTokens ?? this.config.maxTokens,
      stream: false,
    };
    if (jsonMode) body['response_format'] = { type: 'json_object' };
    if (request.promptCacheKey !== undefined) body['prompt_cache_key'] = request.promptCacheKey;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey !== '') headers['authorization'] = `Bearer ${this.config.apiKey}`;

    return {
      url: openAiChatUrl(this.config.baseUrl),
      init: { method: 'POST', headers, body: JSON.stringify(body) },
    };
  }

  private buildGeminiRequest(
    model: string,
    request: LlmRequest,
    jsonMode: boolean,
  ): { url: string; init: RequestInit } {
    const systemParts: string[] = [];
    const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
    for (const message of request.messages) {
      if (message.role === 'system') {
        systemParts.push(message.content);
        continue;
      }
      contents.push({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      });
    }
    const generationConfig: Record<string, unknown> = {
      temperature: request.temperature ?? this.config.temperature,
      maxOutputTokens: request.maxTokens ?? this.config.maxTokens,
    };
    if (jsonMode) generationConfig['responseMimeType'] = 'application/json';

    const body: Record<string, unknown> = { contents, generationConfig };
    if (systemParts.length > 0) {
      body['systemInstruction'] = { parts: [{ text: systemParts.join('\n\n') }] };
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey !== '') headers['x-goog-api-key'] = this.config.apiKey;

    return {
      url: geminiGenerateUrl(this.config.baseUrl, model),
      init: { method: 'POST', headers, body: JSON.stringify(body) },
    };
  }
}

// ---------------------------------------------------------------------------
// Response parsers
// ---------------------------------------------------------------------------

function readContentParts(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => {
      if (typeof part === 'string') return part;
      const record = readRecord(part);
      return typeof record?.['text'] === 'string' ? (record['text'] as string) : '';
    })
    .join('');
}

function parseOpenAiResponse(
  payload: unknown,
  model: string,
  jsonMode: boolean,
): Omit<LlmResponse, 'attempts'> {
  const root = readRecord(payload) ?? {};
  const choices = Array.isArray(root['choices']) ? root['choices'] : [];
  const first = readRecord(choices[0]) ?? {};
  const message = readRecord(first['message']) ?? {};
  const content = readContentParts(message['content'] ?? first['text'] ?? '');
  const usage = readRecord(root['usage']) ?? {};
  const promptTokens = readNumber(usage['prompt_tokens']);
  const completionTokens = readNumber(usage['completion_tokens']);
  const finishReason =
    typeof first['finish_reason'] === 'string' ? (first['finish_reason'] as string) : undefined;
  return {
    content,
    model: typeof root['model'] === 'string' ? (root['model'] as string) : model,
    provider: 'openai',
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: readNumber(usage['total_tokens'], promptTokens + completionTokens),
    },
    jsonMode,
    ...(finishReason === undefined ? {} : { finishReason }),
  };
}

function parseGeminiResponse(
  payload: unknown,
  model: string,
  jsonMode: boolean,
): Omit<LlmResponse, 'attempts'> {
  const root = readRecord(payload) ?? {};
  const candidates = Array.isArray(root['candidates']) ? root['candidates'] : [];
  const first = readRecord(candidates[0]) ?? {};
  const content = readRecord(first['content']) ?? {};
  const text = readContentParts(content['parts'] ?? '');
  const usage = readRecord(root['usageMetadata']) ?? {};
  const promptTokens = readNumber(usage['promptTokenCount']);
  const completionTokens = readNumber(usage['candidatesTokenCount']);
  const finishReason =
    typeof first['finishReason'] === 'string' ? (first['finishReason'] as string) : undefined;
  return {
    content: text,
    model,
    provider: 'gemini',
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: readNumber(usage['totalTokenCount'], promptTokens + completionTokens),
    },
    jsonMode,
    ...(finishReason === undefined ? {} : { finishReason }),
  };
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/** Build a client from the `ai` section of the host config. */
export function createLlmClient(ai: AiConfig, deps: LlmClientDeps = {}): LlmClient {
  return new LlmClient(
    {
      baseUrl: ai.baseUrl,
      apiKey: ai.apiKey,
      model: ai.model,
      fallbackModels: ai.fallbackModels,
      maxTokens: ai.maxTokens,
      timeoutMs: ai.timeoutMs,
      maxRetries: ai.maxRetries,
    },
    deps,
  );
}

/** Build a mock-only client for tests / dry runs. */
export function createMockLlmClient(mock: LlmMockHandler, config: LlmClientConfig = {}): LlmClient {
  return new LlmClient(config, { mock, sleep: async () => undefined });
}
