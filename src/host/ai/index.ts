/**
 * `src/host/ai/` barrel — Bandori story AI harness.
 *
 * - `llmClient`      OpenAI-compatible + Gemini transport, retry/abort, JSON salvage, mock injection
 * - `prompts`        Bandori Voice Bible, official pacing stats, smooth camera rules, stage prompts
 * - `bandoriLinter`  19 corpus-derived `BandoriOfficialLinter` rules + deterministic auto-repair
 * - `staged`         3-stage isolated harness (planner → deterministic resolver → writer → repair loop)
 */
export * from './bandoriLinter.js';
export * from './catalogSelection.js';
export * from './llmClient.js';
export * from './longStory.js';
export * from './prompts.js';
export * from './revise.js';
export * from './staged.js';
export * from './ttsText.js';
