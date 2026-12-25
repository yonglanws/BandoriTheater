/**
 * `src/common/bandori/` barrel — canonical BanG Dream! registries and the
 * native GBP scenario importer.
 *
 * - `bands.ts` — all 9 main bands (`bandId` → name/color/theme/members).
 * - `characters.ts` — all 45 characters (ids 1..40 + Ave Mujica 337..341).
 * - `gbpImporter.ts` — Bestdori-ripped GBP `.asset` JSON → `StoryScript` IR.
 */
export * from './bands.js';
export * from './characters.js';
export * from './gbpImporter.js';
