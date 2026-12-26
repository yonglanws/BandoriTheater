/**
 * Wave 4 optional `P2-7`: `skills/bandori-theater/SKILL.md` ↔ HTTP contract lock.
 *
 * Cross-checks documentation that is explicitly written as API fields/routes against
 * `src/common/apiSchema.ts` Zod schemas (`.shape`, dotted nested paths resolved step by
 * step) and routes registered in `src/host/api/server.ts`. Extraction is scoped to
 * known doc markers / brace blocks so prose terms never produce false failures.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  API_BASE_PATH,
  API_ROUTES,
  ApiErrorSchema,
  DIAGNOSTIC_SEVERITIES,
  DiagnosticSchema,
  ExportAcceptedResponseSchema,
  ExportRequestSchema,
  HealthResponseSchema,
  JOB_STATUSES,
  JobCancelResponseSchema,
  JobStatusSchema,
  StoryGenerateRequestSchema,
  StoryGenerateResponseSchema,
  StoryReviseRequestSchema,
  StoryReviseResponseSchema,
  StoryValidateRequestSchema,
  StoryValidateResponseSchema,
} from '../../src/common/apiSchema.js';
import { AI_PIPELINES, VideoConfigPatchSchema } from '../../src/common/configSchema.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SKILL_TEXT = readFileSync(
  path.join(REPO_ROOT, 'skills', 'bandori-theater', 'SKILL.md'),
  'utf8',
);
const SERVER_SOURCE = readFileSync(path.join(REPO_ROOT, 'src', 'host', 'api', 'server.ts'), 'utf8');
const SKILL_LINES = SKILL_TEXT.split(/\r?\n/);

function findLine(marker: string): string {
  const line = SKILL_LINES.find((l) => l.includes(marker));
  if (line === undefined)
    throw new Error(`SKILL.md line containing ${JSON.stringify(marker)} not found`);
  return line;
}

/** Extract all `{ ... }` top-level blocks on a line (inner `{...}` ellipses flattened first). */
function braceBlocks(line: string): string[] {
  const flat = line.replace(/\{\.\.\.\}/g, 'OBJECT_ELLIPSIS');
  const blocks: string[] = [];
  for (const m of flat.matchAll(/\{([^{}]*)\}/g)) {
    if (m[1] !== undefined) blocks.push(m[1]);
  }
  return blocks;
}

/** Keys inside one brace body: `"key"` / `"key"?` / bare `key` / `key?` before `:` or `,`. */
function keysOfBraceBody(body: string): string[] {
  const unquoted = body.replace(/(["'])([a-zA-Z_][a-zA-Z0-9]*)\1(\??)/g, '$2$3');
  const keys: string[] = [];
  for (const m of unquoted.matchAll(/(?:^|,)\s*([a-zA-Z_][a-zA-Z0-9]*)\??\s*(?=[,:]|$)/g)) {
    if (m[1] !== undefined) keys.push(m[1]);
  }
  return keys;
}

function shapeKeys(schema: unknown): string[] {
  const s = schema as { shape?: Record<string, unknown> };
  if (!s.shape || typeof s.shape !== 'object')
    throw new Error('expected Zod object schema with .shape');
  return Object.keys(s.shape);
}

function assertKeysInSchema(keys: readonly string[], schema: unknown, label: string): void {
  expect(keys.length, `${label} extracted non-empty keys`).toBeGreaterThan(0);
  const allowed = shapeKeys(schema);
  for (const key of keys) {
    expect(allowed, `${label} key '${key}' in schema .shape`).toContain(key);
  }
}

function assertExactShapeKeys(keys: readonly string[], schema: unknown, label: string): void {
  assertKeysInSchema(keys, schema, label);
  const expected = [...shapeKeys(schema)].sort();
  const actual = [...new Set(keys)].sort();
  expect(actual, `${label} documents every schema field`).toEqual(expected);
}

function assertDottedPathsInSchema(paths: readonly string[], rootSchema: unknown): void {
  for (const dotted of paths) {
    let current: unknown = rootSchema;
    const parts = dotted.split('.');
    for (const part of parts) {
      const shape = (current as { shape?: Record<string, unknown> }).shape;
      expect(
        shape,
        `schema segment '${part}' of '${dotted}' has parent object shape`,
      ).toBeDefined();
      expect(Object.keys(shape ?? {}), `field '${dotted}' contains '${part}'`).toContain(part);
      current = shape?.[part];
    }
  }
}

/** Collect real registered routes from `server.ts` (`API_ROUTES.x` or `${API_BASE_PATH}...`). */
function serverRoutes(): { byMethod: Set<string>; paths: Set<string> } {
  const byMethod = new Set<string>();
  const paths = new Set<string>();
  const routeMap = API_ROUTES as Record<string, string>;
  for (const m of SERVER_SOURCE.matchAll(/app\.(get|post|put|patch|delete)\(\s*([^,\n]+)/g)) {
    const method = (m[1] ?? '').toUpperCase();
    const rawArg = (m[2] ?? '').trim();
    let routePath: string | undefined;
    if (rawArg.startsWith('API_ROUTES.')) {
      routePath = routeMap[rawArg.slice('API_ROUTES.'.length).trim()];
    } else if (rawArg.includes('${API_BASE_PATH}')) {
      routePath = rawArg.replace(/\$\{API_BASE_PATH\}/g, API_BASE_PATH).replace(/[`'"]/g, '');
    } else {
      routePath = rawArg.replace(/[`'"]/g, '');
    }
    if (routePath === undefined || routePath === '') continue;
    paths.add(routePath);
    byMethod.add(`${method} ${routePath}`);
  }
  return { byMethod, paths };
}

describe('P2-7 SKILL.md routes exist in src/host/api/server.ts', () => {
  it('every documented `/api/v1/...` route token matches a real registered server route (and method)', () => {
    const { byMethod, paths } = serverRoutes();
    expect(paths.size).toBeGreaterThan(15);

    const docMethods: string[] = [];
    const docBarePaths: string[] = [];
    for (const m of SKILL_TEXT.matchAll(
      /`((?:GET|POST)\s+\/api\/v1\/[A-Za-z0-9/:._-]+|\/api\/v1\/[A-Za-z0-9/:._-]+)`/g,
    )) {
      const token = m[1] ?? '';
      if (token.includes('*')) continue;
      if (/^(GET|POST)\s+/.test(token)) docMethods.push(token);
      else docBarePaths.push(token);
    }

    expect(docMethods.length).toBeGreaterThanOrEqual(10);
    for (const entry of docMethods) {
      expect(byMethod.has(entry), `documented endpoint ${entry} registered in server.ts`).toBe(
        true,
      );
    }
    for (const p of docBarePaths) {
      expect(paths.has(p), `documented path ${p} registered in server.ts`).toBe(true);
    }

    const uniqueDocPaths = [
      ...new Set([...docMethods.map((s) => s.replace(/^(GET|POST)\s+/, '')), ...docBarePaths]),
    ].sort();
    expect(uniqueDocPaths).toEqual(
      [
        '/api/v1/download/:filename',
        '/api/v1/export',
        '/api/v1/health',
        '/api/v1/jobs/:id',
        '/api/v1/jobs/:id/cancel',
        '/api/v1/jobs/:id/events',
        '/api/v1/story/generate',
        '/api/v1/story/import-gbp',
        '/api/v1/story/export-gbp',
        '/api/v1/story/lint',
        '/api/v1/story/revise',
        '/api/v1/story/validate',
      ].sort(),
    );

    // `/health` shorthand mentioned in prose resolves to the documented `/api/v1/health`.
    expect(paths.has(`${API_BASE_PATH}/health`)).toBe(true);
  });
});

describe('P2-7 SKILL.md API field names and enums match src/common/apiSchema.ts .shape', () => {
  it('Health "Real fields" dotted paths all resolve in HealthResponseSchema; negative claims are true', () => {
    const realFieldsLine = findLine('Real fields:');
    const tokens = [...realFieldsLine.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
    expect(tokens.length).toBeGreaterThanOrEqual(14);
    assertDottedPathsInSchema(tokens, HealthResponseSchema);

    const healthShape = (HealthResponseSchema as unknown as { shape: Record<string, unknown> })
      .shape;
    expect('authenticated' in healthShape).toBe(true); // line 16 `health.authenticated` / `authenticated`
    for (const absent of ['cubism2SdkPresent', 'fontPresent', 'rag', 'queue']) {
      expect(absent in healthShape, `SKILL.md says no top-level ${absent}`).toBe(false);
    }
    expect('cacheDir' in (healthShape.assets as { shape: Record<string, unknown> }).shape).toBe(
      true,
    );
  });

  it('story/generate request & response brace blocks and mode/diagnostic enums match schema', () => {
    const genLine = findLine('`POST /api/v1/story/generate`');
    const reqBlocks = braceBlocks(genLine);
    expect(reqBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(reqBlocks[0] ?? ''),
      StoryGenerateRequestSchema,
      'generate req',
    );

    const genResLine = findLine('Returns `200 { story, diagnostics, ragHits }`');
    const resBlocks = braceBlocks(genResLine);
    expect(resBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(resBlocks[0] ?? ''),
      StoryGenerateResponseSchema,
      'generate res',
    );
    expect(AI_PIPELINES).toEqual(['staged', 'agent', 'single']);

    assertDottedPathsInSchema(['severity'], DiagnosticSchema);
    for (const sev of ['ERROR', 'WARN', 'INFO']) {
      expect(DIAGNOSTIC_SEVERITIES as readonly string[]).toContain(sev);
      expect(genResLine).toContain(`"${sev}"`);
    }
    expect(genResLine).toContain('missing_sdk');
  });

  it('story/revise, story/validate, export, jobs, cancel and error blocks match their schemas', () => {
    const reviseBlocks = braceBlocks(findLine('`POST /api/v1/story/revise`'));
    expect(reviseBlocks.length).toBe(2);
    assertExactShapeKeys(
      keysOfBraceBody(reviseBlocks[0] ?? ''),
      StoryReviseRequestSchema,
      'revise req',
    );
    assertExactShapeKeys(
      keysOfBraceBody(reviseBlocks[1] ?? ''),
      StoryReviseResponseSchema,
      'revise res',
    );

    const validateLine = findLine('`POST /api/v1/story/validate`');
    const validateBlocks = braceBlocks(validateLine);
    expect(validateBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(validateBlocks[0] ?? ''),
      StoryValidateRequestSchema,
      'validate req',
    );
    const validateResLine = findLine('Returns `200 { valid, diagnostics, repairedDiagnostics?');
    const validateResBlocks = braceBlocks(validateResLine);
    expect(validateResBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(validateResBlocks[0] ?? ''),
      StoryValidateResponseSchema,
      'validate res',
    );

    const exportBlocks = braceBlocks(findLine('`POST /api/v1/export` with'));
    expect(exportBlocks.length).toBe(1);
    assertExactShapeKeys(keysOfBraceBody(exportBlocks[0] ?? ''), ExportRequestSchema, 'export req');
    // Second block on the export response bullet line (status literal inside braces handled).
    const exportResLine = findLine('Returns `202 { jobId, status:');
    const exportResBlocks = braceBlocks(exportResLine);
    expect(exportResBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(exportResBlocks[0] ?? ''),
      ExportAcceptedResponseSchema,
      'export res',
    );

    // `width` / `height` video patch fields and documented divisibility-by-4 rule.
    const videoShape = (VideoConfigPatchSchema as unknown as { shape: Record<string, unknown> })
      .shape;
    expect('width' in videoShape && 'height' in videoShape).toBe(true);
    expect(SERVER_SOURCE).toContain('video.width must be divisible by 4');
    expect(SERVER_SOURCE).toContain('video.height must be divisible by 4');

    // JobStatus DTO documented inline -> exact schema key set + exact status enum + string error.
    const jobLine = findLine('`GET /api/v1/jobs/:id` ->');
    const jobBlocks = braceBlocks(jobLine);
    expect(jobBlocks.length).toBe(1);
    assertExactShapeKeys(keysOfBraceBody(jobBlocks[0] ?? ''), JobStatusSchema, 'job status dto');
    const statusEnumMatch = /status:\s*((?:"[a-z]+"\|?)+)/.exec(jobBlocks[0] ?? '');
    expect(statusEnumMatch).not.toBeNull();
    const docStatuses = [...(statusEnumMatch?.[1] ?? '').matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
    expect([...new Set(docStatuses)].sort()).toEqual([...JOB_STATUSES].sort());

    const jobShape = (JobStatusSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect('warnings' in jobShape, 'SKILL.md says Poll DTO does not include warnings').toBe(false);
    const errField = jobShape.error as { safeParse: (v: unknown) => { success: boolean } };
    expect(errField.safeParse('boom').success).toBe(true);
    expect(errField.safeParse({ message: 'boom' }).success).toBe(false);

    // Cancel response and API error body.
    const cancelBlocks = braceBlocks(findLine('-> `{ jobId, cancelled, status }`'));
    expect(cancelBlocks.length).toBe(1);
    assertExactShapeKeys(
      keysOfBraceBody(cancelBlocks[0] ?? ''),
      JobCancelResponseSchema,
      'cancel res',
    );

    const errLine = findLine('Error bodies are');
    const errBlocks = braceBlocks(errLine);
    expect(errBlocks.length).toBe(1);
    assertExactShapeKeys(keysOfBraceBody(errBlocks[0] ?? ''), ApiErrorSchema, 'api error');
  });
});
