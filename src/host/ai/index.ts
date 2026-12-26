/**
 * `src/host/ai/` barrel — Bandori story AI harness.
 *
 * - `personas`       47 built-in Markdown persona cards & tiered prompt injectors
 * - `llmClient`      OpenAI-compatible + Gemini transport, per-stage `stageModels`, retry/abort, JSON salvage
 * - `prompts`        Bandori Voice Bible, official pacing stats, stage prompts
 * - `bandoriLinter`  19 corpus-derived `BandoriOfficialLinter` rules + deterministic auto-repair
 * - `staged`         3-stage isolated harness (planner → deterministic resolver → writer → repair loop)
 * - `longStory`      4-pass multi-scene long-story harness + optional polish / voice-direction / director-review
 * - `polish`         independent `dialogue-polish`, `voice-direction`, and `director-review` passes
 * - `agent`          tool-calling ReAct agent story harness
 * - `single`         fast single-pass story generator
 * - `revise`         targeted script revision helper
 */
export * from './agent.js';
export * from './bandoriLinter.js';
export * from './catalogSelection.js';
export * from './llmClient.js';
export * from './longStory.js';
export * from './personas.js';
export * from './polish.js';
export * from './prompts.js';
export * from './revise.js';
export * from './single.js';
export * from './staged.js';
export * from './ttsText.js';
