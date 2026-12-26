/**
 * LLM transport client — OpenAI-compatible `/chat/completions` plus a Gemini
 * `:generateContent` fallback, with per-stage model chains, retry/backoff,
 * abort propagation, `jsonMode: 'auto'` and truncated-JSON salvage.
 *
 * Zero external SDKs: a single injectable `fetch` (plus an injectable `sleep`
 * and an optional scripted `mock`) keeps the whole module hermetic in tests.
 */
import {
  AI_MAX_TOKENS_MAX,
  type AiConfig,
  type StageModelOverride,
} from '../../common/configSchema.js';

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
  /** Per-stage primary model override (string or `{ model, fallbackModels, temperature, maxTokens, extraBody, reasoningEffort }`, plus `'*'` wildcard). */
  stageModels?: Readonly<Record<string, StageModelOverride>>;
  /** Extra HTTP headers. */
  headers?: Readonly<Record<string, string>>;
  /** Global OpenAI extra root fields (merged below `modelExtraBody` and stage `extraBody`). */
  extraBody?: Readonly<Record<string, unknown>>;
  /** Per-model OpenAI extra root fields (merged below stage `extraBody`). */
  modelExtraBody?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Global reasoning effort tier (`''` deletes `reasoning_effort`). */
  reasoningEffort?: string;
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
  /** Request-level extra fields merged after global/model/stage `extraBody`. */
  extraBody?: Readonly<Record<string, unknown>>;
  /** Explicit request reasoning effort (highest priority; `''` omits the field). */
  reasoningEffort?: string;
  /** Explicit Gemini `generationConfig.thinkingConfig` object. */
  thinkingConfig?: Readonly<Record<string, unknown>>;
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

function topLevelSpans(segment: string, baseOffset: number): Array<{ start: number; end: number }> {
  const openStack: Array<{ pos: number; expected: string }> = [];
  const intervals: Array<{ start: number; end: number }> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment.charAt(i);
    if (inString) {
      // Raw unescaped newlines cannot appear inside JSON strings; reset for prose lines.
      if (ch === '\n') {
        inString = false;
        escaped = false;
      } else if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') openStack.push({ pos: i, expected: '}' });
    else if (ch === '[') openStack.push({ pos: i, expected: ']' });
    else if (ch === '}' || ch === ']') {
      const top = openStack[openStack.length - 1];
      if (top !== undefined && top.expected === ch) {
        openStack.pop();
        intervals.push({ start: top.pos, end: i + 1 });
      }
    }
  }
  for (const open of openStack) {
    intervals.push({ start: open.pos, end: segment.length });
  }
  // Keep only intervals not strictly contained inside another interval: nested
  // `{...}` / `[...]` children can never hijack an outer JSON object/array.
  const roots = intervals.filter(
    (iv) =>
      !intervals.some(
        (other) =>
          other !== iv &&
          other.start <= iv.start &&
          other.end >= iv.end &&
          (other.start < iv.start || other.end > iv.end),
      ),
  );
  return roots.map((iv) => ({ start: baseOffset + iv.start, end: baseOffset + iv.end }));
}

/**
 * Extract a JSON object/array payload. Prefers the LAST parseable TOP-LEVEL
 * candidate (models often emit illustrative `{...}` examples before the real
 * answer); falls back to the latest top-level span for truncation salvage.
 */
export function extractJsonPayload(text: string): string {
  const candidates: Array<{ start: number; candidate: string }> = [];
  for (const match of text.matchAll(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi)) {
    const body = (match[1] ?? '').trim();
    if (body === '') continue;
    const index = match.index ?? 0;
    const bodyStart = index + match[0].indexOf(body);
    candidates.push({ start: bodyStart, candidate: body });
  }

  // Split on blank lines so a stray `{` in one prose paragraph cannot swallow
  // a complete JSON object in a later paragraph, while multi-line pretty JSON
  // inside a paragraph stays intact.
  let segmentStart = 0;
  const segments: Array<{ start: number; text: string }> = [];
  for (const match of text.matchAll(/\r?\n[ \t\r]*\r?\n/g)) {
    const idx = match.index ?? 0;
    segments.push({ start: segmentStart, text: text.slice(segmentStart, idx) });
    segmentStart = idx + match[0].length;
  }
  segments.push({ start: segmentStart, text: text.slice(segmentStart) });

  for (const seg of segments) {
    for (const span of topLevelSpans(seg.text, seg.start)) {
      const candidate = text.slice(span.start, span.end).trim();
      if (candidate !== '') candidates.push({ start: span.start, candidate });
    }
  }
  candidates.sort((a, b) => b.start - a.start);

  const seen = new Set<string>();
  for (const item of candidates) {
    if (item.candidate === '' || seen.has(item.candidate)) continue;
    seen.add(item.candidate);
    try {
      const parsed = JSON.parse(item.candidate) as unknown;
      if (parsed !== null && typeof parsed === 'object') return item.candidate;
    } catch {
      // Try the next earlier candidate; latest top-level span is kept as salvage fallback.
    }
  }
  const fallback = candidates.find((c) => c.candidate !== '')?.candidate;
  return fallback ?? text.trim();
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    error instanceof LlmAbortError ||
    (error instanceof Error && (error.name === 'LlmAbortError' || error.name === 'AbortError'))
  );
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

const UNSAFE_EXTRA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Shallow-copy own enumerable keys while dropping prototype-polluting keys. */
function cleanExtraObject(value: unknown): Record<string, unknown> {
  const rec = readRecord(value);
  if (rec === null) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (UNSAFE_EXTRA_KEYS.has(key)) continue;
    out[key] = val;
  }
  return out;
}

function lookupOwnRecord(
  table: Readonly<Record<string, unknown>> | undefined,
  key: string,
): Record<string, unknown> | null {
  if (table === undefined || !Object.hasOwn(table, key)) return null;
  return readRecord((table as Record<string, unknown>)[key]);
}

function sanitizeStageOverride(raw: unknown): {
  model?: string;
  fallbackModels?: readonly string[];
  temperature?: number;
  maxTokens?: number;
  extraBody?: Record<string, unknown>;
  reasoningEffort?: string;
} | null {
  if (typeof raw === 'string') return raw.length > 0 ? { model: raw } : null;
  const rec = readRecord(raw);
  if (rec === null) return null; // functions, arrays, null ignored
  const out: NonNullable<ReturnType<typeof sanitizeStageOverride>> = {};
  if (typeof rec['model'] === 'string' && rec['model'] !== '') out.model = rec['model'];
  if (Array.isArray(rec['fallbackModels'])) {
    const fbs = rec['fallbackModels'].filter((m): m is string => typeof m === 'string' && m !== '');
    if (fbs.length > 0) out.fallbackModels = fbs;
  }
  if (typeof rec['temperature'] === 'number' && Number.isFinite(rec['temperature'])) {
    out.temperature = rec['temperature'];
  }
  if (typeof rec['maxTokens'] === 'number' && Number.isFinite(rec['maxTokens'])) {
    out.maxTokens = rec['maxTokens'];
  }
  if (readRecord(rec['extraBody']) !== null) out.extraBody = cleanExtraObject(rec['extraBody']);
  if (typeof rec['reasoningEffort'] === 'string') out.reasoningEffort = rec['reasoningEffort'];
  return out;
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
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly hasCustomSleep: boolean;
  private readonly mock: LlmMockHandler | undefined;
  private readonly controllers = new Set<AbortController>();
  private readonly abortLinks = new Map<
    AbortController,
    { signal: AbortSignal; handler: () => void }
  >();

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
    this.sleepImpl = deps.sleep ?? defaultSleep;
    this.hasCustomSleep = deps.sleep !== undefined;
    this.mock = deps.mock;
  }

  /** True when a scripted mock or a usable transport is configured. */
  get available(): boolean {
    if (this.mock !== undefined) return true;
    return this.config.baseUrl !== '' && this.config.model !== '';
  }

  private stageOverrideFor(stage?: string): {
    model?: string;
    fallbackModels?: readonly string[];
    temperature?: number;
    maxTokens?: number;
    extraBody?: Record<string, unknown>;
    reasoningEffort?: string;
  } {
    const table = this.config.stageModels;
    if (table === undefined) return {};

    const candidates: string[] = [];
    if (stage !== undefined && stage !== '') {
      candidates.push(stage);
      const noAgent = stage.replace(/^agent-/, '');
      if (noAgent !== stage) candidates.push(noAgent);
      const base = noAgent.replace(/-(?:retry|repair)$/, '');
      if (base !== noAgent && base !== '') candidates.push(base);
    }

    for (const key of [...candidates, '*']) {
      // Own-property lookup only: prototype keys (`constructor`, `__proto__`, etc.) never match.
      if (!Object.hasOwn(table, key)) continue;
      const raw: unknown = (table as Record<string, unknown>)[key];
      const clean = sanitizeStageOverride(raw);
      if (clean !== null) return clean;
    }
    return {};
  }

  /** Model chain for a stage: stage override → primary → `fallbackModels`, de-duplicated. */
  chainFor(stage?: string): string[] {
    const ov = this.stageOverrideFor(stage);
    const raw = [
      ov.model ?? this.config.model,
      ...(ov.fallbackModels ?? []),
      ...(this.config.fallbackModels ?? []),
    ];
    return [
      ...new Set(raw.filter((model): model is string => typeof model === 'string' && model !== '')),
    ];
  }

  /** Abort every in-flight request (graceful shutdown). */
  abortAll(): void {
    for (const controller of [...this.controllers]) {
      controller.abort();
      this.releaseAbort(controller);
    }
  }

  private linkAbort(signal: AbortSignal | undefined): AbortController {
    const controller = new AbortController();
    this.controllers.add(controller);
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else {
        const handler = (): void => controller.abort();
        this.abortLinks.set(controller, { signal, handler });
        signal.addEventListener('abort', handler, { once: true });
      }
    }
    return controller;
  }

  private releaseAbort(controller: AbortController): void {
    const link = this.abortLinks.get(controller);
    if (link !== undefined) {
      link.signal.removeEventListener('abort', link.handler);
      this.abortLinks.delete(controller);
    }
    this.controllers.delete(controller);
  }

  private throwIfAborted(controller: AbortController, signal: AbortSignal | undefined): void {
    if (controller.signal.aborted || signal?.aborted === true) throw new LlmAbortError();
  }

  private async waitBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) {
      await this.sleepImpl(ms);
      return;
    }
    if (signal.aborted) throw new LlmAbortError();
    if (this.hasCustomSleep) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          signal.removeEventListener('abort', onAbort);
          reject(new LlmAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(this.sleepImpl(ms)).then(
          () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          (error: unknown) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(new LlmAbortError());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Complete a chat request through the model chain (mock-aware). */
  async complete(
    request: LlmRequest,
    internalOptions?: { readonly startModelOffset?: number },
  ): Promise<LlmResponse> {
    if (request.signal?.aborted) throw new LlmAbortError();
    const ov = this.stageOverrideFor(request.stage);
    const mergedReqExtra: Record<string, unknown> = {
      ...cleanExtraObject(ov.extraBody),
      ...cleanExtraObject(request.extraBody),
    };
    const effectiveRequest: LlmRequest = {
      ...request,
      ...(Object.keys(mergedReqExtra).length > 0 ? { extraBody: mergedReqExtra } : {}),
      ...(request.reasoningEffort === undefined && ov.reasoningEffort !== undefined
        ? { reasoningEffort: ov.reasoningEffort }
        : {}),
      ...(request.temperature === undefined && ov.temperature !== undefined
        ? { temperature: ov.temperature }
        : {}),
      ...(request.maxTokens === undefined && ov.maxTokens !== undefined
        ? { maxTokens: ov.maxTokens }
        : {}),
    };
    const chain =
      effectiveRequest.models !== undefined && effectiveRequest.models.length > 0
        ? [...effectiveRequest.models]
        : this.chainFor(effectiveRequest.stage);
    const baseModels = chain.length > 0 ? chain : [this.config.model || 'mock-model'];
    const rawOffset = Math.floor(internalOptions?.startModelOffset ?? 0);
    const offset = ((rawOffset % baseModels.length) + baseModels.length) % baseModels.length;
    const models =
      offset === 0 ? baseModels : [...baseModels.slice(offset), ...baseModels.slice(0, offset)];

    if (this.mock !== undefined) {
      return this.completeWithMock(models, effectiveRequest);
    }

    if (this.config.baseUrl === '') {
      throw new LlmConfigError(
        'No LLM baseUrl configured (set BANDORI_LLM_BASE_URL or inject a mock)',
      );
    }

    let attempts = 0;
    let lastError: unknown = null;
    for (const model of models) {
      if (effectiveRequest.signal?.aborted) throw new LlmAbortError();
      let jsonMode = this.jsonModeFor(effectiveRequest);
      for (let attempt = 0; attempt <= this.config.maxRetries; attempt += 1) {
        if (effectiveRequest.signal?.aborted) throw new LlmAbortError();
        attempts += 1;
        try {
          const response = await this.callOnce(model, effectiveRequest, jsonMode);
          return { ...response, attempts };
        } catch (error) {
          lastError = error;
          if (error instanceof LlmAbortError || effectiveRequest.signal?.aborted) {
            throw new LlmAbortError();
          }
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
          await this.waitBeforeRetry(
            this.config.retryBaseMs * 2 ** attempt,
            effectiveRequest.signal,
          );
        }
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError('All LLM models failed');
  }

  /**
   * Complete and parse a JSON payload.
   *
   * Rejects `finishReason: 'length' | 'MAX_TOKENS'` responses so truncated
   * scripts cannot silently lose tail beats via bracket salvage. On truncation
   * or JSON parse failure, retries once with `maxTokens * 1.5` (capped at
   * `AI_MAX_TOKENS_MAX`) starting from the NEXT model in the chain (wrapping
   * deterministically when the chain is exhausted).
   */
  async completeJson<T = unknown>(
    request: LlmRequest,
  ): Promise<{ data: T; response: LlmResponse }> {
    const req: LlmRequest = { ...request, json: request.json ?? true };
    const baseMaxTokens =
      req.maxTokens ?? this.stageOverrideFor(req.stage).maxTokens ?? this.config.maxTokens;
    const retryMaxTokens = Math.min(AI_MAX_TOKENS_MAX, Math.round(baseMaxTokens * 1.5));
    const chain =
      req.models !== undefined && req.models.length > 0
        ? [...req.models]
        : this.chainFor(req.stage);

    let lastError: unknown;
    let lastResponseModel: string | undefined;
    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      const tryReq: LlmRequest = tryIndex === 0 ? req : { ...req, maxTokens: retryMaxTokens };
      let startModelOffset: number | undefined;
      if (tryIndex === 1 && chain.length > 0) {
        const usedIdx = lastResponseModel !== undefined ? chain.indexOf(lastResponseModel) : -1;
        startModelOffset = usedIdx >= 0 ? (usedIdx + 1) % chain.length : 1 % chain.length;
      }
      const response = await this.complete(
        tryReq,
        startModelOffset === undefined ? undefined : { startModelOffset },
      );
      lastResponseModel = response.model;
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
    if (request.signal?.aborted) throw new LlmAbortError();
    const mock = this.mock as LlmMockHandler;
    const model = models[0] ?? 'mock-model';
    const content = await mock({ model, attempt: 1, request });
    if (request.signal?.aborted) throw new LlmAbortError();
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

      let bodyText: string;
      try {
        const response = await fetchImpl(url, { ...init, signal: controller.signal });
        const text = await response.text();
        if (!response.ok) throw new LlmHttpError(response.status, text);
        bodyText = text;
      } catch (error) {
        if (error instanceof LlmHttpError) throw error;
        if (request.signal?.aborted === true) throw new LlmAbortError();
        if (timedOut) {
          throw new LlmTransportError(`LLM request timed out after ${this.config.timeoutMs}ms`);
        }
        if (controller.signal.aborted) throw new LlmAbortError();
        throw new LlmTransportError(
          `LLM transport failure: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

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
    // Merge extra fields at the root FIRST (global < modelExtraBody < stage/request extraBody),
    // then write protected core fields so `extraBody` can never hijack `model`/`messages`.
    const mergedExtra: Record<string, unknown> = {
      ...cleanExtraObject(this.config.extraBody),
      ...cleanExtraObject(lookupOwnRecord(this.config.modelExtraBody, model)),
      ...cleanExtraObject(request.extraBody),
    };
    const body: Record<string, unknown> = {
      ...mergedExtra,
      model,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      temperature: request.temperature ?? this.config.temperature,
      max_tokens: request.maxTokens ?? this.config.maxTokens,
      stream: false,
    };

    // `reasoning_effort` priority: explicit request/stage > merged extraBody > global config;
    // an empty string deletes the field entirely.
    const extraEffort = mergedExtra['reasoning_effort'];
    const chosenEffort =
      request.reasoningEffort ??
      (typeof extraEffort === 'string' ? extraEffort : undefined) ??
      this.config.reasoningEffort;
    if (chosenEffort !== undefined) {
      if (chosenEffort.trim() === '') delete body['reasoning_effort'];
      else body['reasoning_effort'] = chosenEffort;
    } else if (extraEffort !== undefined) {
      delete body['reasoning_effort'];
    }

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

    // Gemini only accepts generationConfig/thinkingConfig style fields — merge
    // `extraBody.generationConfig` and `extraBody.thinkingConfig` there instead of
    // emitting OpenAI-only root fields (which would trigger HTTP 400).
    const mergedExtra: Record<string, unknown> = {
      ...cleanExtraObject(this.config.extraBody),
      ...cleanExtraObject(lookupOwnRecord(this.config.modelExtraBody, model)),
      ...cleanExtraObject(request.extraBody),
    };
    const extraGenCfg = cleanExtraObject(mergedExtra['generationConfig']);
    Object.assign(generationConfig, extraGenCfg);
    if (jsonMode) generationConfig['responseMimeType'] = 'application/json';

    const baseTc = cleanExtraObject(generationConfig['thinkingConfig']);
    const overrideTc = cleanExtraObject(request.thinkingConfig ?? mergedExtra['thinkingConfig']);
    const mergedTc: Record<string, unknown> = { ...baseTc, ...overrideTc };

    // Map `reasoning_effort` onto Gemini `thinkingBudget` when no explicit budget is set.
    const rawEffort =
      request.reasoningEffort ??
      (typeof mergedExtra['reasoning_effort'] === 'string'
        ? (mergedExtra['reasoning_effort'] as string)
        : this.config.reasoningEffort);
    if (typeof rawEffort === 'string' && rawEffort.trim() !== '') {
      const effortKey = rawEffort.trim().toLowerCase();
      const budgets: Record<string, number> = {
        none: 0,
        minimal: 0,
        low: 1024,
        medium: 8192,
        high: 24576,
      };
      if (Object.hasOwn(budgets, effortKey) && mergedTc['thinkingBudget'] === undefined) {
        mergedTc['thinkingBudget'] = budgets[effortKey];
      }
    }
    if (Object.keys(mergedTc).length > 0) generationConfig['thinkingConfig'] = mergedTc;
    else delete generationConfig['thinkingConfig'];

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
      if (record?.['thought'] === true || record?.['type'] === 'thought') return '';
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
      stageModels: ai.stageModels,
      ...(ai.extraBody !== undefined ? { extraBody: ai.extraBody } : {}),
      ...(ai.modelExtraBody !== undefined ? { modelExtraBody: ai.modelExtraBody } : {}),
      ...(ai.reasoningEffort !== undefined ? { reasoningEffort: ai.reasoningEffort } : {}),
    },
    deps,
  );
}

/** Build a mock-only client for tests / dry runs. */
export function createMockLlmClient(mock: LlmMockHandler, config: LlmClientConfig = {}): LlmClient {
  return new LlmClient(config, { mock, sleep: async () => undefined });
}
