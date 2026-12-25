/**
 * Unit tests for the server-side Bestdori asset pipeline (`src/host/assets/`).
 *
 * Every test is hermetic: `fetch` is injected / stubbed, timers are driven
 * through the client's `sleep` / `now` hooks, and filesystem work happens in a
 * fresh temp directory.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  type BandCatalogEntry,
  type CharacterCatalogEntry,
  type OutfitCatalogEntry,
  type RegionTag,
} from '../../src/common/assetSchema.js';
import {
  BestdoriClient,
  BestdoriHttpError,
  RegionFallbackError,
  SpaFallbackError,
  assertNotSpaFallback,
  looksLikeHtmlDocument,
  parseRetryAfter,
  type BestdoriClientOptions,
} from '../../src/host/assets/bestdoriClient.js';
import {
  assertSafePathSegment,
  containsControlCharacter,
  encodePosixPath,
  isSafePathSegment,
  normalizePosixPath,
  splitSafePosixPath,
} from '../../src/host/assets/pathSafety.js';
import { atomicWriteJson, readFileIfExists, readJsonFile } from '../../src/host/assets/atomicFs.js';
import {
  InvalidMocMagicError,
  Live2dResolutionError,
  assertValidMocBytes,
  buildCubism2ModelJson,
  characterIdFromBundleKey,
  deriveGeneralBundleKeys,
  detectMocRuntime,
  expressionNameFromFile,
  motionNameFromFile,
  parseBuildDataAsset,
  resolveIdleExpressionName,
  resolveIdleMotionName,
  resolveLive2dBundle,
  validateMocBytes,
  type Live2dBundleSource,
} from '../../src/host/assets/live2dResolver.js';
import {
  AVE_MUJICA_BAND_ID,
  AVE_MUJICA_COSTUME_SUFFIXES,
  applyAveMujicaOverlay,
  aveMujicaBundleKeys,
  buildAveMujicaBandEntry,
  buildAveMujicaCharacterEntries,
  buildAveMujicaOutfitEntries,
  generalBundleKeyFor,
} from '../../src/host/assets/aveMujicaOverlay.js';
import {
  buildCatalog,
  inferBackgroundTags,
  loadCatalog,
} from '../../src/host/assets/catalogBuilder.js';

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const SPA_HTML = '<!DOCTYPE html>\n<html lang="en"><head><title>Bestdori</title></head></html>';

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Concatenate byte chunks (used to build synthetic payloads). */
function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Minimal Cubism 2.1 `.moc` header (`moc\x0b`). */
const MOC_MAGIC = new Uint8Array([0x6d, 0x6f, 0x63, 0x0b]);

/** PNG signature bytes. */
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeResponse(
  status: number,
  body: Uint8Array | string,
  headers: Record<string, string> = {},
): Response {
  const payload = typeof body === 'string' ? bytes(body) : body;
  // Copy into a standalone ArrayBuffer so `response.arrayBuffer()` always works.
  const buffer = new ArrayBuffer(payload.byteLength);
  new Uint8Array(buffer).set(payload);
  return new Response(buffer, { status, headers });
}

function textResponse(status: number, text: string, contentType = 'application/json'): Response {
  return makeResponse(status, text, { 'content-type': contentType });
}

/** A `BestdoriClient` wired for hermetic tests: no real waits, deterministic clock. */
function makeClient(
  fetchImpl: typeof fetch,
  overrides: Partial<BestdoriClientOptions> = {},
): { client: BestdoriClient; sleeps: number[] } {
  const sleeps: number[] = [];
  const client = new BestdoriClient({
    fetchImpl,
    minIntervalMs: 0,
    maxRetries: 2,
    retryBaseDelayMs: 10,
    retryJitterMs: 0,
    now: () => 1_000_000,
    random: () => 0,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    ...overrides,
  });
  return { client, sleeps };
}

function asFetch(mock: unknown): typeof fetch {
  return mock as typeof fetch;
}

// ---------------------------------------------------------------------------
// 200 text/html SPA shell rejection
// ---------------------------------------------------------------------------

describe('bestdoriClient — 200 text/html SPA shell rejection', () => {
  it('detects HTML documents by leading bytes (with BOM and whitespace tolerance)', () => {
    expect(looksLikeHtmlDocument(bytes('<!DOCTYPE html><html></html>'))).toBe(true);
    expect(looksLikeHtmlDocument(bytes('  \n\t<html lang="ja">'))).toBe(true);
    const bom = concatBytes(new Uint8Array([0xef, 0xbb, 0xbf]), bytes('<html>'));
    expect(looksLikeHtmlDocument(bom)).toBe(true);
    expect(looksLikeHtmlDocument(bytes('{"ok":true}'))).toBe(false);
    expect(looksLikeHtmlDocument(new Uint8Array())).toBe(false);
  });

  it('assertNotSpaFallback throws SpaFallbackError for text/html content types', () => {
    expect(() =>
      assertNotSpaFallback('https://x', 'text/html; charset=utf-8', bytes('{}')),
    ).toThrow(SpaFallbackError);
    expect(() => assertNotSpaFallback('https://x', 'application/xhtml+xml', bytes('{}'))).toThrow(
      SpaFallbackError,
    );
    // A valid JSON body is unaffected by an unrelated content type.
    expect(() =>
      assertNotSpaFallback('https://x', 'application/json', bytes('{"a":1}')),
    ).not.toThrow();
  });

  it('rejects HTML leading bytes even when Content-Type is octet-stream', () => {
    expect(() =>
      assertNotSpaFallback('https://x', 'application/octet-stream', bytes(SPA_HTML)),
    ).toThrow(SpaFallbackError);
  });

  it('fetchBytes rejects a 200 text/html SPA shell and does not retry it', async () => {
    const fetchImpl = vi.fn(async () => textResponse(200, SPA_HTML, 'text/html'));
    const { client, sleeps } = makeClient(asFetch(fetchImpl));
    await expect(client.fetchBytes('https://x/asset.png')).rejects.toBeInstanceOf(SpaFallbackError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('fetchBytes rejects an HTML body mislabelled as binary (byte sniffing)', async () => {
    const fetchImpl = vi.fn(async () => textResponse(200, SPA_HTML, 'application/octet-stream'));
    const { client } = makeClient(asFetch(fetchImpl));
    await expect(client.fetchBytes('https://x/asset.png')).rejects.toBeInstanceOf(SpaFallbackError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fetchJson rejects an HTML 200 shell instead of trying to JSON-parse it', async () => {
    const fetchImpl = vi.fn(async () => textResponse(200, SPA_HTML, 'text/html'));
    const { client } = makeClient(asFetch(fetchImpl));
    await expect(client.fetchJson('https://x/api/bands.json')).rejects.toBeInstanceOf(
      SpaFallbackError,
    );
  });
});

// ---------------------------------------------------------------------------
// Region fallback (cn -> jp -> en)
// ---------------------------------------------------------------------------

describe('bestdoriClient — region fallback', () => {
  it('defaults to the cn -> jp -> en -> tw -> kr chain', () => {
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    expect(client.regionFallback).toEqual(['cn', 'jp', 'en', 'tw', 'kr']);
  });

  it('falls back cn -> jp -> en and succeeds on en when cn+jp 404', async () => {
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    const seen: RegionTag[] = [];
    const result = await client.withRegionFallback(async (region) => {
      seen.push(region);
      if (region === 'en') return 'found';
      throw new BestdoriHttpError('404', { status: 404, url: 'https://x' });
    });
    expect(result).toEqual({ region: 'en', value: 'found' });
    expect(seen).toEqual(['cn', 'jp', 'en']);
  });

  it('stops at the first region that works (pins cn)', async () => {
    const seen: RegionTag[] = [];
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    const result = await client.withRegionFallback(async (region) => {
      seen.push(region);
      return region;
    });
    expect(result).toEqual({ region: 'cn', value: 'cn' });
    expect(seen).toEqual(['cn']);
  });

  it('treats 403 / SPA fallback as fall-through, but a 500 fails every region', async () => {
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    const result = await client.withRegionFallback(async (region) => {
      if (region === 'cn') {
        throw new BestdoriHttpError('403', { status: 403, url: 'https://x' });
      }
      if (region === 'jp') throw new SpaFallbackError('https://x', 'text/html');
      return `ok-${region}`;
    });
    expect(result).toEqual({ region: 'en', value: 'ok-en' });

    await expect(
      client.withRegionFallback(async () => {
        throw new BestdoriHttpError('500', { status: 500, url: 'https://x' });
      }),
    ).rejects.toBeInstanceOf(RegionFallbackError);
  });

  it('walks the real fetch path: cn 404 -> jp SPA html -> en success', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/assets/cn/')) return textResponse(404, 'missing', 'text/plain');
      if (url.includes('/assets/jp/')) return textResponse(200, SPA_HTML, 'text/html');
      return makeResponse(200, PNG_MAGIC, { 'content-type': 'image/png' });
    });
    const { client } = makeClient(asFetch(fetchImpl), { maxRetries: 0 });
    const result = await client.withRegionFallback((region) =>
      client.fetchBytes(client.resolveAssetUrl(region, 'bg/scenario0', 'bg00001.png')),
    );
    expect(result.region).toBe('en');
    expect(Array.from(result.value)).toEqual(Array.from(PNG_MAGIC));
  });

  it('throws RegionFallbackError listing every attempted region when all fail', async () => {
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    let error: unknown;
    try {
      await client.withRegionFallback(
        async (region) => {
          throw new BestdoriHttpError('404', { status: 404, url: `https://x/${region}` });
        },
        { regions: ['cn', 'jp', 'en'] },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RegionFallbackError);
    const attempts = (error as RegionFallbackError).attempts;
    expect(attempts.map((attempt) => attempt.region)).toEqual(['cn', 'jp', 'en']);
  });

  it('builds encoded asset URLs and rejects traversal in bundle paths', () => {
    const { client } = makeClient(asFetch(async () => textResponse(200, '{}')));
    expect(client.resolveAssetUrl('jp', 'live2d/chara/036_general', 'texture_00.png')).toBe(
      'https://bestdori.com/assets/jp/live2d/chara/036_general_rip/texture_00.png',
    );
    expect(() => client.resolveAssetUrl('jp', '../escape', 'a.png')).toThrow();
    expect(() => client.resolveAssetUrl('jp', 'bg/scenario0', '../a.png')).toThrow();
    expect(client.resolveApiUrl('bands/all.1.json')).toBe(
      'https://bestdori.com/api/bands/all.1.json',
    );
    expect(() => client.resolveApiUrl('../../etc/passwd')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 429 retry / backoff
// ---------------------------------------------------------------------------

describe('bestdoriClient — 429 retry / backoff', () => {
  it('retries a 429 and succeeds on the next attempt', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return textResponse(429, 'slow down', 'text/plain');
      return textResponse(200, '{"ok":true}');
    });
    const { client, sleeps } = makeClient(asFetch(fetchImpl));
    const json = await client.fetchJson<{ ok: boolean }>('https://x/api.json');
    expect(json).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Base delay 10 ms * 2^0 + 0 jitter = 10 ms.
    expect(sleeps).toEqual([10]);
  });

  it('honours Retry-After on a 429 (clamped to retryMaxDelayMs)', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return makeResponse(429, 'slow', { 'content-type': 'text/plain', 'retry-after': '2' });
      }
      return textResponse(200, '{"ok":true}');
    });
    // Retry-After: 2 seconds, but retryMaxDelayMs caps it at 500 ms.
    const { client, sleeps } = makeClient(asFetch(fetchImpl), { retryMaxDelayMs: 500 });
    const json = await client.fetchJson('https://x/api.json');
    expect(json).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([500]);
  });

  it('gives up with BestdoriHttpError after exhausting maxRetries', async () => {
    const fetchImpl = vi.fn(async () => textResponse(429, 'slow', 'text/plain'));
    const { client, sleeps } = makeClient(asFetch(fetchImpl), { maxRetries: 2 });
    let error: unknown;
    try {
      await client.fetchBytes('https://x/asset.png');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BestdoriHttpError);
    expect((error as BestdoriHttpError).status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // initial + 2 retries
    // Exponential backoff: 10 * 2^0, 10 * 2^1.
    expect(sleeps).toEqual([10, 20]);
  });

  it('parseRetryAfter handles delta-seconds and HTTP dates', () => {
    expect(parseRetryAfter('2', 0)).toBe(2000);
    expect(parseRetryAfter('0.5', 0)).toBe(500);
    expect(parseRetryAfter('', 0)).toBeUndefined();
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    const date = new Date(10_000).toUTCString();
    expect(parseRetryAfter(date, 4_000)).toBe(6_000);
  });
});

// ---------------------------------------------------------------------------
// Ave Mujica overlay (337..341)
// ---------------------------------------------------------------------------

describe('aveMujicaOverlay — 337..341 overlay merge', () => {
  it('exposes verified bundle keys for 5 general bundles + 21 costumes', () => {
    const keys = aveMujicaBundleKeys();
    expect(keys).toContain(generalBundleKeyFor(337)); // 337_general
    expect(keys).toContain(generalBundleKeyFor(341));
    expect(keys).toContain('337_casual-2023');
    expect(keys).toContain('337_sumimi');
    const costumeCount = Object.values(AVE_MUJICA_COSTUME_SUFFIXES).reduce(
      (sum, suffixes) => sum + suffixes.length,
      0,
    );
    expect(keys.length).toBe(5 + costumeCount);
    expect(keys.length).toBe(26);
  });

  it('builds the band, 5 character rows, and 21 outfit rows', () => {
    const band = buildAveMujicaBandEntry();
    expect(band.id).toBe(AVE_MUJICA_BAND_ID);
    expect(band.colorCode).toBe('#881144');
    expect(band.memberIds).toEqual([337, 338, 339, 340, 341]);

    const characters = buildAveMujicaCharacterEntries();
    expect(characters.map((character) => character.id)).toEqual([337, 338, 339, 340, 341]);
    expect(characters.every((character) => character.source === 'ave_mujica_overlay')).toBe(true);

    const outfits = buildAveMujicaOutfitEntries('jp');
    expect(outfits.length).toBe(21);
    expect(outfits.every((outfit) => outfit.runtime === 'cubism2')).toBe(true);
  });

  it('appends every missing row to an empty catalog', () => {
    const bands: BandCatalogEntry[] = [];
    const characters: CharacterCatalogEntry[] = [];
    const costumes: OutfitCatalogEntry[] = [];
    const bundleKeys: string[] = [];
    const summary = applyAveMujicaOverlay(bands, characters, costumes, bundleKeys, 'cn');
    expect(summary).toEqual({
      bandAdded: true,
      charactersAdded: 5,
      costumesAdded: 21,
      bundleKeysAdded: 26,
    });
    expect(bands).toHaveLength(1);
    expect(characters).toHaveLength(5);
    expect(costumes).toHaveLength(21);
    expect(bundleKeys).toHaveLength(26);
  });

  it('never overwrites real Bestdori entries (existing rows always win)', () => {
    const realBand: BandCatalogEntry = {
      id: AVE_MUJICA_BAND_ID,
      name: { jp: '本物のAve Mujica', cn: '真实乐队' },
      isMainPlayable: true,
      colorCode: '#111111',
      memberIds: [337],
    };
    const realCharacter: CharacterCatalogEntry = {
      id: 337,
      bandId: AVE_MUJICA_BAND_ID,
      bandName: { jp: 'Ave Mujica' },
      name: { jp: '本物', displayCn: '本物' },
      colorCode: '#222222',
      defaultOutfitKey: '337_casual-2023',
      generalBundleKey: '337_general',
      source: 'bestdori_api',
    };
    const realOutfit: OutfitCatalogEntry = {
      bundleKey: '337_casual-2023',
      characterId: 337,
      region: 'jp',
      runtime: 'cubism2',
      names: { jp: '本物の衣装' },
      category: 'casual',
      occasionTags: [],
      visualSummary: '',
      hasPhysics: false,
      mocFile: 'real.moc',
      modelManifestPath: 'cache/catalog/models/337_casual-2023.json',
    };

    const bands: BandCatalogEntry[] = [realBand];
    const characters: CharacterCatalogEntry[] = [realCharacter];
    const costumes: OutfitCatalogEntry[] = [realOutfit];
    const bundleKeys: string[] = ['337_casual-2023', '337_general'];

    const summary = applyAveMujicaOverlay(bands, characters, costumes, bundleKeys, 'jp');

    // Real rows are untouched.
    expect(bands[0]).toBe(realBand);
    expect(characters[0]).toBe(realCharacter);
    expect(costumes[0]).toBe(realOutfit);
    // Only missing rows are appended.
    expect(summary.bandAdded).toBe(false);
    expect(summary.charactersAdded).toBe(4);
    expect(summary.costumesAdded).toBe(20);
    expect(summary.bundleKeysAdded).toBe(24);
    expect(characters.filter((character) => character.id === 337)).toHaveLength(1);
    expect(
      characters.filter((character) => character.id === 337 && character.source === 'bestdori_api'),
    ).toHaveLength(1);
    expect(costumes.filter((outfit) => outfit.bundleKey === '337_casual-2023')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// buildData.asset resolution
// ---------------------------------------------------------------------------

describe('live2dResolver — buildData.asset resolution', () => {
  it('normalises naming helpers (.mtn, .exp.json) and idle/idle01 drift', () => {
    expect(motionNameFromFile('angry01.mtn.bytes')).toBe('angry01');
    expect(expressionNameFromFile('idle01.exp.json')).toBe('idle01');

    expect(resolveIdleExpressionName(['idle', 'idle01'])).toBe('idle');
    expect(resolveIdleExpressionName(['idle01', 'smile'])).toBe('idle01');
    expect(resolveIdleExpressionName(['smile'])).toBe('smile');
    expect(resolveIdleExpressionName([])).toBe('idle');

    expect(resolveIdleMotionName(['idle01', 'angry'])).toBe('idle01');
    expect(resolveIdleMotionName(['idle', 'idle01'])).toBe('idle');
    expect(resolveIdleMotionName(['angry'])).toBeNull();
  });

  it('derives cross-bundle general keys and character ids', () => {
    expect(deriveGeneralBundleKeys('337_casual-2023')).toEqual(['337_general']);
    expect(deriveGeneralBundleKeys('bili_036_collabo_ur')).toEqual([
      'bili_036_general',
      '036_general',
    ]);
    expect(deriveGeneralBundleKeys('036_general')).toEqual([]);
    expect(characterIdFromBundleKey('036_casual-2023')).toBe(36);
    expect(characterIdFromBundleKey('337_casual-2023')).toBe(337);
    expect(characterIdFromBundleKey('bili_036_collabo_ur')).toBe(36);
    expect(characterIdFromBundleKey('no-digits')).toBeNull();
  });

  it('parses buildData.asset (Unity Base wrapper), strips .bytes and defaults textures', () => {
    const raw = {
      Base: {
        model: { bundleName: 'live2d/chara/036_casual-2023', fileName: 'model.moc.bytes' },
        textures: [{ bundleName: 'live2d/chara/036_general', fileName: 'texture_00' }],
        motions: [{ bundleName: 'live2d/chara/036_general', fileName: 'idle01.mtn.bytes' }],
        expressions: [
          { bundleName: 'live2d/chara/036_general', fileName: 'idle01.exp.json.bytes' },
        ],
        praramGeneralA: { ParamEyeLOpen: 1 },
      },
    };
    const parsed = parseBuildDataAsset(raw);
    expect(parsed.model).toEqual({
      bundleName: 'live2d/chara/036_casual-2023',
      fileName: 'model.moc',
    });
    expect(parsed.textures[0]?.fileName).toBe('texture_00.png');
    expect(parsed.motions[0]?.fileName).toBe('idle01.mtn');
    expect(parsed.expressions[0]?.fileName).toBe('idle01.exp.json');
    expect(parsed.praramGeneralA).toEqual({ ParamEyeLOpen: 1 });
  });

  it('validates .moc magic bytes: moc\\x0b and MOC3 pass, HTML / junk fail', () => {
    expect(detectMocRuntime(MOC_MAGIC)).toBe('cubism2');
    expect(detectMocRuntime(bytes('MOC3'))).toBe('cubism4');
    expect(validateMocBytes(bytes(SPA_HTML))).toBe(false);
    expect(validateMocBytes(new Uint8Array([0x00, 0x00]))).toBe(false);
    expect(validateMocBytes(new Uint8Array())).toBe(false);
    expect(assertValidMocBytes(MOC_MAGIC)).toBe('cubism2');
    expect(() => assertValidMocBytes(bytes(SPA_HTML))).toThrow(InvalidMocMagicError);
  });

  it('synthesizes a Cubism 2 model.json with relative cross-bundle paths + idle alias', () => {
    const modelJson = buildCubism2ModelJson({
      bundleKey: '036_casual-2023',
      modelDir: 'live2d/chara/036_casual-2023',
      mocLocalPath: 'live2d/chara/036_casual-2023/model.moc',
      textureLocalPaths: ['live2d/chara/036_general/texture_00.png'],
      motions: [
        { name: 'idle01', localPath: 'live2d/chara/036_general/idle01.mtn' },
        { name: 'angry', localPath: 'live2d/chara/036_casual-2023/angry.mtn' },
      ],
      expressions: [{ name: 'idle01', localPath: 'live2d/chara/036_general/idle01.exp.json' }],
    });
    expect(modelJson.model).toBe('model.moc');
    expect(modelJson.textures).toEqual(['../036_general/texture_00.png']);
    expect(modelJson.motions.angry?.[0]?.file).toBe('angry.mtn');
    // idle01 motion is aliased under the `idle` group requested by pixi-live2d-display.
    expect(modelJson.motions.idle?.[0]?.file).toBe('../036_general/idle01.mtn');
    expect(modelJson.expressions[0]).toEqual({
      name: 'idle01',
      file: '../036_general/idle01.exp.json',
    });
  });

  /** Build an in-memory `Live2dBundleSource` from a `bundle/file -> bytes` map. */
  function makeSource(
    files: Record<string, Uint8Array | string>,
    listing: readonly string[] | null = null,
  ): Live2dBundleSource {
    const index = new Map<string, Uint8Array>();
    for (const [key, value] of Object.entries(files)) {
      index.set(key, typeof value === 'string' ? bytes(value) : value);
    }
    return {
      fetchFile: async (bundleName, fileName) => index.get(`${bundleName}/${fileName}`) ?? null,
      ...(listing ? { listBundle: async () => listing } : {}),
    };
  }

  const COSTUME = 'live2d/chara/338_casual-2023';
  const GENERAL = 'live2d/chara/338_general';
  const MOC_FILE = 'mutsumi_casual-2023.moc';

  const buildDataJson = JSON.stringify({
    Base: {
      model: { bundleName: COSTUME, fileName: `${MOC_FILE}.bytes` },
      physics: { bundleName: COSTUME, fileName: 'physics.json' },
      textures: [
        { bundleName: COSTUME, fileName: 'texture_00' },
        { bundleName: COSTUME, fileName: 'texture_01.png' },
      ],
      motions: [
        { bundleName: GENERAL, fileName: 'idle01.mtn.bytes' },
        { bundleName: GENERAL, fileName: 'angry.mtn.bytes' },
      ],
      expressions: [
        { bundleName: GENERAL, fileName: 'idle01.exp.json.bytes' },
        { bundleName: GENERAL, fileName: 'smile.exp.json.bytes' },
      ],
    },
  });

  it('resolves *_general texture fallback and a costume-local .mtn override', async () => {
    const source = makeSource(
      {
        [`${COSTUME}/buildData.asset`]: buildDataJson,
        [`${COSTUME}/${MOC_FILE}`]: MOC_MAGIC,
        // texture_00 is absent locally -> falls back to 338_general
        [`${GENERAL}/texture_00.png`]: new Uint8Array([1]),
        // texture_01 ships locally in the costume bundle (and in general): local wins
        [`${COSTUME}/texture_01.png`]: new Uint8Array([2]),
        [`${GENERAL}/texture_01.png`]: new Uint8Array([9]),
        // idle01.mtn only exists in the general bundle
        [`${GENERAL}/idle01.mtn`]: bytes('idle01-mtn'),
        // angry.mtn is overridden inside the costume bundle
        [`${GENERAL}/angry.mtn`]: bytes('general-angry'),
        [`${COSTUME}/angry.mtn`]: bytes('costume-angry'),
        [`${COSTUME}/physics.json`]: bytes('{}'),
        [`${GENERAL}/idle01.exp.json`]: bytes('{}'),
        [`${GENERAL}/smile.exp.json`]: bytes('{}'),
      },
      ['buildData.asset', MOC_FILE, 'texture_01.png', 'angry.mtn', 'physics.json'],
    );

    const resolved = await resolveLive2dBundle({
      bundleKey: '338_casual-2023',
      region: 'jp',
      source,
    });

    expect(resolved.manifest.runtime).toBe('cubism2');
    expect(resolved.manifest.mocFile).toBe(MOC_FILE);
    expect(resolved.manifest.physicsFile).toBe('physics.json');
    expect(resolved.manifest.textures).toEqual([
      {
        bundleName: GENERAL,
        fileName: 'texture_00.png',
        localPath: `${GENERAL}/texture_00.png`,
      },
      {
        bundleName: COSTUME,
        fileName: 'texture_01.png',
        localPath: `${COSTUME}/texture_01.png`,
      },
    ]);
    expect(resolved.manifest.motions).toEqual(['idle01', 'angry']);
    expect(resolved.manifest.motionOverrides).toEqual(['angry']);
    expect(resolved.manifest.expressions).toEqual(['idle01', 'smile']);
    expect(resolved.manifest.idleExpressionName).toBe('idle01');
    expect(resolved.manifest.synthesizedModelJsonPath).toBe(`${COSTUME}/model.synthesized.json`);

    // Synthesized Cubism 2 model.json: cross-bundle relative paths + idle alias.
    expect(resolved.modelJsonPath).toBe(`${COSTUME}/model.synthesized.json`);
    expect(resolved.modelJson.model).toBe(MOC_FILE);
    expect(resolved.modelJson.textures).toEqual([
      '../338_general/texture_00.png',
      'texture_01.png',
    ]);
    expect(resolved.modelJson.motions.angry?.[0]?.file).toBe('angry.mtn');
    expect(resolved.modelJson.motions.idle01?.[0]?.file).toBe('../338_general/idle01.mtn');
    expect(resolved.modelJson.motions.idle?.[0]?.file).toBe('../338_general/idle01.mtn');
    expect(resolved.modelJson.expressions).toEqual([
      { name: 'idle01', file: '../338_general/idle01.exp.json' },
      { name: 'smile', file: '../338_general/smile.exp.json' },
    ]);
    expect(resolved.modelJson.physics).toBe('physics.json');
  });

  it('rejects a bundle whose .moc is actually an HTML SPA fallback page', async () => {
    const source = makeSource({
      [`${COSTUME}/buildData.asset`]: buildDataJson,
      [`${COSTUME}/${MOC_FILE}`]: bytes(SPA_HTML),
    });
    await expect(
      resolveLive2dBundle({ bundleKey: '338_casual-2023', region: 'jp', source }),
    ).rejects.toBeInstanceOf(Live2dResolutionError);
  });

  it('rejects a missing buildData.asset', async () => {
    const source = makeSource({});
    await expect(
      resolveLive2dBundle({ bundleKey: '338_casual-2023', region: 'jp', source }),
    ).rejects.toThrow(/Missing buildData\.asset/);
  });
});

// ---------------------------------------------------------------------------
// Path traversal rejection
// ---------------------------------------------------------------------------

describe('pathSafety — path traversal rejection', () => {
  it('rejects ..\\..\\ and POSIX traversal identically', () => {
    expect(() => normalizePosixPath('..\\..\\etc\\passwd')).toThrow();
    expect(() => normalizePosixPath('../../etc/passwd')).toThrow();
    expect(() => normalizePosixPath('cache/../../secret.json')).toThrow();
    expect(() => normalizePosixPath('/etc/passwd')).toThrow();
    expect(() => normalizePosixPath('C:\\Windows\\system32')).toThrow();
    expect(() => normalizePosixPath('cache//bands.json')).toThrow();
    expect(() => normalizePosixPath('cache/b\0ands.json')).toThrow();
    expect(() => normalizePosixPath('')).toThrow();
  });

  it('normalises a safe Windows path to canonical POSIX form', () => {
    expect(normalizePosixPath('cache\\catalog\\bands.json')).toBe('cache/catalog/bands.json');
    expect(normalizePosixPath('cache/catalog/bands.json')).toBe('cache/catalog/bands.json');
  });

  it('assertSafePathSegment rejects separators, dot segments, drive prefixes and control chars', () => {
    expect(() => assertSafePathSegment('..')).toThrow();
    expect(() => assertSafePathSegment('a/b')).toThrow();
    expect(() => assertSafePathSegment('a\\b')).toThrow();
    expect(() => assertSafePathSegment('C:evil')).toThrow();
    expect(() => assertSafePathSegment('bad\x0bname')).toThrow();
    expect(() => assertSafePathSegment('')).toThrow();
    expect(isSafePathSegment('texture_00.png')).toBe(true);
    expect(isSafePathSegment('..')).toBe(false);
  });

  it('containsControlCharacter flags NUL / \\x0b / \\x7f', () => {
    expect(containsControlCharacter('moc\x0b')).toBe(true);
    expect(containsControlCharacter('a\0b')).toBe(true);
    expect(containsControlCharacter('a\x7fb')).toBe(true);
    expect(containsControlCharacter('texture_00.png')).toBe(false);
  });

  it('splits and percent-encodes validated paths segment-by-segment', () => {
    expect(splitSafePosixPath('live2d/chara/036_general/texture_00.png')).toEqual([
      'live2d',
      'chara',
      '036_general',
      'texture_00.png',
    ]);
    expect(encodePosixPath('a b/c#d')).toBe('a%20b/c%23d');
    expect(() => encodePosixPath('../escape')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Atomic catalog build & loadCatalog round-trip
// ---------------------------------------------------------------------------

describe('catalogBuilder — atomic build & loadCatalog round-trip', () => {
  let tempDir = '';

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(tmpdir(), 'bandori-catalog-'));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('inferBackgroundTags infers location/time/mood from a seed', () => {
    const tags = inferBackgroundTags('classroom night');
    expect(tags.locationGroup).toBe('school');
    expect(tags.indoor).toBe(true);
    expect(tags.timeOfDay).toBe('night');
  });

  it('builds every slice with anamorphic backgrounds, applies overlay, and round-trips through loadCatalog', async () => {
    const apiBands = {
      '1': {
        bandId: 1,
        bandName: ['Poppin Party', 'Poppin Party', 'Poppin Party', 'Poppin Party'],
        colorCode: '#FF0000',
        mainMusic: true,
      },
    };
    const apiCharacters = {
      '35': {
        characterId: 35,
        bandId: 1,
        bandName: ['Poppin Party'],
        characterName: ['高松燈', 'Tomori', '高松燈', '高松灯', '高松燈'],
        colorCode: '#112233',
      },
    };

    // The shared mocked fetch: route by URL substring, no live network.
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/bands/all.1.json')) return textResponse(200, JSON.stringify(apiBands));
      if (url.includes('/api/characters/all.5.json')) {
        return textResponse(200, JSON.stringify(apiCharacters));
      }
      if (url.includes('/api/explorer/') && url.includes('/assets/')) {
        const bundle = decodeURIComponent(url.split('/assets/')[1] ?? '').replace(/\.json$/, '');
        if (bundle === 'bg/scenario0') return textResponse(200, JSON.stringify(['bg00001.png']));
        if (bundle === 'sound/scenario/bgm') {
          return textResponse(200, JSON.stringify(['00_Muon', '03_normal']));
        }
        if (bundle === 'sound/se') return textResponse(200, JSON.stringify(['door']));
        if (bundle === 'sound/se/door') return textResponse(200, JSON.stringify(['door_01.mp3']));
        return textResponse(404, 'not found', 'text/plain');
      }
      return textResponse(404, 'not found', 'text/plain');
    });

    const { client } = makeClient(asFetch(fetchImpl), {
      maxRetries: 0,
      regionFallback: ['cn', 'jp', 'en'],
    });

    // Belt-and-braces: fail loudly if anything reaches the global fetch.
    const globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('live network forbidden in tests'));

    try {
      const catalogDir = path.join(tempDir, 'catalog');
      const built = await buildCatalog(client, {
        catalogDir,
        regions: ['cn', 'jp', 'en'],
        backgroundLabels: { bg00001: 'school classroom day' },
      });

      // --- in-memory assertions -----------------------------------------
      expect(built.bands).toHaveLength(2);
      expect(built.bands.some((band) => band.id === AVE_MUJICA_BAND_ID)).toBe(true);
      expect(built.characters).toHaveLength(6);
      expect(built.characters.filter((c) => c.id >= 337 && c.id <= 341)).toHaveLength(5);
      expect(built.outfits).toHaveLength(22);
      expect(built.backgrounds).toHaveLength(1);
      expect(built.bgm).toHaveLength(2);
      expect(built.se).toHaveLength(1);
      for (const background of built.backgrounds) {
        expect(background.anamorphic).toBe(true);
        expect(background.width).toBe(1024);
        expect(background.height).toBe(1024);
        expect(background.displayAspectRatio).toBeCloseTo(16 / 9);
      }
      expect(built.summary.counts.bands).toBe(built.bands.length);
      expect(built.summary.counts.outfits).toBe(built.outfits.length);
      expect(built.summary.regions).toEqual(['cn', 'jp', 'en']);

      // --- on-disk assertions: every catalog JSON is written atomically ---
      const onDisk = await fs.readdir(catalogDir);
      expect(onDisk).toEqual(
        expect.arrayContaining([
          'bands.json',
          'characters.json',
          'outfits.json',
          'backgrounds.json',
          'bgm.json',
          'se.json',
          'summary.json',
        ]),
      );
      // No leftover `*.tmp` files remain after an atomic rename.
      expect(onDisk.some((name) => name.endsWith('.tmp'))).toBe(false);

      // --- loadCatalog round-trips what buildCatalog wrote ---
      const loaded = await loadCatalog(catalogDir);
      expect(loaded.bands).toEqual(built.bands);
      expect(loaded.characters).toEqual(built.characters);
      expect(loaded.outfits).toEqual(built.outfits);
      expect(loaded.backgrounds).toEqual(built.backgrounds);
      expect(loaded.bgm).toEqual(built.bgm);
      expect(loaded.se).toEqual(built.se);
      expect(loaded.summary.counts).toEqual(built.summary.counts);

      expect(globalFetchSpy).not.toHaveBeenCalled();
    } finally {
      globalFetchSpy.mockRestore();
    }
  });

  it('loadCatalog tolerates a missing directory (empty arrays + recomputed summary)', async () => {
    const emptyDir = path.join(tempDir, 'does-not-exist');
    const loaded = await loadCatalog(emptyDir);
    expect(loaded.bands).toEqual([]);
    expect(loaded.characters).toEqual([]);
    expect(loaded.summary.counts.bands).toBe(0);
    expect(loaded.summary.lastSyncedAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// atomicFs — atomic JSON writes
// ---------------------------------------------------------------------------

describe('atomicFs — atomic JSON writes', () => {
  let dir = '';

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'bandori-atomic-'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes JSON atomically with no leftover .tmp and reads it back', async () => {
    const target = path.join(dir, 'nested', 'data.json');
    await atomicWriteJson(target, { hello: 'world' });
    expect(await fs.readdir(path.dirname(target))).toEqual(['data.json']);
    expect(await readJsonFile<{ hello: string }>(target)).toEqual({ hello: 'world' });
    expect(await readJsonFile(path.join(dir, 'missing.json'))).toBeNull();
    expect(await readFileIfExists(path.join(dir, 'missing.bin'))).toBeNull();
  });
});
