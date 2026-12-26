/**
 * Configurable cross-encoder `/rerank` client for BandoriTheater RAG
 * (defaults to `bge-reranker-v2-m3`).
 *
 * - Supports `results`, `data`, and `output.results` response envelopes.
 * - Calibrates raw logits via logistic sigmoid when values fall outside [0, 1].
 * - Retries once on HTTP 400/422 with inline `Instruct: ...\nQuery: ...`.
 * - Validates complete, in-bounds, unique result indices for the requested top_n.
 * - Trips a cooldown circuit breaker on fatal auth/404 or persistent network errors.
 */
import { parseRetryAfterMs, sleepWithSignal } from './httpRetry.js';

export const BANDORI_RERANK_INSTRUCTION =
  'Given a BanG Dream! story writing prompt, judge how relevant each official BanG Dream! ' +
  'dialogue, character persona, or band lore passage is for canon plot continuity, voice fidelity, and relationships.';

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

type RerankErrorKind = 'http' | 'network' | 'timeout' | 'schema';

export class RerankError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly kind: RerankErrorKind;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    opts: {
      status?: number;
      retryable?: boolean;
      kind?: RerankErrorKind;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'RerankError';
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.kind = opts.kind ?? (opts.status !== undefined ? 'http' : 'network');
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface RerankResultRow {
  readonly index: number;
  readonly rawScore: number;
  readonly score: number;
}

/**
 * Calibrate raw reranker scores to `[0, 1]`.
 * Probabilities already in `[0, 1]` are clamped; out-of-range logits pass through sigmoid.
 */
export function calibrateRerankScores(
  rows: readonly { readonly index: number; readonly rawScore: number }[],
): RerankResultRow[] {
  if (rows.length === 0) return [];
  const hasRawLogit = rows.some(
    (row) => Number.isFinite(row.rawScore) && (row.rawScore < 0 || row.rawScore > 1),
  );
  return rows.map((row) => {
    if (!Number.isFinite(row.rawScore)) return { ...row, score: 0 };
    const score = hasRawLogit
      ? 1 / (1 + Math.exp(-clamp(row.rawScore, -40, 40)))
      : clamp(row.rawScore, 0, 1);
    return { ...row, score };
  });
}

export function parseRerankResponse(json: unknown): RerankResultRow[] | null {
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as {
    results?: unknown;
    data?: unknown;
    output?: { results?: unknown };
  };
  const list = Array.isArray(obj.results)
    ? obj.results
    : Array.isArray(obj.data)
      ? obj.data
      : Array.isArray(obj.output?.results)
        ? obj.output.results
        : null;
  if (list === null) return null;

  const rows: { index: number; rawScore: number }[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item !== 'object' || item === null) return null;
    const row = item as Record<string, unknown>;
    const index = row['index'] === undefined ? i : row['index'];
    const scoreRaw = row['relevance_score'] ?? row['score'] ?? row['logit'];
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      seen.has(index) ||
      typeof scoreRaw !== 'number' ||
      !Number.isFinite(scoreRaw)
    ) {
      return null;
    }
    seen.add(index);
    rows.push({ index, rawScore: scoreRaw });
  }
  return calibrateRerankScores(rows);
}

export interface RerankClientOptions {
  readonly enabled?: boolean;
  readonly baseUrl?: string;
  readonly endpointPath?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly candidatePool?: number;
  readonly topN?: number;
  readonly instruction?: string;
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly cooldownMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: {
    warn?: (message: string) => void;
    info?: (message: string) => void;
  };
}

export interface RerankOutput {
  readonly results: RerankResultRow[];
  readonly latencyMs: number;
  readonly model: string;
}

export class RerankClient {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly endpointPath: string;
  readonly url: string;
  readonly model: string;
  readonly candidatePool: number;
  readonly topN: number;
  readonly instruction: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly cooldownMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: RerankClientOptions['logger'];
  private cooldownUntil = 0;

  constructor(options: RerankClientOptions = {}) {
    this.enabled = options.enabled !== false;
    this.baseUrl = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
    this.endpointPath = (options.endpointPath ?? '/rerank').trim() || '/rerank';
    this.url =
      this.baseUrl !== '' ? `${this.baseUrl}/${this.endpointPath.replace(/^\/+/, '')}` : '';
    this.apiKey = (options.apiKey ?? '').trim();
    this.model = (options.model ?? 'bge-reranker-v2-m3').trim() || 'bge-reranker-v2-m3';
    this.candidatePool = Math.max(4, Math.min(128, Math.round(options.candidatePool ?? 32)));
    this.topN = Math.max(
      1,
      Math.min(this.candidatePool, Math.round(options.topN ?? this.candidatePool)),
    );
    this.instruction = (options.instruction ?? '').trim() || BANDORI_RERANK_INSTRUCTION;
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 20_000);
    this.retries = Math.max(0, Math.min(3, Math.round(options.retries ?? 1)));
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 300_000);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  get configured(): boolean {
    return this.enabled && this.url !== '' && this.model !== '';
  }

  get available(): boolean {
    return this.configured && Date.now() >= this.cooldownUntil;
  }

  resetCooldown(): void {
    this.cooldownUntil = 0;
  }

  async rerank(input: {
    query: string;
    documents: readonly string[];
    topN?: number;
    signal?: AbortSignal;
  }): Promise<RerankOutput> {
    const startedAt = Date.now();
    if (input.signal?.aborted) {
      throw input.signal.reason ?? new RerankError('Rerank aborted', { kind: 'timeout' });
    }
    if (!this.available) {
      throw new RerankError(
        this.configured
          ? 'Rerank client is temporarily in cooldown'
          : 'Rerank client is not configured',
      );
    }
    const cleanQuery = input.query.trim();
    if (cleanQuery === '' || input.documents.length === 0) {
      return { results: [], latencyMs: Date.now() - startedAt, model: this.model };
    }
    const effectiveTopN = Math.max(
      1,
      Math.min(input.documents.length, Math.round(input.topN ?? this.topN)),
    );
    const payload: Record<string, unknown> = {
      model: this.model,
      query: cleanQuery,
      documents: input.documents,
      top_n: effectiveTopN,
      return_documents: false,
      instruction: this.instruction,
    };

    try {
      const results = await this.postWithRetry(payload, input.signal);
      return { results, latencyMs: Date.now() - startedAt, model: this.model };
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason ?? error;
      if (
        error instanceof RerankError &&
        (error.status === 400 || error.status === 422) &&
        this.instruction !== ''
      ) {
        this.logger?.info?.(
          `[rag/rerank] HTTP ${error.status} with instruction field; retrying with inline Instruct query`,
        );
        const fallbackPayload: Record<string, unknown> = {
          model: this.model,
          query: /^Instruct:/i.test(cleanQuery)
            ? cleanQuery
            : `Instruct: ${this.instruction}\nQuery: ${cleanQuery}`,
          documents: input.documents,
          top_n: effectiveTopN,
          return_documents: false,
        };
        const results = await this.postWithRetry(fallbackPayload, input.signal);
        return { results, latencyMs: Date.now() - startedAt, model: this.model };
      }
      throw error;
    }
  }

  private async postWithRetry(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RerankResultRow[]> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        return await this.postOnce(payload, signal);
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw signal.reason ?? error;
        const retryable = error instanceof RerankError && error.retryable;
        if (!retryable || attempt === this.retries) {
          if (
            this.cooldownMs > 0 &&
            error instanceof RerankError &&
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
          `[rag/rerank] attempt ${attempt + 1} failed (${error instanceof Error ? error.message : String(error)}); retrying`,
        );
        const backoff =
          error instanceof RerankError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : 300 * 2 ** attempt;
        await sleepWithSignal(backoff, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new RerankError(String(lastError));
  }

  private async postOnce(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RerankResultRow[]> {
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort(signal?.reason ?? new Error('aborted'));
    };
    if (signal !== undefined) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(
        new RerankError(`Rerank timed out after ${Math.round(this.timeoutMs / 1000)}s`, {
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

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        throw new RerankError(`Rerank HTTP ${response.status}: ${rawText.slice(0, 200)}`, {
          status: response.status,
          retryable,
          kind: 'http',
          ...(response.status === 429
            ? { retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')) }
            : {}),
        });
      }

      const docCount = Array.isArray(payload['documents']) ? payload['documents'].length : 0;
      const topN = typeof payload['top_n'] === 'number' ? payload['top_n'] : 0;
      const schemaError = (message: string): RerankError =>
        new RerankError(message, {
          status: response.status,
          retryable: false,
          kind: 'schema',
        });

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        throw schemaError('Rerank response body is not valid JSON');
      }
      const parsed = parseRerankResponse(rawJson);
      if (parsed === null) {
        throw schemaError('Rerank response has a malformed results array');
      }
      if (parsed.length !== topN || topN <= 0) {
        throw schemaError(
          `Rerank response coverage mismatch: expected ${topN} rows, received ${parsed.length}`,
        );
      }
      for (const row of parsed) {
        if (row.index >= docCount) {
          throw schemaError(`Rerank index ${row.index} out of bounds for ${docCount} documents`);
        }
      }
      return parsed;
    } catch (error) {
      if (error instanceof RerankError) throw error;
      if (signal?.aborted) throw signal.reason ?? error;
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        if (reason instanceof RerankError) throw reason;
        throw new RerankError('Rerank request aborted', { retryable: true, kind: 'timeout' });
      }
      throw new RerankError(
        `Rerank connection failed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true, kind: 'network' },
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }
}
