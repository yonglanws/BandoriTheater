/**
 * `src/host/assets/` barrel — the complete server-side Bestdori asset pipeline.
 *
 * - `bestdoriClient`   polite HTTP client (rate limit, retries, region fallback, SPA-trap rejection)
 * - `pathSafety`       POSIX path guards for cache keys and bundle paths
 * - `atomicFs`         atomic JSON / byte writes (`*.tmp` → rename)
 * - `live2dResolver`   `buildData.asset` → Cubism 2.1 bundle + `model.json` synthesis
 * - `assetCache`       fetch-on-miss disk cache (Live2D, backgrounds, BGM, SE, scenarios)
 * - `aveMujicaOverlay` verified band 46 / character 337..341 metadata overlay
 * - `catalogBuilder`   builds + validates `cache/catalog/*.json` (`buildCatalog`, `loadCatalog`)
 */
export * from './assetCache.js';
export * from './atomicFs.js';
export * from './aveMujicaOverlay.js';
export * from './bestdoriClient.js';
export * from './catalogBuilder.js';
export * from './live2dResolver.js';
export * from './pathSafety.js';
export * from './semanticsLoader.js';
