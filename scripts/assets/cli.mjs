#!/usr/bin/env node
/**
 * BandoriTheater asset CLI.
 *
 * Usage (run `npm run build:host` first so `out-host/` exists):
 *   node scripts/assets/cli.mjs catalog [--catalog-dir cache/catalog]
 *   node scripts/assets/cli.mjs fetch-model <bundleKey> [--cache cache/assets]
 *   node scripts/assets/cli.mjs fetch-bg <bgId> [--cache cache/assets]
 *   node scripts/assets/cli.mjs fetch-audio <bgm|se> <key> [--cache cache/assets]
 *   node scripts/assets/cli.mjs fetch-story <region> <pathKey> [--cache cache/assets]
 *
 * `fetch-audio bgm` keys: `03_normal` (scenario BGM), `scenario:03_normal`, or
 * `song:bgm001`. `fetch-audio se` keys use the catalog id form
 * `"<seBundleName>:<seName>"`. `fetch-story` pathKeys look like
 * `eventstory/event245/Scenarioevent245-01.asset`.
 */
import process from 'node:process';
import {
  AssetCache,
  BestdoriClient,
  buildCatalog,
  loadCatalog,
  loadDefaultCatalogSemantics,
} from '../../out-host/host/assets/index.js';

const USAGE = `BandoriTheater asset CLI

  catalog [--catalog-dir <dir>] [--resolve-bgm]
  fetch-model <bundleKey>
  fetch-bg <bgId>
  fetch-audio <bgm|se> <key>
  fetch-story <region> <pathKey>

Options:
  --cache <dir>        asset cache root (default: cache/assets)
  --catalog-dir <dir>  catalog directory (default: cache/catalog)
  --resolve-bgm        resolve exact-case scenario/song BGM filenames
  --help               show this help`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function parseArgs(argv) {
  const positionals = [];
  const flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      flags.set(arg.slice(2), 'true');
    } else {
      flags.set(arg.slice(2), next);
      index += 1;
    }
  }
  return { positionals, flags };
}

async function bgmRequestFor(cache, rawKey) {
  const key = rawKey.trim();
  if (key.startsWith('song:')) {
    const name = key.slice('song:'.length);
    const bundlePath = /^bgm\d+$/i.test(name) ? `sound/${name}` : 'sound/bgm';
    let fileName = `${name}.mp3`;
    try {
      const resolved = await cache.resolveBgmFileName(name, bundlePath);
      fileName = resolved.fileName;
    } catch {
      // Fallback to `${name}.mp3` when explorer listing is unavailable.
    }
    return { key: name, bundlePath, fileName };
  }
  const scenarioKey = key.startsWith('scenario:') ? key.slice('scenario:'.length) : key;
  const bundlePath = `sound/scenario/bgm/${scenarioKey}`;
  let fileName = `${scenarioKey}.mp3`;
  try {
    const resolved = await cache.resolveBgmFileName(scenarioKey, bundlePath);
    fileName = resolved.fileName;
  } catch {
    // Fallback to `${scenarioKey}.mp3` when explorer listing is unavailable.
  }
  return { key: scenarioKey, bundlePath, fileName };
}

function seRequestFor(rawKey) {
  const separator = rawKey.indexOf(':');
  if (separator <= 0 || separator === rawKey.length - 1) {
    throw new UsageError(`SE key must look like "<seBundleName>:<seName>": ${rawKey}`);
  }
  const seBundleName = rawKey.slice(0, separator);
  const seName = rawKey.slice(separator + 1);
  const fileName = seName.toLowerCase().endsWith('.mp3') ? seName : `${seName}.mp3`;
  return { seBundleName, seName, fileName };
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function run(command, args, flags) {
  const cacheDir = flags.get('cache') ?? 'cache/assets';
  const catalogDir = flags.get('catalog-dir') ?? 'cache/catalog';
  const client = new BestdoriClient();
  const cache = new AssetCache({ cacheDir, client });

  switch (command) {
    case 'catalog': {
      const semantics = await loadDefaultCatalogSemantics();
      const catalog = await buildCatalog(client, {
        catalogDir,
        semantics,
        resolveBgmFileNames: flags.has('resolve-bgm'),
      });
      const reloaded = await loadCatalog(catalogDir);
      printJson({ catalogDir, summary: catalog.summary, reloadedCounts: reloaded.summary.counts });
      return;
    }
    case 'fetch-model': {
      const [bundleKey] = args;
      if (!bundleKey) throw new UsageError('fetch-model requires <bundleKey>');
      const bundle = await cache.ensureLive2dBundle(bundleKey);
      printJson({
        bundleKey: bundle.bundleKey,
        region: bundle.region,
        modelJsonPath: bundle.modelJsonPath,
        fileCount: bundle.files.length,
        manifest: bundle.manifest,
      });
      return;
    }
    case 'fetch-bg': {
      const [bgId] = args;
      if (!bgId) throw new UsageError('fetch-bg requires <bgId>');
      const asset = await cache.ensureBackground(bgId);
      printJson({
        bgId,
        region: asset.region,
        localPath: asset.localPath,
        bytes: asset.bytes.length,
      });
      return;
    }
    case 'fetch-audio': {
      const [kind, key] = args;
      if (!kind || !key) throw new UsageError('fetch-audio requires <bgm|se> <key>');
      if (kind === 'bgm') {
        const request = await bgmRequestFor(cache, key);
        const asset = await cache.ensureBgm(request);
        printJson({
          kind: 'bgm',
          ...request,
          region: asset.region,
          localPath: asset.localPath,
          bytes: asset.bytes.length,
        });
        return;
      }
      if (kind === 'se') {
        const request = seRequestFor(key);
        const asset = await cache.ensureSe(request);
        printJson({
          kind: 'se',
          ...request,
          region: asset.region,
          localPath: asset.localPath,
          bytes: asset.bytes.length,
        });
        return;
      }
      throw new UsageError(`Unknown audio kind: ${kind} (expected "bgm" or "se")`);
    }
    case 'fetch-story': {
      const [region, pathKey] = args;
      if (!region || !pathKey) throw new UsageError('fetch-story requires <region> <pathKey>');
      const asset = await cache.ensureScenario(region, pathKey);
      printJson({
        region: asset.region ?? region,
        localPath: asset.localPath,
        bytes: asset.bytes.length,
      });
      return;
    }
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command, ...args] = positionals;
  if (!command || command === 'help' || flags.has('help')) {
    console.log(USAGE);
    return;
  }
  try {
    await run(command, args, flags);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  }
}

await main();
