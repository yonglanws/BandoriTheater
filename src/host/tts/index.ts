/**
 * `src/host/tts/` barrel — pluggable GPT-SoVITS / Irodori-compatible TTS.
 *
 * - `ttsClient`    dual-provider HTTP client, disk cache, silent fallback,
 *                  caption/speed sanitizers and a valid silent WAV generator.
 * - `ttsPipeline`  concurrent lookahead pipeline with `emotion` / `caption` /
 *                  `ref_wav` telemetry and `lipSyncMode === 2` bypass.
 */
export * from './ttsClient.js';
export * from './ttsPipeline.js';
export * from './bangOneshotRegistry.js';
export * from './irodoriV5.js';
