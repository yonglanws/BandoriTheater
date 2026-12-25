/**
 * `src/host/config/` barrel — YAML + `.env` + `BANDORI_*` env config loader.
 *
 * - `loadBandoriConfig` / `loadConfig` apply the locked precedence chain:
 *   fine-grained `BANDORI_*` env > GPU/memory presets > `config.yaml` > `.env`
 *   > Zod defaults.
 * - `safeConfigSummary` returns a log-safe copy with every `apiKey` redacted.
 */
export * from './loader.js';
