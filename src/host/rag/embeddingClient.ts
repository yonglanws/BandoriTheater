/**
 * Configurable OpenAI-compatible `/embeddings` client for BandoriTheater RAG
 * (defaults to `qwen3-embedding-8b`).
 *
 * - Auto-applies `BANDORI_EMBED_QUERY_INSTRUCT` for Qwen3-Embedding queries only
 *   (documents are embedded raw).
 * - L2-normalizes vectors, batches requests, retries transient errors, caches
 *   recent query embeddings in an LRU map, and trips a cooldown circuit breaker
 *   on fatal 401/403/404 or persistent connection failures so an unconfigured
 *   chat proxy never stalls story generation.
 */
import { parseRetryAfterMs, sleepWithSignal } from './httpRetry.js';
import { l2Normalize } from './vectorIndex.js';

export const BANDORI_EMBED_QUERY_INSTRUCT =
  'Given a BanG Dream! (GBP / MyGO!!!!! / Ave Mujica) story writing prompt or scene query, ' +
  'retrieve relevant official BanG Dream! dialogue scenes, character personas, and band worldview details';

export function isQwen3EmbeddingModel(model: string): boolean {
  return /qwen3.*embed/i.test(model);
}

type EmbeddingErrorKind = 'http' | 'network' | 'timeout' | 'schema';

export class EmbeddingError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly kind: EmbeddingErrorKind;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    opts: {
      status?: number;
      retryable?: boolean;
      kind?: EmbeddingErrorKind;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'EmbeddingError';
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.kind = opts.kind ?? (opts.status !== undefined ? 'http' : 'network');
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface EmbeddingClientOptions {
  readonly enabled?: boolean;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly dimensions?: number;
  readonly queryInstruct?: string;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly retries?: number;
  readonly cooldownMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: {
    warn?: (message: string) => void;
    info?: (message: string) => void;
  };
}

export interface EmbedResult {
  readonly vectors: Float32Array[];
  readonly dims: number;
  readonly usage: { readonly totalTokens: number } | null;
}

export class EmbeddingClient {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly queryInstruct: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly retries: number;
  private readonly cooldownMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: EmbeddingClientOptions['logger'];
  private readonly queryCache = new Map<string, Float32Array>();
  private readonly queryCacheMax = 128;
  private cooldownUntil = 0;

  constructor(options: EmbeddingClientOptions = {}) {
    this.enabled = options.enabled !== false;
    this.baseUrl = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
    this.apiKey = (options.apiKey ?? '').trim();
    this.model = (options.model ?? 'qwen3-embedding-8b').trim() || 'qwen3-embedding-8b';
    this.dimensions =
      options.dimensions !== undefined &&
      Number.isInteger(options.dimensions) &&
      options.dimensions > 0
        ? options.dimensions
        : 0;
    const explicitInstruct = (options.queryInstruct ?? '').trim();
    this.queryInstruct =
      explicitInstruct !== ''
        ? explicitInstruct
        : isQwen3EmbeddingModel(this.model)
          ? BANDORI_EMBED_QUERY_INSTRUCT
          : '';
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 20_000);
    this.batchSize = Math.max(1, Math.min(256, Math.round(options.batchSize ?? 32)));
    this.retries = Math.max(0, Math.min(3, Math.round(options.retries ?? 1)));
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 300_000);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  get configured(): boolean {
    return this.enabled && this.baseUrl !== '' && this.model !== '';
  }

  get available(): boolean {
    return this.configured && Date.now() >= this.cooldownUntil;
  }

  resetCooldown(): void {
    this.cooldownUntil = 0;
  }

  formatInput(text: string, isQuery = false): string {
    const clean = text.trim();
    if (isQuery && this.queryInstruct !== '' && clean !== '' && !/^Instruct:/i.test(clean)) {
      return `Instruct: ${this.queryInstruct}\nQuery: ${clean}`;
    }
    return clean;
  }

  private cacheKey(text: string, isQuery: boolean): string {
    return `${this.model}|${this.dimensions}|${isQuery ? this.queryInstruct : ''}|${text}`;
  }

  private lruGet(key: string): Float32Array | undefined {
    const hit = this.queryCache.get(key);
    if (hit === undefined) return undefined;
    this.queryCache.delete(key);
    this.queryCache.set(key, hit);
    return hit;
  }

  private lruSet(key: string, vec: Float32Array): void {
    if (this.queryCache.has(key)) this.queryCache.delete(key);
    this.queryCache.set(key, vec);
    while (this.queryCache.size > this.queryCacheMax) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest === undefined) break;
      this.queryCache.delete(oldest);
    }
  }

  async embed(
    texts: readonly string[],
    opts: { isQuery?: boolean; signal?: AbortSignal } = {},
  ): Promise<EmbedResult> {
    if (!this.available) {
      throw new EmbeddingError(
        this.configured
          ? 'Embedding client is temporarily in cooldown'
          : 'Embedding client is not configured',
      );
    }
    if (texts.length === 0) return { vectors: [], dims: this.dimensions, usage: null };

    const isQuery = opts.isQuery === true;
    const out: (Float32Array | undefined)[] = new Array(texts.length);
    const missing: { index: number; text: string }[] = [];
    for (let i = 0; i < texts.length; i += 1) {
      const formatted = this.formatInput(texts[i] ?? '', isQuery);
      if (isQuery) {
        const hit = this.lruGet(this.cacheKey(formatted, true));
        if (hit !== undefined) {
          out[i] = hit;
          continue;
        }
      }
      missing.push({ index: i, text: formatted });
    }

    let dims = this.dimensions;
    let totalTokens = 0;
    for (let start = 0; start < missing.length; start += this.batchSize) {
      const slice = missing.slice(start, start + this.batchSize);
      const batchTexts = slice.map((item) => (item.text === '' ? ' ' : item.text));
      const res = await this.postWithRetry(batchTexts, opts.signal);
      if (res.totalTokens > 0) totalTokens += res.totalTokens;
      for (let j = 0; j < slice.length; j += 1) {
        const raw = res.vectors[j];
        const target = slice[j];
        if (raw === undefined || target === undefined) {
          throw new EmbeddingError('Embedding response returned fewer vectors than requested');
        }
        const vec = l2Normalize(raw) ?? raw;
        if (dims === 0) dims = vec.length;
        out[target.index] = vec;
        if (isQuery) this.lruSet(this.cacheKey(target.text, true), vec);
      }
    }

    const vectors = out.map((vec) => vec ?? new Float32Array(Math.max(1, dims)));
    if (dims === 0 && vectors[0] !== undefined) dims = vectors[0].length;
    return {
      vectors,
      dims,
      usage: totalTokens > 0 ? { totalTokens } : null,
    };
  }

  private async postWithRetry(
    inputs: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ vectors: Float32Array[]; totalTokens: number }> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        return await this.postOnce(inputs, signal);
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw signal.reason ?? error;
        const retryable = error instanceof EmbeddingError && error.retryable;
        if (!retryable || attempt === this.retries) {
          if (
            this.cooldownMs > 0 &&
            error instanceof EmbeddingError &&
            error.kind !== 'schema' &&
            error.kind !== 'timeout' &&
            (error.status === 401 ||
              error.status === 403 ||
              error.status === 404 ||
              (error.status === undefined && error.kind === 'network'))
          ) {
            this.cooldownUntil = Date.now() + this.cooldownMs;
          }
          throw error;
        }
        this.logger?.warn?.(
          `[rag/embed] attempt ${attempt + 1} failed (${error instanceof Error ? error.message : String(error)}); retrying`,
        );
        const backoff =
          error instanceof EmbeddingError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : 300 * 2 ** attempt;
        await sleepWithSignal(backoff, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new EmbeddingError(String(lastError));
  }

  private async postOnce(
    inputs: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ vectors: Float32Array[]; totalTokens: number }> {
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort(signal?.reason ?? new Error('aborted'));
    };
    if (signal !== undefined) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new EmbeddingError(`Embedding timed out after ${Math.round(this.timeoutMs / 1000)}s`, {
          retryable: true,
          kind: 'timeout',
        }),
      );
    }, this.timeoutMs);

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.apiKey !== '') headers['authorization'] = `Bearer ${this.apiKey}`;

    const payload: Record<string, unknown> = {
      model: this.model,
      input: inputs,
      encoding_format: 'float',
    };
    if (this.dimensions > 0) payload['dimensions'] = this.dimensions;

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        throw new EmbeddingError(`Embedding HTTP ${response.status}: ${rawText.slice(0, 200)}`, {
          status: response.status,
          retryable,
          kind: 'http',
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
      }

      const schemaError = (message: string): EmbeddingError =>
        new EmbeddingError(message, {
          status: response.status,
          retryable: false,
          kind: 'schema',
        });
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        throw schemaError('Embedding response body is not valid JSON');
      }
      if (typeof rawJson !== 'object' || rawJson === null) {
        throw schemaError('Embedding response is not a JSON object');
      }
      const parsed = rawJson as {
        data?: { index?: unknown; embedding?: unknown }[];
        usage?: { total_tokens?: unknown };
      };
      if (!Array.isArray(parsed.data) || parsed.data.length !== inputs.length) {
        throw schemaError(
          `Embedding response must return ${inputs.length} vectors (received ${Array.isArray(parsed.data) ? parsed.data.length : 'non-array'})`,
        );
      }
      const rows = parsed.data;
      const vectors: (Float32Array | undefined)[] = new Array(inputs.length);
      const seen = new Set<number>();
      let uniformLength = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (typeof row !== 'object' || row === null || !Array.isArray(row.embedding)) {
          throw schemaError(`Embedding row ${i} is missing an embedding array`);
        }
        const rawIdx = row.index === undefined ? i : row.index;
        if (
          typeof rawIdx !== 'number' ||
          !Number.isInteger(rawIdx) ||
          rawIdx < 0 ||
          rawIdx >= inputs.length ||
          seen.has(rawIdx)
        ) {
          throw schemaError(`Embedding row ${i} has an invalid or duplicate index`);
        }
        const raw = row.embedding as unknown[];
        if (raw.length === 0 || !raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          throw schemaError(`Embedding vector ${rawIdx} is empty or contains non-finite values`);
        }
        if (uniformLength === 0) uniformLength = raw.length;
        if (raw.length !== uniformLength) {
          throw schemaError('Embedding vectors have inconsistent lengths');
        }
        if (this.dimensions > 0 && raw.length !== this.dimensions) {
          throw schemaError(
            `Embedding vector dimension mismatch: expected ${this.dimensions}, received ${raw.length}`,
          );
        }
        const normalized = l2Normalize(Float32Array.from(raw));
        if (normalized === null || !normalized.every((v) => Number.isFinite(v))) {
          throw schemaError(`Embedding vector ${rawIdx} has zero or non-finite norm`);
        }
        seen.add(rawIdx);
        vectors[rawIdx] = normalized;
      }
      const resolved: Float32Array[] = [];
      for (let i = 0; i < inputs.length; i += 1) {
        const vec = vectors[i];
        if (vec === undefined) throw schemaError(`Embedding response missing vector at index ${i}`);
        resolved.push(vec);
      }
      return {
        vectors: resolved,
        totalTokens: typeof parsed.usage?.total_tokens === 'number' ? parsed.usage.total_tokens : 0,
      };
    } catch (error) {
      if (error instanceof EmbeddingError) throw error;
      if (signal?.aborted) throw signal.reason ?? error;
      if (controller.signal.aborted) {
        if (timedOut) {
          throw new EmbeddingError(
            `Embedding timed out after ${Math.round(this.timeoutMs / 1000)}s`,
            {
              retryable: true,
              kind: 'timeout',
            },
          );
        }
        throw new EmbeddingError('Embedding request aborted', {
          retryable: false,
          kind: 'timeout',
        });
      }
      throw new EmbeddingError(
        `Embedding connection failed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true, kind: 'network' },
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }
}
