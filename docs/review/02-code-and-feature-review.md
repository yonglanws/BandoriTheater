# Code & Feature Engineering Review

**Date**: 2026-12-25  
**Branch**: `feat/bandori-theater` (with `research/bandori-theater` preserved intact at `5c5ed44`)  
**Scope**: Host (`src/host/`), Shared IR (`src/common/`), Renderer (`src/renderer/`), Native Rust (`native/bandori-export-rs/`), Containers & CI (`Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`), Clean-room & Security hygiene.

---

## 1. Findings Summary by Severity

### P0 — Blocking for End-to-End API Video Export
1. **Missing `src/host/export/adapter.ts`** (`src/host/main.ts:126-148`)
   - `loadExportAdapter()` dynamically imports `./export/adapter.js` expecting `createExportBridgeAdapter`.
   - `src/host/export/` currently contains only `ffmpeg.ts`, `index.ts`, `rustExporter.ts`, and `segmentCoordinator.ts`.
   - Result: host boots cleanly, serves catalog/story/validate/import-gbp/TTS routes, and `POST /api/v1/export` responds `503 missing_sdk` even when Chromium and `bandori-export-rs` are installed.
   - **Recommended next step**: implement `src/host/export/adapter.ts` bridging `RenderPool` + `chromiumLauncher` + `rustExporter` / `segmentCoordinator` + WebSocket `/bridge/rs-stream` frame intake.

### P1 — Important Functional / Deployment Issues
2. **Headless audio muxing not wired** (`src/host/export/rustExporter.ts:595`, `src/host/tts/ttsPipeline.ts`, `src/host/main.ts`)
   - Individual pieces exist and are tested (`mixWav`, `TtsPipeline`, and live `AssetCache.ensureBgm`), but the main export flow does not yet mix BGM + SE + TTS WAV envelopes into final MP4 outputs.
3. **Ubuntu 24.04 `chromium` apt shim in Docker** (`Dockerfile:67,101`)
   - The Dockerfile installs `chromium` from Ubuntu 24.04 apt, which is a snap transitional shim and cannot launch inside a container without snapd.
   - **Fix**: install Google Chrome `.deb` or Playwright's full Chromium binary (`never chromium_headless_shell`) during image build and point `BANDORI_CHROME_PATH` at it.
4. **Wildcard bind without default API key in Compose** (`docker-compose.yml:26,32`)
   - `BANDORI_HOST: 0.0.0.0` is set with `BANDORI_API_KEY` commented out (`isInsecureWildcardBind()` flags this at startup). Keep bound to `127.0.0.1` or require `BANDORI_API_KEY` via `.env`.
5. **Layout move interpolation missing** (`src/renderer/player.ts`, `startLayoutBeat` `layoutType === 1`)
   - Actors snap directly to `sideTo` / `sideToOffsetX` rather than easing over `moveSpeedType`.
6. **Mid-episode costume changes not preloaded** (`src/common/bandori/gbpImporter.ts:400-455`)
   - `appearCharacters` deduplicates by `characterId`, keeping only the first costume per character.

### P2 — Fixed During This Review & Minor Follow-Ups
- **Fixed — `Dockerfile:117` wrong renderer dist path**: copied `/app/out ./out` instead of `/app/dist ./dist` (mismatch with `vite.config.ts:20` `outDir: 'dist/renderer'`). Also fixed `Dockerfile:44` comment (`6-crate` → `7-crate`) and added `BANDORI_RUST_CLI_PATH=/app/native-bin/bandori-export-rs`.
- **Fixed — `bandori-cli` compiler warning**: annotated `f64_or` at `native/bandori-export-rs/crates/bandori-cli/src/main.rs:118` with `#[cfg(test)]` (used exclusively in unit test at line 334).
- **Fixed — `live2dRuntime.ts` listener dimming & lip-sync timing**: replaced no-op `.tint` with cached `ColorMatrixFilter` brightness multiply and moved Cubism 2.1 blink/mouth/breath updates into `internalModel.on('beforeModelUpdate', ...)`.
- **Fixed — `bandoriTheme.css` telop & choice ribbon geometry**: cleaned `.bt-telop` flush-left white-bordered ribbon and expanded `.bt-choices` / `.bt-choice` width so double-pill choice ribbons match `webgal-mygo` geometry.
- **Fixed — `bandoriLinter.ts` & `staged.ts` parity bugs**: wired `isKnownCharacterId()`, `resolveLintLanguage()`, `effectType === 8` telop counting, declared `durationSec` priority in `transitionGapSec()`, safe single-kanji character matching (`灯`/`睦`/etc.), and `NO_BGM_REQUEST_RE`.
- **Fixed — `gbpImporter.ts` unknown speaker warning**: emits registry warning for non-NPC, non-duo unknown `speakerId`s (`999_999`).
- **Fixed — `host-infra.test.ts` parse & import errors**: added missing `async` at line 202 and imported `DEFAULT_DEV_SHM_MIN_MB` from `chromiumLauncher.ts` and `DEFAULT_CONFIG` from `configSchema.ts`.
- **Fixed — `README.md` route/env drift**: replaced placeholder `/api/...` routes, env vars, and cargo manifest paths with verified contracts from `src/common/apiSchema.ts`, `src/common/configSchema.ts`, and `package.json`.
- **Follow-up**: `cubism2.es` prints one benign `resolveURL` stack trace warning on `../036_general/...` paths; consider adding `npm run typecheck:test` to `.github/workflows/ci.yml`.
- **Follow-up**: `MyGO` band 45 highlight uses `#FF5081` (`tokens.ts:304`, locked by `renderer.test.ts:1113`) while primary is `#3388BB`. Intentional `webgal-mygo` tribute; optionally expose a config toggle for pure `#3388BB` monochrome nameplates.

---

## 2. Security & Clean-Room Hygiene Verification

- **Auth & Timing Safety** (`src/host/api/server.ts:186-205`): `Authorization: Bearer <token>` verified via SHA-256 + `crypto.timingSafeEqual`.
- **Rate Limiting & CORS** (`src/host/api/server.ts:1174-1225`): `SlidingWindowRateLimiter` on mutating routes; strict origin matching when `BANDORI_CORS_ORIGINS` is set.
- **WebSocket Bridge Auth** (`src/host/api/server.ts:17-18`): `/bridge/rs-stream` and `/bridge/ws` require per-boot random 64-hex loopback token (`x-bandori-bridge-token` or `?token=`).
- **Path Safety** (`src/host/assets/pathSafety.ts`, `src/host/assets/assetCache.ts`): all cached Bestdori assets enforce relative POSIX segments without `..` or control chars, single-flight dedup, atomic writes, and SPA-HTML rejection.
- **Clean-Room & Secret Hygiene**: `.gitignore` excludes `cache/`, `output/`, `dist/`, `out-host/`, `target/`, `*.node`, `.env`, `config.yaml`, `*.mp4`, `*.mp3`, `*.wav`, `*.moc*`, `*.mtn`, `*.asset`, `live2d*.min.js`, `*.ttf`, `*.otf`. `THIRD_PARTY_NOTICES.md` documents MIT dependencies and operator-supplied proprietary/OFL components. `OPPOSans-R.ttf` is never referenced or bundled.

---

## 3. Module-by-Module Status Matrix

| Subsystem | Path | Status | Verification |
| --- | --- | --- | --- |
| Shared IR & Zod Schemas | `src/common/` | Complete | `common-contracts.test.ts` (48/48) |
| Bands, Characters & GBP Importer | `src/common/bandori/` | Complete (mid-ep costume P1) | `bandori-importer.test.ts` (29/29) + 54/54 live GBP eps |
| Bestdori Client & Live2D Resolver | `src/host/assets/` | Complete | `assets.test.ts` (38/38) + live `036`/`341`/`338`/`bg00455`/`04_Nobiri` |
| SQ8 Vector RAG + 3-Stage AI + Linter | `src/host/rag/`, `src/host/ai/` | Complete | `rag-and-ai.test.ts` (55/55) + 54-ep lint audit |
| Config, Chromium Pool & TTS | `src/host/config/`, `pool/`, `tts/` | Complete | `host-infra.test.ts` (31/31) |
| REST + SSE API Server | `src/host/api/` | Complete | `host-api.test.ts` (10/10) |
| Export Primitives & Rust Workspace | `src/host/export/`, `native/bandori-export-rs/` | Complete (`adapter.ts` P0) | `export.test.ts` (40/40) + `cargo test` (205/205) |
| Renderer, Theme & Live2D Stage | `src/renderer/` | Complete (`move` slide P1) | `renderer.test.ts` (55/55) + Chrome 159 visual check (6 frames + MP4) |
| Host Entrypoint Export Wiring | `src/host/main.ts` | Partial (`adapter.ts` missing) | Boots cleanly; `POST /api/v1/export` → `503 missing_sdk` |
| Docker & CI | `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml` | Patched (`chromium` shim P1) | Static audit; `docker build` not executed on host |
