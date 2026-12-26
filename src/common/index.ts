/**
 * `src/common/` barrel — BandoriTheater Phase 0 locked contracts.
 *
 * Every builder (assets, rag-ai, renderer, host, rust bridge) imports shared
 * types, Zod schemas and constants from this single entry point. Feature
 * folders must never redefine these contracts locally.
 *
 * Note: `HexColorSchema` is defined once in `assetSchema.ts` and re-exported by
 * `storySchema.ts`, so `export *` below resolves it unambiguously.
 */
export * from './apiSchema.js';
export * from './assetSchema.js';
export * from './bridgeProtocol.js';
export * from './configSchema.js';
export * from './pathUtils.js';
export * from './rustTypes.js';
export * from './sayTiming.js';
export * from './storySchema.js';
export * from './timing.js';
