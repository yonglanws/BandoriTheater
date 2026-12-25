# 00 — BandoriTheater Master Architecture Blueprint & Shared Contracts

> **Status**: Authoritative build contract (Phase 0 lock) synthesized from verified research docs [`01`](01-sekai-theater-architecture.md)–[`05`](05-bandori-official-story-grammar.md) and live npm/toolchain checks (`2026-12-25`).
> **Scope**: Clean-room, headless BanG Dream! / MyGO!!!!! / Ave Mujica **16:9** story video generator built with strict TypeScript, Vite 7, PixiJS 7 + Cubism 2.1 Live2D, Node.js 24 Host, and Rust (`edition = "2024"`, `napi-rs`) native exporter (`native/bandori-export-rs/`).
> **License**: Original clean-room **MIT** code. Zero code copied from MSST (**GPL-3.0**), OurNotes (**AGPL-3.0-only**; Section 7 exception excludes Node/server/native/modified code), or `webgal-mygo` (**MPL-2.0**). Zero bundled Live2D SDKs or BanG Dream! copyrighted media.

---

## 1. Key Verified Decisions & Stack Versions

### 1.1 Resolved Dependency Matrix (Live `npm.cmd view` Checked `2026-12-25`)

| Package / Tool | Pinned Version | Peer / Compatibility Verification | Critical Note |
| --- | --- | --- | --- |
| Node.js | `>=22.0.0` (local: **`v24.18.0`**, npm **`11.16.0`**) | Matches `@types/node@^24.19.5` | Always invoke `npm.cmd` / `npx.cmd` in PowerShell 5.1 |
| Rust / Cargo | `rust-version = "1.98"` (local: **`1.98.1`**) | `edition = "2024"`, `resolver = "3"` | Pin `1.98` in CI/Docker too |
| `pixi.js` | **`7.4.3`** | Latest v7 (`8.24.0` exists, do NOT use yet) | Logical stage `1280×720`, output scale `1.5×` (`1920×1080`) or `1.0×` (`1280×720`) |
| `pixi-live2d-display-lipsyncpatch` | **`^0.5.0-ls-8`** (MIT) | `peerDependencies: { "pixi.js": "^7.0.0" }`, exports `.`, `./cubism2`, `./cubism4`, `./extra`, **no forced `@pixi/sound` dep** | **Chosen Live2D plugin.** Import strictly via `/cubism2` for GBP `.moc` (`b"moc\x0b"`). *(Rejected: `pixi-live2d-display@0.4.0` requires `@pixi/* ^6` — incompatible with PixiJS 7/8! Alternative: `pixi-live2d-display-advanced@^1.1.0` [MIT, requires `@pixi/sound ^5.2.3`]; `untitled-pixi-live2d-engine@1.5.3` targets PixiJS v8.)* |
| `@pixi/unsafe-eval` | **`^7.4.3`** | PixiJS v7 CSP/eval helper | Safe under restricted headless contexts |
| `@sinonjs/fake-timers` | **`^15.5.0`** | VirtualClock 60 Hz deterministic stepping | Always capture `realNow` & `nativeSetTimeout` before `install()` |
| `fontfaceobserver` | **`^2.3.0`** | Font readiness before first capture | Warm `"あア漢한Aa0"` before frame 0 / WebCodecs probe |
| `mp4-muxer` | **`^5.2.2`** | Optional WebCodecs streaming MP4 muxer | Chunked `16 MiB`, BT.709 `colr(nclx)` |
| `express` / `@types/express` | **`^5.3.0`** / **`^5.0.6`** | Express 5 path rules (`{*path}`, NOT `*`) | `express.json({ limit: '50mb' })` |
| `ws` / `@types/ws` | **`^8.23.4`** / **`^8.18.2`** | Host `/bridge/ws` JSON control hub | Binary video pipe goes to Rust `/bridge/rs-stream` |
| `zod` | **`^4.6.7`** | **Zod v4 API** (`z.record(k, v)`, `.issues`) | Single runtime schema validator across host/shared/AI |
| `js-yaml` / `@types/js-yaml` | **`^4.1.0`** / **`^4.0.9`** | Matching v4 types (`5.6.1` exists; avoid type drift) | Config loader (`config.yaml`) |
| `tslog` | **`^5.5.1`** | Structured JSON logging | Never log secrets/API keys/tokens |
| `ffmpeg-static` | **`^5.3.0`** | Fallback FFmpeg binary (no `h264_nvenc`!) | Linux/NVENC production sets `BANDORI_FFMPEG_PATH=/usr/bin/ffmpeg` |
| `typescript` | **`^5.9.3`** | **CRITICAL:** `typescript-eslint@8.77.0` requires `>=4.8.4 <6.1.0` — **do NOT install `typescript@7.1.2`!** | `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: false` |
| `vite` | **`^7.3.8`** | Stable Vite 7 (`8.4.6` exists; keep v7 for plugin stability) | Builds `src/renderer/` → `out/renderer/` |
| `vitest` | **`^5.1.2`** | `peerDependencies: { "vite": "^6.4.0 \|\| ^7.0.0 \|\| ^8.0.0", "@types/node": "^22 \|\| >=24" }` | Runs `.test.ts` across all packages cleanly |
| `eslint` / `@eslint/js` | **`^9.39.5`** / **`^9.39.5`** | Pair matching ESLint 9 majors (avoid mixing 9 & 10) | Plus `typescript-eslint@^8.77.0`, `globals@^17.15.1` |
| `prettier` | **`^3.10.3`** | Code formatting (`format` / `format:check`) | Ignore `native/`, `cache/`, `out/`, `out-host/` |
| `@napi-rs/cli` | **`^3.13.0`** (optional devDep) | Node `^20.17.0 \|\| ^22.13.0 \|\| >=23.5.0` | Optional cross-target packaging; default build uses `cargo build --release --workspace` + copy to `bandori-export-napi.node` |
| Rust crates (`Cargo.toml`) | `serde="1.0.230"`, `serde_json="1.0.157"`, `rayon="1.12.0"`, `symphonia="0.5"`, `tungstenite="0.24"`, `napi="2"`, `napi-derive="2"`, `napi-build="2"` | Proven stable APIs (latest on crates.io checked: `napi 3.18`, `symphonia 0.6.1`, `tungstenite 0.30.0` — stay on 2 / 0.5 / 0.24 to avoid breaking churn in v1) | `symphonia` features: `mp3,pcm,wav,ogg,vorbis,aac,isomp4`; `napi` features: `napi8,async,serde-json` |

### 1.2 Live2D Cubism 2.1 Compatibility Mandate

From verified byte-level proofs (`04-bandori-assets-and-live2d.md` §3.1):
- **100% of Bestdori GBP Live2D models (2017 classic, 2023 MyGO!!!!!, 2023 Ave Mujica, late-2026 Event 350) are Cubism 2.1 (`b"moc\x0b"`, version `0x0B`), NOT `.moc3`.**
- Primary runtime: **`pixi-live2d-display-lipsyncpatch/cubism2`** + external `cache/sdk/live2d.min.js` (NOT bundled in git).
- **Independent runtime loading**: NEVER replicate `webgal-mygo`'s `live2d2dAvailable && live2d4Available` bug (`03` §3.3). Cubism 2.1 initializes standalone; optional Cubism 4/5 adapter (`b"MOC3"`) is lazy-loaded only when a `.moc3` magic header is detected AND `cubism4SdkPath` is configured.
- **Cubism 2.1 specifics**:
  - Enable `legacyExpressionBlendMode = true` for GBP `.exp.json` fidelity.
  - Mouth parameter: `PARAM_MOUTH_OPEN_Y` (Cubism 2) vs `ParamMouthOpenY` (Cubism 4) — driven directly in `beforeModelUpdate` from deterministic 60 Hz PCM RMS envelope (or text-pseudo table), never live `AnalyserNode`.
  - Disable MSST's Cubism-4-only `CubismWebGL2Optimizer` and `setModelColor` assumptions for `.moc` models; wrap ambient/dimming tint cleanly via Pixi `ColorMatrixFilter` fallback (or sprite tint for backgrounds) while caching filter instances to avoid GC.
  - Handle model-local `.mtn` overrides over `{id}_general/`, cross-bundle `texture_00.png` / `texture_01.png`, and `idle` vs `idle01` per model manifest.
  - Do NOT hardcode `model.moc` / `physics.json` filenames; keep original asset filenames referenced by synthesized `model.synthesized.json`.

### 1.3 Local Windows Environment & Chromium Launch Strategy

Verified on `2026-12-25` (Windows PowerShell 5.1):
- **Node / npm**: `v24.18.0` / `11.16.0`
- **Rust / Cargo**: `1.98.1` / `1.98.1`
- **Playwright**: Not needed as a runtime dependency! Direct Chromium binaries already exist locally:
  - System Chrome: `C:\Program Files\Google\Chrome\Application\chrome.exe` (`v159.0.8154.113`)
  - Playwright full Chromium: `%LOCALAPPDATA%\ms-playwright\chromium-1243\chrome-win64\chrome.exe` (`v153.0.8010.12`)
  - System Edge: `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
  - *(Note: `ffmpeg` is NOT on `PATH`; Playwright's `ffmpeg-1011\ffmpeg-win64.exe` (`n7.0.1-playwright-build-1011`) exists locally for manual smoke tests, while the app resolves `BANDORI_FFMPEG_PATH` → `ffmpeg-static` → `PATH`.)*
- **Direct Chromium launch strategy (zero Playwright CDP sniffing)**:
  1. Binary discovery order: `BANDORI_CHROME_PATH` → `%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win64\chrome.exe` (or Linux `/ms-playwright/chromium-*/chrome-linux{,64}/chrome` — **NEVER `chromium_headless_shell`**) → Chrome → Edge → Linux `chromium`/`google-chrome`.
  2. Spawn with isolated `--user-data-dir=<tmp>/bandori-chrome-*`, `--headless=new`, `--remote-debugging-port=0`, `--remote-debugging-address=127.0.0.1`, `--autoplay-policy=no-user-gesture-required`, `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--mute-audio`, `--force-color-profile=srgb`, `--ignore-gpu-blocklist`, `--enable-gpu-rasterization`, `--enable-zero-copy`, `--disable-gpu-vsync`, `--disable-features=LocalNetworkAccessChecks`, `--disk-cache-size=1048576`, `--media-cache-size=1048576`, `--disable-gpu-shader-disk-cache`, plus Linux `--no-sandbox` and conditional `--disable-dev-shm-usage`.
  3. **Single `/dev/shm` threshold**: On Linux only, `fs.statfsSync('/dev/shm')`; append `--disable-dev-shm-usage` ONLY if total `< config.render.devShmMinMb` (**`256 MiB`** default) or stat fails. *(Fixes OurNotes' `512` vs `256` drift.)*
  4. Parse stderr regex `/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//`; create/close targets exclusively via **HTTP-only DevTools** (`PUT /json/new?<url>`, `GET /json/close/<id>`). **NO `Network.enable`, NO CDP screenshot loop, NO `page.evaluate()` in production export.**
  5. Race job promise against `proc.on('exit')` so browser crashes fail fast (`< 5 s`), shutdown `SIGTERM` → `3 s` → `SIGKILL`.

---

## 2. Architecture Overview & Exact Module Tree

```mermaid
flowchart LR
  User["HTTP / SSE Client"] --> Host["Node Host (express 5, :9882)"]
  Host --> Assets["Assets Resolver (Bestdori cn→jp→en→tw→kr, cache/)"]
  Host --> AI["AI Harness + SQ8 RAG ('BDTH') + BandoriOfficialLinter"]
  Host --> Pool["RenderPool (Direct Chromium HTTP-only DevTools)"]
  Pool --> Page["Vite + PixiJS 7 + Cubism 2.1 Renderer (60 Hz VirtualClock)"]
  Page -- "JSON control /bridge/ws" --> Host
  Page -- "GPU BT.709 NV12/I420 4-slot PBO\n16B LE /bridge/rs-stream" --> RustBridge["bandori-bridge (WS, ephemeral port)"]
  Host -- "NAPI-RS (fallback: CLI)" --> RustNapi["bandori-export-napi.node"]
  RustBridge --> Pipe["bandori-encode (QUEUED_FRAMES=8, PipeBuf::Shared)"]
  RustNapi --> Audio["bandori-audio (48 kHz mix + duck + 60 Hz RMS lipsync)"]
  Pipe --> FFmpeg["FFmpeg (QSV/VAAPI/NVENC/AMF/x264 BT.709)"]
  Audio --> FFmpeg
  FFmpeg --> Out["output/*.mp4 + .log.json + .report.txt"]
```

### 2.1 Canonical Directory & File Tree

```text
BandoriTheater/
├── package.json
├── package-lock.json
├── tsconfig.base.json
├── tsconfig.node.json                 # Host + shared -> out-host/ (CJS ES2022, strict)
├── tsconfig.web.json                  # Renderer + shared -> Vite (ESNext bundler, strict)
├── vite.config.ts                     # root: src/renderer, outDir: out/renderer, assetsInlineLimit: 0
├── vitest.config.ts
├── eslint.config.mjs                  # ESLint 9 flat config + typescript-eslint 8
├── .prettierrc.json
├── .gitignore
├── config.example.yaml
├── .env.example
├── LICENSE                            # MIT (original clean-room code)
├── THIRD_PARTY_NOTICES.md             # Attribution notes & asset/SDK boundaries
├── Dockerfile                         # Playwright noble base + Rust 1.98 + FFmpeg + MALLOC_ARENA_MAX=2
├── docker-compose.yml                 # init:true, shm_size:2gb, stop_grace_period:150s
├── docker-compose.intel.yml           # /dev/dri + iHD + video/render
├── docker-compose.nvidia.yml          # GPU reservations
├── docker/entrypoint.sh               # Full-Chromium discovery + GPU profile + secret-safe banner
├── docs/research/
│   ├── 00-blueprint.md                # THIS FILE
│   └── 01..05-*.md                    # Verified research reports (read-only)
├── scripts/
│   ├── build-rust-exporter.mjs        # Builds cargo workspace + copies cdylib -> bandori-export-napi.node
│   ├── fetch-dev-assets.mjs           # Interactive/explicit local SDK/font placement helper (never runs in CI)
│   └── verify-blueprint.mjs           # Smoke contract check
├── native/bandori-export-rs/          # Rust edition 2024, MSRV 1.98, 6-crate workspace
│   ├── Cargo.toml
│   ├── Cargo.lock
│   └── crates/
│       ├── bandori-core/              # 60 Hz timing, StoryPlan baking, static spans, segment splitting, ffconcat
│       ├── bandori-audio/             # symphonia decode, 48 kHz mix, ducking (clamped!), 60 Hz RMS lipsync
│       ├── bandori-encode/            # hardware.rs, color.rs, pipe.rs (QUEUED_FRAMES=8), segments.rs
│       ├── bandori-bridge/            # tungstenite WS /bridge/rs-stream 16B LE kinds 1–4 + x-bandori-bridge-token
│       ├── bandori-cli/               # Standalone CLI (1-line JSON stdout, parity with NAPI)
│       └── bandori-napi/              # napi-rs cdylib -> bandori-export-napi.node
├── personas/bandori/                  # Original clean-room YAML-frontmattered personas (45 chars, 9 bands)
└── src/
    ├── shared/                        # PHASE 0 LOCKED CONTRACTS (imported by host, assets, ai, renderer)
    │   ├── index.ts
    │   ├── storySchema.ts             # Zod v4 StoryScript IR, 16 GBP fx types, camera cmds, GBP types
    │   ├── assetSchema.ts             # Zod v4 AssetCatalog schemas (bands/chars/outfits/bg/bgm/se/models)
    │   ├── configSchema.ts            # Zod v4 Config YAML + BANDORI_* env defaults
    │   ├── bridgeProtocol.ts          # window.__BANDORI_THEATER__, 16B LE header, WS ops, API DTOs
    │   ├── rustTypes.ts               # NAPI-RS TypeScript interface & defaults
    │   ├── timing.ts                  # STORY_FPS=60, framesForSeconds (f32), storyStepsForVideoFrame
    │   └── pathUtils.ts               # path.posix slash normalization, safeId checks
    ├── assets/                        # Owner: assets-builder
    │   ├── index.ts
    │   ├── httpClient.ts              # Polite limiter (3 conc / 200ms), backoff+jitter, circuit breaker, SPA 200 guard
    │   ├── regionFallback.ts          # cn->jp->en->tw->kr pinned-per-bundle resolver
    │   ├── aveMujicaOverlay.ts        # IDs 337..341 -> bandId 46 (verified .moc names + colors)
    │   ├── bestdoriApi.ts             # bands/characters/costumes/events/songs/explorer fetchers
    │   ├── buildDataResolver.ts       # buildData.asset cross-bundle parser + model.synthesized.json builder
    │   ├── catalogBuilder.ts          # Builds characters/outfits/backgrounds/bgm/se/models JSONs
    │   ├── assetCache.ts              # Atomic .part->rename, magic-byte validation, single-flight locks, {id}_general dedup
    │   ├── gbpScenarioIo.ts           # Native GBP 19-key Base parser/importer & exporter + guards
    │   ├── mediaProbe.ts              # PNG/JPEG/MP3 header validation & Xing duration probe
    │   └── __tests__/                 # *.test.ts (incl. 48-file scratch parser check if present, mocked fixtures in CI)
    ├── rag-ai/                        # Owner: rag-ai-builder
    │   ├── index.ts
    │   ├── rag/
    │   │   ├── vectorIndex.ts         # 'BDTH' SQ8 contiguous Int8Array slab + Float32Array scales
    │   │   ├── embeddingClient.ts     # L2-norm OpenAI-compatible embeddings + LRU cache
    │   │   ├── rerankClient.ts        # Logit sigmoid calibration + 400/422 inline fallback
    │   │   ├── storyCorpus.ts         # Dual chunking (scene + 6–8 line banter), CN/JP entity bridge, dedup
    │   │   └── retriever.ts           # BM25/CJK-bigram + SQ8 + RRF (k=60) + facet isolation + adaptive cutoff
    │   ├── ai/
    │   │   ├── llmClient.ts           # chainFor(stage), prompt caching, jsonMode auto, truncated JSON salvage
    │   │   ├── personas.ts            # YAML-frontmattered loader + tiered budgets + OOC checker
    │   │   ├── castIntent.ts          # longest-first absentRanges masking, EXPLICIT_OUTFIT_RULES, NO_BGM_REQUEST_RE
    │   │   ├── promptBuilder.ts       # Voice styles, GBP official targets, staging rules, catalog view budget
    │   │   ├── storyHarness.ts        # 3-phase writer (explore -> isolated dialogue -> verbatim-locked directing)
    │   │   ├── cameraDirector.ts      # Auto smooth durations, explicit 0, blocking pull-back, syncCloseSafeFraming
    │   │   ├── officialLinter.ts      # 19 corpus-derived BandoriOfficialLinter rules + deterministic repair
    │   │   ├── dialogueLinter.ts      # Anti-cliché, cadence, address/honorific, pronoun, OOC linter
    │   │   ├── irodoriControl.ts      # Caption sanitizer, lone-sokuon map, 15% specialScene cap, speed clamp
    │   │   └── repairLoop.ts          # Max 2–3 targeted LLM repair passes on ERROR lines
    │   └── __tests__/
    ├── renderer/                      # Owner: renderer-builder
    │   ├── index.html                 # Vite entry (NO inline Live2D SDK committed; loaded from /sdk/)
    │   ├── src/
    │   │   ├── main.ts                # Bootstrap, font warm, bridge install, window.__BANDORI_THEATER__
    │   │   ├── bridgeClient.ts        # /bridge/ws JSON control + /bridge/invoke + BinaryWsClient (/bridge/rs-stream)
    │   │   ├── virtualClock.ts        # 60 Hz fake-timers, heap-scan bypass, MessageChannel yield, cap 1024
    │   │   ├── app.ts                 # PixiJS 7 stage (1280×720 logical, scale 1.5x/1.0x), layer stack, signature
    │   │   ├── live2d/
    │   │   │   ├── adapter.ts         # Magic-byte dispatcher (b'moc\x0b' -> Cubism 2.1, optional b'MOC3' -> Cubism 4)
    │   │   │   ├── cubism2Model.ts    # pixi-live2d-display-lipsyncpatch/cubism2, legacy blend, PARAM_MOUTH_OPEN_Y
    │   │   │   ├── blinkAndBreath.ts  # Deterministic VirtualClock blink & breath
    │   │   │   └── lipSync.ts         # 60 Hz PCM RMS envelope + text pseudo fallback + lipSyncMode 0/1/2
    │   │   ├── layers/
    │   │   │   ├── backgroundLayer.ts # 1024×1024 anamorphic un-squeeze + crossfade + sprite tint
    │   │   │   ├── modelLayer.ts      # 5-slot GBP staging + ev346 ±95px offsets + speaker lift/dimming
    │   │   │   ├── uiLayer.ts         # Clean-room GBP dialogue box, band-colored nameplate, SVG star, telop, choice, titleCard, emotionIcon
    │   │   │   ├── effectLayer.ts     # All 16 specialEffectData handlers + vignette/sepia/flashback/fade/wipe/shake
    │   │   │   └── filters.ts         # Pixi shaders (vignette, flashback, sepia, blur, shockwave parameterized center)
    │   │   ├── camera/
    │   │   │   └── cameraController.ts # Focus/Zoom/PanV2/Track/Shake/Dolly, easeFor, fieldRotation Y reset
    │   │   ├── capture/
    │   │   │   ├── gpuYuv420.ts       # Same-context WebGL2 BT.709 branchless I420 & NV12, 4-slot PBO, NO flush in fence wait
    │   │   │   ├── frameSink.ts       # Rust WS pipe (kinds 2/3/4) + HTTP fallback + static-frame signature repeat
    │   │   │   └── webCodecsSink.ts   # Optional hardware WebCodecs probe & mp4-muxer (kind 1)
    │   │   ├── playback/
    │   │   │   └── timelinePlayer.ts  # Executes StoryScript IR on VirtualClock
    │   │   └── ui/
    │   │       └── designTokens.ts    # Clean-room tokens from doc 03 (1920×1080 & 1280×720)
    │   └── __tests__/
    └── host/                          # Owner: host-builder
        ├── main.ts                    # Entry, graceful drain (15s AI / 120s export), cleanup timer
        ├── config.ts                  # Precedence: BANDORI_* env > presets > YAML > .env > Zod defaults
        ├── logger.ts                  # tslog wrapper w/ secret redaction
        ├── pool/
        │   ├── directChromium.ts      # Direct HTTP-only DevTools launcher, single 256 MiB /dev/shm check
        │   └── renderPool.ts          # Worker selection, recycle (5/30), cgroup mem guardrail, crash race
        ├── bridge/
        │   ├── bridgeSecurity.ts      # 32B per-boot token, constantTimeEq, Origin strip, realpath containment
        │   ├── bridgeRoutes.ts        # /bridge/invoke, /bridge/bin, /bridge/rs-endpoint, /bridge/proxy/*, /sdk/*
        │   └── wsHub.ts               # /bridge/ws JSON control hub
        ├── export/
        │   ├── rustExporter.ts        # NAPI loader -> CLI fallback -> JS FFmpeg fallback
        │   ├── ffmpegFallback.ts      # Arg-array spawn, setparams=colorspace=bt709, VUI BSF retry
        │   ├── segmentCoordinator.ts  # 3-phase parallel segments (min 1800 fr, idle/(1+queuedPeers)>=2)
        │   ├── jobManager.ts          # Priority/FIFO queue, SSE event bus + Last-Event-ID ring buffer, cancel
        │   └── diagnostics.ts         # 3-file output: .log.json, .log, .report.txt
        ├── tts/
        │   ├── ttsClient.ts           # GPT-SoVITS + Irodori-TTS dual client + disk cache
        │   └── ttsLeaseManager.ts     # Global weight mutex (TTL 90s, idle 30s, acquire 180s)
        ├── api/
        │   ├── server.ts              # Express 5 server, Bearer SHA-256 timingSafeEqual, RL (10/60s), CORS
        │   ├── auth.ts                # Auth + error/path redaction helpers
        │   ├── sse.ts                 # SSE helper (text/event-stream, 15s heartbeat, resume)
        │   ├── routes/
        │   │   ├── healthRoutes.ts    # GET /api/v1/health
        │   │   ├── catalogRoutes.ts   # GET /api/v1/catalog/*, POST /api/v1/catalog/refresh
        │   │   ├── storyRoutes.ts     # POST /api/v1/story/{generate,revise,validate,import-gbp,export-gbp}, GET /:id
        │   │   ├── exportRoutes.ts    # POST /api/v1/export, GET /api/v1/jobs, /:id, /:id/events, /:id/cancel
        │   │   └── fileRoutes.ts      # GET /api/v1/files, /download/:filename (Range 206/416), /cleanup
        │   └── staticRoutes.ts        # Serves out/renderer/, cache/assets/, cache/sdk/, cache/fonts/ (realpath-guarded)
        └── __tests__/
```

---

## 3. Exact Shared Contract Specifications

All 5 builders import types/schemas strictly from `src/shared/`. Never redefine contract types inside a feature folder.

### 3.1 `StoryScript` IR (`src/shared/storySchema.ts`, Zod v4)

- **Format version**: `"bandori.story-script/1"`
- **Sentinels**:
  - `SILENCE_BGM = "00_Muon"` — in BandoriTheater IR, `bgm: null` means stop/fade-out BGM; native GBP importer maps `"00_Muon"` → `null` (preserving `fadeOutSec`), exporter emits `"00_Muon"`.
  - `DUO_SPEAKER_ID = 900000` — joint 2-character reaction (`windowDisplayName: "A・B"`, `motions[]` contains entries for both actors).
  - `NPC_OR_CHORUS_ID = 0` — unnamed NPC (`"担任"`) or 3–4 character chorus (`"燈・愛音・そよ"` / `"一同"`).
- **`lipSyncMode`**:
  - `0` = no voice / narration / unvoiced SFX beat (mouth closed)
  - `1` = normal spoken dialogue (lip-sync active)
  - `2` = internal monologue (`（…）` / `(...)` — voice plays, **mouth does NOT move**)
- **Stage Slots** (`StageSlot`):
  - `0` = `LeftOutside` (offscreen left origin for slide-in moves)
  - `1` = `FarLeft` *(extended 5-slot BandoriTheater staging; unused in raw GBP)*
  - `2` = `LeftEdge` (exit target)
  - `3` = `Left` (**GBP primary**)
  - `4` = `Center` (**GBP primary**)
  - `5` = `FarRight` *(extended 5-slot BandoriTheater staging; unused in raw GBP)*
  - `6` = `RightEdge` (exit target)
  - `7` = `Right` (**GBP primary**)
  - `8` = `RightOutside` (offscreen right)
  - Optional `offsetX?: number` (GBP `ev346` trio widening uses `-95` on slot `3`, `0` on slot `4`, `+95` on slot `7` in logical `1280×720` coordinates).

#### All 16 Official GBP `specialEffectData` Types (`GBP_EFFECT_TYPES`)

| `effectType` | Canonical IR Kind | Payload Fields | Default Duration (s) | Notes |
|---:|---|---|---:|---|
| `1` | `blackIn` | `duration` | `0.5` (`1.5` MyGO mood) | Fade in from black |
| `2` | `blackOut` | `duration` | `0.5` (`1.5` MyGO mood) | Fade out to black |
| `3` | `whiteIn` | `duration` | `0.5`–`1.0` | Fade in from white |
| `4` | `whiteOut` | `duration` | `1.0`–`1.5` | Fade out to white |
| `5` | `shakeScreen` | `duration`, `strength?` | `0.5` | Full-stage collision/impact bump |
| `6` | `shakeWindow` | `duration`, `strength?` | `0.5` | Dialogue window shock shake |
| `7` | `changeBackground` | `stringVal` (bundle), `stringValSub` (bgId), `duration` | `0` (or crossfade) | Swap scene background |
| `8` | `telop` | `stringVal` (localized location/time text), `duration` | `2.4` hold | GBP location/time banner |
| `9` | `flashbackIn` | `duration` | `0.5` | Sepia/monochrome + vignette reminiscence frame on |
| `10` | `flashbackOut` | `duration` | `0.5` | Reminiscence frame off |
| `11` | `reserved11` | raw fields preserved | `0` | Unused in 26-ep corpus; preserve on GBP round-trip |
| `12` | `transitionClear` | `duration` | `0` | Observed post-`BlackOut` clear cue (`band_mygo_041`); exact Unity enum unverified |
| `13` | `transitionReset` | `duration` | `0` | Observed post-`BlackOut` state reset (`ev307`); exact Unity enum unverified |
| `14` | `sceneOverlayReset` | `duration` | `0` | Observed async overlay/dimmer reset (`pt=0`); exact Unity enum unverified |
| `15` | `startEffectPrefab` | `stringVal` (name), `stringValSub` (`scenario/effects/{name}`), `animationTriggerName` | `0` | Starts prefab overlay (e.g. `reminiscence_frame02`, `lyrics_*`, `bgchange_*`, `snow01`) |
| `16` | `stopEffectPrefab` | same as `15` | `0` | Stops/exits prefab overlay |

#### Smooth Camera Commands (Additive Director Layer — Stripped on Native GBP `.asset` Export)

Adapted from NotesTheater (`02` §3.1–3.2), calibrated for **16:9** (`1280×720` logical):
- **Distance presets** (`CameraDistance`):
  `full: 0 (1.0x)`, `near: 1 (1.2x)`, `middle: 2 (1.4x)`, `far: 3 (1.8x)`, `close: 4 (2.8x)`, `very-close: 5 (4.0x)`, `macro: 6 (6.0x)`.
- **Auto transition durations (seconds)** (`CAMERA_DURATIONS`):
  ```ts
  export const CAMERA_DURATIONS = {
    FOCUS_MOVE: 0.5,       // stage position change camera follow
    FOCUS_PUSH: 0.35,      // zoom/push in (e.g. middle -> close)
    FOCUS_RETURN: 0.55,    // pull back (e.g. close -> middle/near)
    FOCUS_PAN: 0.5,        // same-distance lateral pan (wide/medium)
    FOCUS_CLOSE_PAN: 0.4,  // same-distance lateral cut-pan (close/very-close/macro)
    TRACK_DEFAULT: 0.5,    // standalone Track move fallback
    DOLLY_DEFAULT: 0.5,    // Dolly default (fixes MSST DollyZoom missing .default(500))
    SHAKE_DEFAULT: 0.5,    // deterministic UnityRandom/Mulberry32 shake
  } as const;
  ```
- **Easing enum**: `'OutQuad' | 'OutSine' | 'Linear' | 'OutQuint' | 'InOutSine' | 'InOutQuad'`.
  `easeFor(cmd, duration, explicit)`: keep `explicit` if provided; else `'Linear'` if `duration >= 4.0`, `'OutSine'` for `Zoom`/`PanV2` if `duration >= 0.8`, else `'OutQuad'`.
- **Explicit `0` hard-cut rule**: If `duration === 0` is explicitly passed on `Focus`, `Zoom`, `PanV2`, `Track`, or `Dolly`, emit a **hard cut** (NO auto-duration substitution; `keepZeroTrack` keeps paired `Track` at `0`). Auto-duration runs ONLY when `duration === undefined`.
- **Blocking off-screen pull-back**: Even if `noWait: true`, force `noWait = false` (blocking before next `say`) when `duration > 0` and: (a) next `say` speaker is off-frame (`|x - camX| > 0.7 * halfWidth`), (b) pulling back (`distance < prevDistance`), or (c) `layout` changes while `prevDistance >= close` or any newly staged actor is off-frame.
- **`syncCloseSafeFraming`**: When `distance >= close` (4) focusing a single actor, compute `minClearance = closeSafeHalfWidth(zoom, zoomMul, z) + 0.95` (world units normalized to stage width) and nudge adjacent non-focused actors outward smoothly; restore offset to `0` on pull-back.
- **`fieldRotation` Y reset**: Every `Focus` command MUST reset `fieldRotation.character.y = 0` and `fieldRotation.background.y = 0` so prior `PanV2` angles never leak.
- **Scene-boundary closure**: At scene cuts and episode end, deterministically close dangling `flashback`, `titleCard`, `effectPrefab`, `shake`, `vignette`, `blur`, and reset camera to `full`/`center` unless explicitly held.

#### Core `StoryScript` Schema Fields

```ts
export const StoryScriptSchema = z.object({
  format: z.literal('bandori.story-script/1'),
  id: z.string().min(1),
  title: z.string().min(1),
  language: z.enum(['cn', 'jp', 'en']).default('cn'),
  meta: z.object({
    bandIds: z.array(z.number().int()).default([]),
    era: z.enum(['classic', 'modern_s3', '2026', 'custom']).default('modern_s3'),
    source: z.enum(['ai', 'gbp_import', 'manual']).default('ai'),
    scenarioSceneId: z.string().optional(),
    storyType: z.number().int().default(0),
    targetDurationSec: z.number().positive().optional(),
    allowEnsembleWide: z.boolean().default(false),
    createdAt: z.string().optional(),
    prompt: z.string().optional(),
  }),
  appearCharacters: z.array(z.object({
    characterId: z.number().int().min(1),
    costumeType: z.string().min(1),          // e.g. "036_casual-2023", "341_school_winter-2023"
    displayName: z.string().optional(),
    bandId: z.number().int().optional(),
    accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  })),
  initial: z.object({
    bgId: z.string().min(1),                 // e.g. "bg01000"
    bgBundle: z.string().min(1),             // e.g. "bg/scenario100"
    bgm: z.string().nullable().default(null), // null == silence / "00_Muon"
    bgmVolume: z.number().min(0).max(1).default(1),
  }),
  beats: z.array(StoryBeatSchema).min(1),    // discriminated union on `kind`
});
```

`StoryBeatSchema` (`z.discriminatedUnion('kind', [...])`):
1. **`say`**: `{ kind: 'say', id, speakerId, displayName, body, lipSyncMode: 0|1|2, motions: [{ characterId, motionName, expressionName /* default 'default' */, timingSyncValue: 0, delaySec?: number }], voice?: { characterId, voiceId, volume, textOverride?, ttsCaption?, ttsSpeed?, ttsSpecialScene? }, closeWindow: boolean, hideWindowOnStart: boolean, inlineSound?: { seBundleName, se, volume }, offscreen?: boolean, waitAfterSec?: number }`
   *(Duo = `speakerId: 900000` with 2 `motions[]`; chorus/unnamed NPC = `speakerId: 0`; monologue `（…）` = `lipSyncMode: 2`.)*
2. **`layout`**: `{ kind: 'layout', id, layoutType: 0|1|2|3 /* 0=motion,1=move,2=appear,3=hide */, characterId, costumeType?, sideFrom: 0..8, sideTo: 0..8, sideFromOffsetX: number, sideToOffsetX: number, depthType: 0|1, moveSpeedType: 0|1|2, motionName?, expressionName?, delaySec: number, blocking: boolean }`
3. **`wait`**: `{ kind: 'wait', id, durationSec: number /* >= 0 */ }`
4. **`effect`**: `{ kind: 'effect', id, effectType: 1..16, stringVal, stringValSub, animationTriggerName, durationSec: number, blocking: boolean }`
5. **`sound`**: `{ kind: 'sound', id, channel: 'bgm'|'se', bgm: string|null /* null -> 00_Muon */, seBundleName?, se?, volume: number, durationSec: number, blocking: boolean }`
6. **`titleCard`**: `{ kind: 'titleCard', id, title, subtitle?, durationSec: number /* default 2.5 */, themeColor?, style: 'band'|'chapter'|'black' }` *(full-screen intro/episode card; additive Director directive)*
7. **`telop`**: `{ kind: 'telop', id, text, subtext?, durationSec: number /* default 2.4 */, position: 'top-left'|'center' }` *(maps 1:1 to GBP `effectType: 8` on export)*
8. **`choice`**: `{ kind: 'choice', id, options: [{ label, targetBeatId? }], selectedIndex: number /* auto-picked in headless video */, holdSec: number /* default 1.2 */, enterMs: 350 }` *(maps to `selectableData[]` + `actionType: 3` on export)*
9. **`emotionIcon`**: `{ kind: 'emotionIcon', id, characterId, icon: 'sweat'|'exclaim'|'question'|'heart'|'anger'|'sparkle'|'music'|'gloom'|'idea'|'dots', durationSec: number /* default 1.0 */, offsetX?: number, offsetY?: number }` *(procedural vector pop-in above head; additive)*
10. **`camera`**: `{ kind: 'camera', id, command: 'Focus'|'Zoom'|'PanV2'|'Track'|'Shake'|'Dolly', targetCharacterId?, targetSlot?: 0..8, distance?: 0..6, zoomMul?: number, panX?: number, panAngleDeg?: number, trackX?: number, dollyStrength?: number, shakeStrength?: number, durationSec?: number /* undefined=auto, 0=HARD CUT */, ease?: EaseName, noWait?: boolean, sharpBg?: boolean }`

#### Native GBP Import / Export Parity Rules
- Top-level `Base` carries all **19 verified keys**: `m_GameObject, m_Enabled, m_Script, m_Name, scenarioSceneId, storyType, appearCharacters, firstLayout, firstBgm, firstBackground, firstBackgroundBundleName, snippets, talkData, selectableData, layoutData, specialEffectData, soundData, needBundleNames, includeSoundDataBundleNames`.
- Parser **MUST**:
  - Reject Bestdori `200 text/html` SPA fallback before `JSON.parse`.
  - Skip `Scenarioareasample.asset`.
  - Deduplicate `event235` (`mygo_1st`) against `band/045` (`Scenarioband8-*`).
  - Bounds-check `actionType === 3` (`main001` dangling `referenceIndex: 0` with empty `selectableData[]`).
  - Support `characterId: 900000` (duo), `0` (NPC/chorus), `requirePlaySound: 1` (`band_mygo_020[21]`), `sideFromOffsetX/sideToOffsetX` (`ev346 ±95px`), `lipSyncMode: 0|1|2`, `"00_Muon"` silence, and `-2023` costume suffixes.
  - Convert GBP `progressType: 1` (blocking wait) into explicit transition durations on the IR timeline (preventing zero-gap collisions).
- Exporter **MUST**:
  - Strip additive `camera`, `titleCard`, `emotionIcon` beats cleanly.
  - Map `bgm: null` → `"00_Muon"`, `telop` → `effectType: 8`, `choice` → `selectableData[]` + `actionType: 3`.
  - Preserve `effectType: 11..14` raw values verbatim on round-trips.
  - Guarantee valid `0 <= referenceIndex < target.length` for every emitted snippet.

### 3.2 `AssetCatalog` JSON Schemas (`src/shared/assetSchema.ts`)

Region fallback order (server-side only — Bestdori has NO CORS!): **`["cn", "jp", "en", "tw", "kr"]`** (pin region per bundle; `kr` has `0` MyGO/Ave Mujica).

- **`LocalizedText`**: `{ jp: string; cn?: string; tw?: string; en?: string; kr?: string }`
- **`BandCatalogEntry`**: `{ id: number; name: LocalizedText; isMainPlayable: boolean; colorCode?: string; memberIds: number[] }` (covers 8 main bands + **`46` Ave Mujica** + combo units).
- **`CharacterCatalogEntry`**:
  `{ id: number /* 1..40, 337..341, 601 */; bandId: number; bandName: LocalizedText; name: LocalizedText & { displayCn: string }; colorCode: string; school?: string; yearClass?: string; part?: string; defaultOutfitKey: string; generalBundleKey: string; source: 'bestdori_api' | 'ave_mujica_overlay' }`
  - **Ave Mujica Overlay (verified in `04` §2.3)**:
    - `337` = 三角初華 / 三角初华 / Uika Misumi (`#BB9955`, `337_casual-2023`)
    - `338` = 若葉睦 / 若叶睦 / Mutsumi Wakaba (`#779977`, `338_casual-2023`)
    - `339` = 八幡海鈴 / 八幡海铃 / Umiri Yahata (`#335566`, `339_casual-2023`)
    - `340` = 祐天寺にゃむ / 祐天寺若麦 / Nyamu Yūtenji (`#AA4477`, `340_casual-2023`)
    - `341` = 豊川祥子 / 丰川祥子 / Sakiko Togawa (`#7799CC`, `341_casual-2023`)
- **`BuildDataAssetRef`**: `{ bundleName: string; fileName: string }`
- **`BuildDataManifest`** (parsed from `buildData.asset`'s `Base`, tolerant of Craft Egg typo `"praramGeneralA"`):
  `{ model: BuildDataAssetRef; physics?: BuildDataAssetRef; textures: BuildDataAssetRef[]; transition?: BuildDataAssetRef; motions: BuildDataAssetRef[]; expressions: BuildDataAssetRef[]; praramGeneralA?: Record<string, number>; paramLoop?: Record<string, number> }`
  *(Strip `.bytes` suffix from `model.fileName` and `motions[].fileName`; append `.png` if texture lacks extension; honor costume-local `.mtn` overrides over `{id}_general/`; handle `338_casual-2023` shipping both sheets locally.)*
- **`OutfitCatalogEntry`**:
  `{ bundleKey: string; characterId: number; region: RegionTag; runtime: 'cubism2' | 'cubism4'; names: LocalizedText; category: 'school_winter'|'school_summer'|'casual'|'live'|'event'|'collab'|'special'; occasionTags: string[]; visualSummary: string; hasPhysics: boolean; mocFile: string; modelManifestPath: string }`
- **`ModelManifestEntry`** (`cache/catalog/models/{bundleKey}.json`):
  `{ bundleKey: string; characterId: number; region: RegionTag; runtime: 'cubism2' | 'cubism4'; mocFile: string; physicsFile?: string; textures: Array<{ bundleName: string; fileName: string; localPath: string }>; motions: string[]; motionOverrides: string[]; expressions: string[]; idleExpressionName: string /* 'idle' | 'idle01' | first match */; synthesizedModelJsonPath: string }`
- **`BackgroundCatalogEntry`**:
  `{ bgId: string; bundleKey: string; region: RegionTag; locationGroup: string; labelCn: string; timeOfDay: 'day'|'evening'|'night'|'indoor'|'abstract'; indoor: boolean; moodTags: string[]; width: number /* 1024 */; height: number /* 1024 */; anamorphic: boolean /* true for 1024×1024 GBP BGs */; displayAspectRatio: number /* default 16/9, calibrated against bg00001 clock & bg01000 RiNG */; variantIds?: Partial<Record<'day'|'evening'|'night', string>> }`
- **`BgmCatalogEntry`**:
  `{ id: string; kind: 'scenario'|'song'; bundlePath: string; fileName: string /* exact explorer casing! */; region: RegionTag; title: LocalizedText; bandId?: number; durationSec: number; sampleRateHz: 32000 | 48000; moodTags: string[]; intensity: 1|2|3|4|5; loopPolicy: 'crossfade_loop'|'play_once'; isSilenceSentinel: boolean /* true for 00_muon */ }`
- **`SeCatalogEntry`**:
  `{ id: string /* "{seBundleName}:{seName}" */; seBundleName: string; seName: string; fileName: string; region: RegionTag; category: 'door'|'footsteps'|'school'|'instrument'|'phone'|'crowd'|'ambient'|'ui'; descriptionCn: string; durationSec: number; ambientLoopable: boolean }`

**Cache layout (`cache/`)**: `manifests/{api,explorer,overrides}/`, `catalog/{bands,characters,outfits,backgrounds,bgm,se}.json`, `catalog/models/{bundleKey}.json`, `assets/live2d/chara/{bundleKey}/` + deduplicated `{id}_general/`, `assets/bg/scenario{N}/`, `assets/sound/{scenario_bgm,bgm,se,voice}/`, `assets/scenario/{region}/{category}/{bundle}/`, `sdk/live2d.min.js`, `fonts/JiangChengYuanTi_500W.ttf`, `rag/bdth-<modelSlug>-<dims>d/`.

### 3.3 Host ↔ Renderer Bridge (`window.__BANDORI_THEATER__`) & `/bridge/rs-stream`

#### `window.__BANDORI_THEATER__` (Page-Side Controller API)

Used directly by the `/bridge/ws` JSON handler under Direct Chromium AND callable from interactive preview / Playwright fallback tests:

```ts
export interface BandoriTheaterBridge {
  readonly version: '1';
  readonly ready: boolean;
  init(opts: {
    width: number;
    height: number;
    fps: number;              // encode FPS (24/25/30/60); VirtualClock always 60 Hz internal
    pboRingSize: number;      // clamped [2, 4], default 4
    cubism2SdkUrl: string;    // e.g. "/sdk/live2d.min.js"
    cubism4SdkUrl?: string;
    fontUrl: string;          // e.g. "/fonts/JiangChengYuanTi_500W.ttf"
    bridgeToken: string;      // passed via query param / boot payload
    rsStreamUrl?: string;     // e.g. "ws://127.0.0.1:<ephemeral>/bridge/rs-stream"
    preferredPixelFormat: 'nv12' | 'yuv420p';
  }): Promise<{ webglRenderer: string; cubism2Loaded: boolean; cubism4Loaded: boolean }>;
  loadStory(story: StoryScript, resolvedAssets: ResolvedAssetMap): Promise<{ estimatedFrames: number }>;
  prepareFrame(videoFrameIndex: number): Promise<void>;
  stepFrames(storySteps: number): Promise<{ storyFrame: number; storyMs: number }>;
  captureFrame(videoFrameIndex: number, forceKeyframe?: boolean): Promise<{ repeated: boolean; bytes: number }>;
  renderToEnd(job: RenderJobPayload): Promise<RenderSummary>;
  getStaticSceneSignature(): string;
  getState(): { phase: string; storyFrame: number; videoFrame: number; totalVideoFrames: number; lastError?: string };
  getDiagnostics(): RendererDiagnostics;
  abort(reason?: string): Promise<void>;
  dispose(): Promise<void>;
}
```

#### `/bridge/rs-stream` Binary WebSocket Protocol (`native/bandori-export-rs/crates/bandori-bridge`)

- **Bind**: `127.0.0.1:0` (ephemeral port). Dynamically **rejects `server.port`** (default `9882`)!
- **Auth**: Header **`x-bandori-bridge-token`** (or `?token=<hex>`) checked via `constant_time_eq` against random 32-byte hex generated per host boot. Strips Origin; loopback only; path restricted to `/bridge/rs-stream`.
- **16-byte Little-Endian Binary Header**:

| Byte Offset | Type | Field | Meaning |
| --- | --- | --- | --- |
| `0..4` | `u32 LE` | `streamId` | Pipe or file stream ID allocated by `open-pipe` / `open-file` |
| `4` | `u8` | `kind` | **`1`** `WRITE_FILE_AT`, **`2`** `PIPE_FRAME`, **`3`** `REPEAT_FRAME`, **`4`** `PIPE_FRAME_CHUNK` |
| `5` | `u8` | `flags` | `kind=2`: bit `0x02` = `PIPE_FLAG_DEDUP` (copy-hash path; default `0` = zero-copy `Arc`); `kind=4`: `0x01` = `CHUNK_FLAG_LAST`, `0x02` = `CHUNK_FLAG_FIRST` |
| `6..8` | `u16 LE` | `reserved` | Always `0` |
| `8..16` | `u64 LE` | `offsetOrCountOrSeq` | `kind=1`: byte offset (`u64::MAX` = append); `kind=2/3`: repeat count (`>=1`); `kind=4`: chunk sequence `seq` |
| `16..` | `[u8]` | `payload` | `kind=1`: MP4 bytes; `kind=2`: raw NV12/I420 frame; `kind=3`: empty (`0` bytes); `kind=4`: slice (e.g. `32 KB`) |

- **JSON control ops** (same WS): `ping`, `open-file`, `open-pipe` (returns `streamId`, 32-hex `pipeToken`, `frameBytes`; defaults **`crf: 30`**, **`dedup: true`**), `attach-pipe`, `repeat-frame`, `close`, `abort`. Server emits `{ op: 'async-error', streamId, message }` on async write failure so client ack queues stay aligned.
- **Transport defaults**: Single WS full-frame `kind=2` + `kind=3` (Direct Chromium peak ~`291 fps` vs `253 fps` 2× Worker chunked); `kind=4` kept for Playwright fallback or `BANDORI_WORKER_PIPE=1`. Client `BinaryWsClient` captures `nativeSetTimeout` at module load; `highWater = 32 MiB`, `lowWater = 16 MiB`.

### 3.4 Host ↔ Rust NAPI-RS API (`native/bandori-export-rs`, `src/shared/rustTypes.ts`)

Both `bandori-napi` (`bandori-export-napi.node`, camelCase) and `bandori-cli` (`bandori-export-rs`, kebab-case, 1-line JSON stdout) expose identical semantics. **Single source of truth defaults**: `crf: 30`, `dedup: true`, `queuedFrames: 8`, `recycleSlots: 10`, `sampleRate: 48000`, `channels: 2`.

```ts
export type PipeFormat = 'yuv420p' | 'nv12' | 'rgba' | 'mjpeg';
export type EncoderBackend = 'auto' | 'nvidia' | 'intel' | 'amd' | 'videotoolbox' | 'cpu';

export interface BandoriNativeAddon {
  version(): string;
  probeEncoders(ffmpegPath?: string): EncoderProbeResult[]; // OnceLock cache keyed by (ffmpeg, codec, backend, lp, vaapiDev)
  planSegments(rangeJson: string, jobs: number): string;     // MIN_SEGMENT_FRAMES=300, enforces jobs >= 1
  bakeStoryPlan(storyJson: string): string;                  // 60 Hz StoryPlan timeline JSON
  analyzeStaticSpansJson(planJson: string): string;          // BlackoutCovered / Wait / IdleHold spans
  computeLipSyncFromPcm(pcm: Buffer, sampleRate: number, fps: number): number[];
  computeLipSyncFromFile(path: string, fps: number): number[];
  computeLipSyncFromBytes(bytes: Buffer, ext: string, fps: number): number[];
  openPipeSession(optsJson: string): number;                 // returns sessionHandle (defaults crf=30, dedup=true)
  writePipeFrameAsync(handle: number, frame: Buffer, repeatCount?: number): Promise<number>;
  repeatPipeFrameAsync(handle: number, count: number): Promise<number>;
  finishPipeSessionAsync(handle: number): Promise<string>;   // atomic *.partial.mp4 -> rename + report JSON
  abortPipeSession(handle: number): boolean;                 // lock-free PipeAbortHandle::abort_now() BEFORE mutex
  startBridgeServer(optsJson: string): BridgeServerInfo;     // rejects host API port; constant-time token check
  getBridgeServerInfo(): BridgeServerInfo | null;
  stopBridgeServer(): boolean;
  mixAudioPlanAsync(planJson: string, outPath: string): Promise<string>;
  mixWavAsync(specJson: string, outPath: string): Promise<string>;
  runRemuxAsync(specJson: string): Promise<string>;          // BT.709 VUI BSF + maxOutputMbps gate
  concatSegmentsAsync(specJson: string): Promise<string>;    // lossless ffconcat -c:v copy + VUI BSF + AAC mux
}
```

**Mandatory Rust invariants**:
- **Hardware flags**: Intel QSV `-preset veryfast -async_depth 4 [-low_power 1] -global_quality {qp}` (`nv12`); VAAPI `[-low_power 1] -rc_mode CQP -qp {qp}` with `filter_chain_for_input` skipping redundant `format=nv12` when input is already `nv12`; NVENC `-preset p4 -rc vbr -cq {qp} -b:v 0`; AMF `-rc cqp -qp_i {qp} -qp_p {qp}`; SW `libx264` (`veryfast`, `aq-mode=3:deblock=2,2:rc-lookahead=20`) / `libx265` (`medium`, `-tag:v hvc1`). Fallback chain: `lp -> non-lp -> software`.
- **4-layer BT.709 TV enforcement**: shader → input `-colorspace/-color_primaries/-color_trc bt709 -color_range tv` → `setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709` **before any `scale`** (FFmpeg 7.0.2 fix!) → `{h264,hevc}_metadata` VUI BSF (retry without BSF on older FFmpeg).
- **Audio ducking bounds fix**: clamp `end_sample = end_sample.min(total_samples)` before release-ramp slicing (fixes MSST `duck.rs` precondition panic).
- **Atomic cleanup on `Drop`**: `PipeSession::Drop` deletes any unfinished `*.partial.mp4`.
- **Cross-platform paths**: always normalize via `path.posix` (`replace(/\\/g, '/')`).

### 3.5 REST + SSE HTTP API Endpoints (`src/host/api/`)

Default bind: **`127.0.0.1:9882`** (avoids colliding with MSST/OurNotes on `9881`).
Auth: Bearer token (SHA-256 + `crypto.timingSafeEqual`) when `BANDORI_API_KEY` / `server.apiKey` is set. Sliding-window IP rate limiter (`10 req / 60 s` on mutating generate/export routes → `429 rate_limited` + `Retry-After`; distinct from `429 queue_full`). Graceful drain returns `503`.

| Method | Path | Auth | Request / Response Contract |
| --- | --- | --- | --- |
| `GET` | `/api/v1/health` | Open (redacted if unauthed w/ key) | `{ status, version, draining, activeExports, queuedExports, pendingExports, renderPool, rustExporter, assets, llm, tts, videoConfig }` |
| `GET` | `/api/v1/catalog/summary` | Bearer | Counts per category, regions, `lastSyncedAt` |
| `GET` | `/api/v1/catalog/bands` | Bearer | `BandCatalogEntry[]` |
| `GET` | `/api/v1/catalog/characters` | Bearer | `CharacterCatalogEntry[]` (optional `?bandId=`) |
| `GET` | `/api/v1/catalog/outfits` | Bearer | `OutfitCatalogEntry[]` (optional `?characterId=&category=`) |
| `GET` | `/api/v1/catalog/backgrounds` | Bearer | `BackgroundCatalogEntry[]` (optional `?timeOfDay=&mood=&q=`) |
| `GET` | `/api/v1/catalog/bgm` | Bearer | `BgmCatalogEntry[]` (optional `?kind=&mood=&bandId=`) |
| `GET` | `/api/v1/catalog/se` | Bearer | `SeCatalogEntry[]` (optional `?category=&q=`) |
| `GET` | `/api/v1/catalog/models/:bundleKey` | Bearer | `ModelManifestEntry` (hydrates `buildData.asset` on demand) |
| `POST` | `/api/v1/catalog/refresh` | Bearer | Single-flight refresh of Bestdori manifests (`409` if busy) |
| `POST` | `/api/v1/story/generate` | Bearer + RL | `{ prompt, bandIds?, language?, targetDurationSec?, mode?: 'staged'\|'agent'\|'single' }` → `{ story, diagnostics, ragHits }` |
| `POST` | `/api/v1/story/revise` | Bearer + RL | `{ story, instruction }` → `{ story, diagnostics }` |
| `POST` | `/api/v1/story/validate` | Bearer | `{ story }` → `{ valid, diagnostics[], repairedStory? }` (runs Zod + `BandoriOfficialLinter`) |
| `POST` | `/api/v1/story/import-gbp` | Bearer | `{ gbpJson }` → `{ story, warnings[] }` |
| `POST` | `/api/v1/story/export-gbp` | Bearer | `{ story }` → `{ Base: { ...19 keys } }` (strips additive camera/titleCard/emotionIcon) |
| `GET` | `/api/v1/story/:id` | Bearer | Returns stored story JSON (`404` if missing) |
| `POST` | `/api/v1/export` | Bearer + RL | `{ story, video?: Partial<VideoConfig>, priority?: number }` → **`202 Accepted`** `{ jobId, status: 'queued', statusUrl, eventsUrl, cancelUrl }` |
| `GET` | `/api/v1/jobs` | Bearer | `{ jobs: JobStatus[], activeCount, queuedCount }` |
| `GET` | `/api/v1/jobs/:id` | Bearer | `{ jobId, status: 'queued'\|'preparing'\|'rendering'\|'encoding'\|'completed'\|'failed'\|'cancelled', phase, progress: 0..1, frame, totalFrames, queuePosition?, elapsedSec, error?, outputFile?, downloadUrl?, diagnosticsUrl? }` |
| `GET` | `/api/v1/jobs/:id/events` | Bearer | **SSE (`text/event-stream`)**: `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`; heartbeat `: ping\n\n` every `15 s`; supports `Last-Event-ID` replay from per-job ring buffer (last `128` events). Event names: `queued`, `phase`, `progress`, `warning`, `completed`, `failed`, `cancelled`. |
| `POST` | `/api/v1/jobs/:id/cancel` | Bearer | `{ jobId, cancelled: true, status }` (aborts Chromium, Rust pipe lock-free, temp dir tombstone `499`) |
| `GET` | `/api/v1/files` | Bearer | Paginated output files (`.mp4/.json/.log/.txt`) |
| `GET` | `/api/v1/download/:filename` | Bearer | Realpath-contained download, **`Range` 206 / 416**, `nosniff` |
| `POST` | `/api/v1/cleanup` / `GET /api/v1/cleanup/stats` | Bearer | Retention cleanup & telemetry |

**Internal `/bridge/*`** (loopback + `x-bandori-bridge-token`, Origin stripped): `GET /bridge/rs-endpoint`, `POST /bridge/invoke/:channel`, `POST /bridge/bin/:channel`, `POST /bridge/proxy/{tts,translation}-fetch` (origin allowlist, `redirect: 'manual'`), `WS /bridge/ws?worker=&token=`, `GET /sdk/*`, `GET /fonts/*`, `GET /assets/*` (realpath-contained to `cache/`).

### 3.6 Config YAML & `BANDORI_*` Env Schema (`src/shared/configSchema.ts`)

Precedence: **fine-grained `BANDORI_*` env > presets (`BANDORI_GPU_PROFILE`, `BANDORI_MEMORY_PROFILE`) > `config.yaml` (`BANDORI_CONFIG_PATH`) > `.env` > Zod defaults**.

```yaml
server:
  host: "127.0.0.1"              # BANDORI_HOST
  port: 9882                     # BANDORI_PORT
  apiKey: ""                     # BANDORI_API_KEY (empty = open on loopback; warn on 0.0.0.0)
  corsOrigins: []                # BANDORI_CORS_ORIGINS (comma-separated)
  rateLimitMax: 10               # BANDORI_RATE_LIMIT_MAX (per 60s window)

video:
  width: 1920                    # BANDORI_WIDTH (1920 or 1280; both % 4 === 0)
  height: 1080                   # BANDORI_HEIGHT (1080 or 720; both % 4 === 0)
  fps: 30                        # BANDORI_FPS (24 | 25 | 30 | 60; VirtualClock always 60 Hz)
  crf: 30                        # BANDORI_CRF (single source of truth across host/bridge/NAPI/CLI)
  codec: "h264"                  # BANDORI_CODEC ("h264" | "hevc")
  encoder: "auto"                # BANDORI_ENCODER ("auto"|"nvidia"|"intel"|"amd"|"videotoolbox"|"cpu")
  maxOutputMbps: 6.5             # BANDORI_MAX_OUTPUT_MBPS
  ffmpegPath: ""                 # BANDORI_FFMPEG_PATH (empty -> ffmpeg-static -> PATH)
  vaapiDevice: "/dev/dri/renderD128" # BANDORI_VAAPI_DEVICE
  backgroundDisplayAspect: 1.7777778 # BANDORI_BG_ASPECT (16/9 default; calibrate vs bg00001/bg01000)

render:
  concurrency: 1                 # BANDORI_RENDER_CONCURRENCY
  pboRingSize: 4                 # BANDORI_PBO_RING_SIZE (clamped 2..4)
  devShmMinMb: 256               # BANDORI_DEV_SHM_MIN_MB (single Linux threshold)
  directChromium: true           # BANDORI_DIRECT_CHROMIUM (false -> Playwright fallback if installed)
  workerPipe: false              # BANDORI_WORKER_PIPE (true -> 2x Worker kind=4 chunks)
  chromePath: ""                 # BANDORI_CHROME_PATH
  cubism2SdkPath: "cache/sdk/live2d.min.js" # BANDORI_CUBISM2_SDK_PATH
  cubism4SdkPath: ""             # BANDORI_CUBISM4_SDK_PATH (optional future .moc3)
  fontPath: "cache/fonts/JiangChengYuanTi_500W.ttf" # BANDORI_FONT_PATH
  workerRecycleExports: 5        # BANDORI_WORKER_RECYCLE_EXPORTS
  browserRecycleExports: 30      # BANDORI_BROWSER_RECYCLE_EXPORTS
  minFreeMemoryMb: 0             # BANDORI_MIN_FREE_MEMORY_MB (0 = disabled)

export:
  useRustExporter: true          # BANDORI_USE_RUST_EXPORTER
  useRustNapi: true              # BANDORI_USE_RUST_NAPI
  rustNapiPath: ""               # BANDORI_RUST_NAPI_PATH
  rustCliPath: ""                # BANDORI_RUST_CLI_PATH
  exportJobs: 1                  # BANDORI_EXPORT_JOBS (>1 enables parallel segments if >=1800 fr)
  outputDir: "output"            # BANDORI_OUTPUT_DIR
  fileRetentionHours: 24         # BANDORI_FILE_RETENTION_HOURS

assets:
  cacheDir: "cache"              # BANDORI_CACHE_DIR
  regionFallback: ["cn", "jp", "en", "tw", "kr"] # BANDORI_REGION_FALLBACK
  maxConcurrent: 3               # BANDORI_ASSETS_MAX_CONCURRENT
  minIntervalMs: 200             # BANDORI_ASSETS_MIN_INTERVAL_MS
  maxRetries: 4                  # BANDORI_ASSETS_MAX_RETRIES
  circuitBreakerFailures: 5      # BANDORI_ASSETS_CB_FAILURES
  circuitBreakerCooldownMs: 60000 # BANDORI_ASSETS_CB_COOLDOWN_MS
  manifestTtlHours: 24           # BANDORI_ASSETS_MANIFEST_TTL_HOURS

ai:
  baseUrl: ""                    # BANDORI_LLM_BASE_URL
  apiKey: ""                     # BANDORI_LLM_API_KEY
  model: ""                      # BANDORI_LLM_MODEL
  fallbackModels: []             # BANDORI_LLM_FALLBACK_MODELS
  pipeline: "staged"             # BANDORI_AI_PIPELINE ("staged" | "agent" | "single")
  personaDir: "personas/bandori" # BANDORI_PERSONA_DIR

rag:
  enabled: true                  # BANDORI_RAG_ENABLED
  magic: "BDTH"                  # fixed domain magic (never 'PJSK' or 'ONV1')
  embeddingBaseUrl: ""           # BANDORI_EMBEDDING_BASE_URL
  embeddingModel: "qwen3-embedding-8b" # BANDORI_EMBEDDING_MODEL
  rerankBaseUrl: ""              # BANDORI_RERANK_BASE_URL
  rerankModel: "qwen3-reranker-8b"     # BANDORI_RERANK_MODEL
  candidatePool: 32              # BANDORI_RAG_CANDIDATE_POOL

tts:
  provider: "none"               # BANDORI_TTS_PROVIDER ("none" | "gpt-sovits" | "irodori")
  baseUrl: ""                    # BANDORI_TTS_BASE_URL
  apiKey: ""                     # BANDORI_TTS_API_KEY
  concurrency: 4                 # BANDORI_TTS_CONCURRENCY (capped to 2 for gpt-sovits weight switch)
  lookahead: 4                   # BANDORI_TTS_LOOKAHEAD
  timbreLockMode: "normal"       # BANDORI_TTS_TIMBRE_LOCK ("normal" | "off")
```

*(Note on NVENC CQ: `crf: 30` is a good balanced default for `libx264`/`libx265` and avoids OurNotes' `-cq 20` bitrate explosion; operators tuning Intel/NVIDIA should benchmark per-codec.)*

---

## 4. License & Asset Hygiene Plan

1. **Original clean-room repository license**: **MIT** (free of GPL-3.0, AGPL-3.0, and MPL-2.0 viral obligations).
   - Research docs `01` (MSST, GPL-3.0), `02` (OurNotes, AGPL-3.0-only — Section 7 exception does NOT apply to Node/server/native/modified code), and `03` (`webgal-mygo`, MPL-2.0) are strictly **behavioral/visual clean-room specifications** — do **not** copy code, SCSS, or SVGs verbatim from them.
   - `bestdori-live2d-downloader` (`04`) is MIT, referenced for `buildData.asset` conventions only.
   - All `personas/bandori/*.md` files are authored freshly from public franchise traits and verified speech mechanics (`05` §4), never copied from MSST or OurNotes.
2. **Proprietary Live2D SDKs**:
   - **Never commit** `live2d.min.js` (Cubism 2.1) or `live2dcubismcore.min.js` (Cubism 3/4/5) to git.
   - Operators supply their licensed SDK binary at **`cache/sdk/live2d.min.js`** (or `BANDORI_CUBISM2_SDK_PATH`). Host serves `/sdk/live2d.min.js` locally and returns an actionable `503`/`missing_sdk` diagnostic in `/api/v1/health` if absent.
3. **BanG Dream! / Craft Egg / Bushiroad Copyrighted Media**:
   - **Never commit** `.moc`, `.moc3`, `.mtn`, `.exp.json`, `physics.json`, `bg*.png`, `.mp3`, `.wav`, `.asset` scenario JSONs, or downloaded Bestdori manifests to git. Everything downloads politely at runtime into gitignored `cache/`.
   - Unit tests MUST use synthetic tiny fixtures (in-memory generated `b"moc\x0b"` stubs, minimal JSON fixtures, generated WAV/sine PCM) — never real copyrighted game dumps inside the repo!
4. **Typography (Fonts)**:
   - Use **SIL OFL 1.1** rounded CJK font **`JiangChengYuanTi_500W.ttf`** (24,518 CP, 50/50 Hira, 51/51 Kata, 14/14 punct, 100% SC/TC/JP coverage) — fallback `ResourceHanRoundedCN-Regular.ttf` (also SIL OFL 1.1).
   - Store font binary + `SIL Open Font License 1.1.txt` in gitignored **`cache/fonts/`** (documented in `scripts/fetch-dev-assets.mjs` & `THIRD_PARTY_NOTICES.md`), configurable via `BANDORI_FONT_PATH`.
   - **NEVER** bundle or reference **`OPPOSans-R.ttf`** (proprietary OPPO license AND `0/50` Hiragana, `0/51` Katakana).
5. **`.gitignore` Additions (Phase 0)**: Keep existing ignores (`node_modules/`, `dist/`, `out/`, `out-host/`, `cache/`, `output/`, `.refs/`, `*.mp4`, `*.webm`, `*.wav`, `*.ogg`, `*.mp3`, `target/`, `*.node`, `.env`) and add `*.moc`, `*.moc3`, `*.mtn`, `*.asset`, `live2d*.min.js`, `*.ttf`, `*.otf`.
6. **Secrets**: Never commit `config.yaml` or `.env`; startup banner prints booleans only (`apiKeyConfigured: true/false`).

---

## 5. Exact Disjoint File Ownership & Parallel Build Plan

### Phase 0 — Contract Lock (Sequential Prerequisite, Owner: `coordinator` or `host-builder` before fan-out)
Creates root config files + `src/shared/*` + `.gitignore` update + `LICENSE` + `THIRD_PARTY_NOTICES.md` so all 5 builders import the exact frozen contracts and zero files overlap:
- Root: `package.json`, `tsconfig.base.json`, `tsconfig.node.json`, `tsconfig.web.json`, `vite.config.ts`, `vitest.config.ts`, `eslint.config.mjs`, `.prettierrc.json`, `.gitignore`, `config.example.yaml`, `.env.example`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `scripts/build-rust-exporter.mjs`, `scripts/fetch-dev-assets.mjs`, `scripts/verify-blueprint.mjs`
- Shared contracts: `src/shared/{index,storySchema,assetSchema,configSchema,bridgeProtocol,rustTypes,timing,pathUtils}.ts`

### Phase 1 — 5 Strictly Disjoint Parallel Builders

| Builder | Exclusive File Ownership (MUST NOT touch anything outside!) | Primary Deliverables & Acceptance Criteria |
| --- | --- | --- |
| **`assets-builder`** | `src/assets/**` | Polite Bestdori HTTP client (`3 conc`, `200ms`, backoff+jitter, circuit breaker, `200 text/html` SPA trap rejection, magic-byte validation), `cn→jp→en→tw→kr` region fallback, Ave Mujica `337..341` overlay, `buildData.asset` cross-bundle resolver (`.bytes` strip, `"praramGeneralA"`, `.mtn` overrides, `{id}_general/` dedup, `idle`/`idle01`), catalog builder (all 6 JSON schemas incl. `anamorphic: true`, `00_muon`), atomic `.part`→rename cache + single-flight locks, native GBP 19-key parser/importer & exporter (all edge cases from doc `05` §5.4). Unit tests w/ mocked fetch & synthetic fixtures. |
| **`rag-ai-builder`** | `src/rag-ai/**`, `personas/bandori/**` | `'BDTH'` SQ8 contiguous `Int8Array` slab + `Float32Array` scales vector index, OpenAI-compat embedding/rerank clients (sigmoid logits, 400/422 inline retry, lexical fallback), dual-chunking story corpus + CN/JP entity bridge + `event235`/`band045` dedup, RRF (`k=60`) hybrid retriever w/ facet isolation, `llmClient` (`chainFor`, prompt caching, truncated JSON salvage), 45 clean-room YAML-frontmattered personas (all 9 bands), `castIntent` (`absentRanges` longest-first, `EXPLICIT_OUTFIT_RULES`, `NO_BGM_REQUEST_RE`), `storyHarness` (3-phase context-isolated + verbatim dialogue lock), `cameraDirector` (NotesTheater durations, explicit `0`, blocking pull-back, `syncCloseSafeFraming`), `BandoriOfficialLinter` (all 19 rules + deterministic repair + Sakiko kanji `私` + `default` expr allowed), `dialogueLinter`, `irodoriControl`, `repairLoop`. Unit tests incl. linter tests against synthetic GBP episodes. |
| **`renderer-builder`** | `src/renderer/**` | Vite entry & `window.__BANDORI_THEATER__` bridge, `bridgeClient` (`/bridge/ws`, `/bridge/invoke`, `BinaryWsClient` `32/16 MiB` + `nativeSetTimeout`), 60 Hz `VirtualClock` (`framesForSeconds`, `storyStepsForVideoFrame`, heap-scan bypass, `MessageChannel` yield, cap `1024`), PixiJS 7 stage (`1280×720` logical, `1.5×`/`1.0×`), Cubism 2.1 adapter (`pixi-live2d-display-lipsyncpatch/cubism2`, independent of Cubism 4, `legacyExpressionBlendMode`, `PARAM_MOUTH_OPEN_Y`), deterministic blink/breath/lip-sync, `backgroundLayer` (`1024×1024` anamorphic un-squeeze + tint), `modelLayer` (5-slot + `ev346 ±95px` + speaker lift/dim), clean-room `uiLayer` (doc `03` 16:9 tokens, band-colored diagonal nameplate, halftone dots, crisp SVG shooting star, `titleCard`, `telop`, `choice`, `emotionIcon`, NO HUD buttons in headless mode), `effectLayer` (all 16 GBP fx types + real vignette/sepia/flashback/blur/shockwave filters), `cameraController` (`Focus`/`Zoom`/`PanV2`/`Track`/`Shake`/`Dolly`, `fieldRotation` Y reset), same-context `gpuYuv420` (branchless BT.709 I420 & NV12, 4-slot PBO, **no `gl.flush()` in fence wait**), `frameSink` (kinds 2/3/4 + static signature repeat), optional `webCodecsSink` (`kind=1`). Unit tests for VirtualClock, camera, design tokens, timeline player, static signature, YUV header framing. |
| **`rust-builder`** | `native/bandori-export-rs/**` | 6-crate Rust `edition = "2024"` / `rust-version = "1.98"` workspace (`bandori-core`, `bandori-audio`, `bandori-encode`, `bandori-bridge`, `bandori-cli`, `bandori-napi`). Exact NAPI-RS API matching `src/shared/rustTypes.ts`, `crf: 30` & `dedup: true` single source of truth, `QUEUED_FRAMES = 8` + recycle `10` + `PipeBuf::{Owned, Shared}` + `write_chunk_owned`, lock-free `PipeAbortHandle`, `Drop` deletes `.partial.mp4`, QSV `veryfast + async_depth 4 + low_power 1`, VAAPI `low_power 1` + `filter_chain_for_input`, 4-layer BT.709 + `setparams=colorspace=bt709` before `scale` + VUI BSF retry, `duck.rs` `end_sample.min(total_samples)` clamp, `bandori-bridge` 16B LE kinds 1–4 + `x-bandori-bridge-token` + rejects `server.port`. Full `cargo test --workspace` + release build generating `bandori-export-napi.node` & `bandori-export-rs`. |
| **`host-builder`** | `src/host/**`, `Dockerfile`, `docker-compose*.yml`, `docker/entrypoint.sh` | Config loader (`BANDORI_*` > presets > YAML > `.env` > Zod defaults), `directChromium` (HTTP-only DevTools, single `256 MiB` `/dev/shm` check, fail-fast crash race), `renderPool`, `bridgeSecurity` (32B token, Origin strip, realpath containment), `bridgeRoutes` (`/bridge/*`, `/sdk/*`, `/fonts/*`, `/assets/*`), `wsHub`, `rustExporter` (NAPI → CLI → JS FFmpeg fallback), `ffmpegFallback` (`setparams=colorspace=bt709`, arg arrays), `segmentCoordinator`, `jobManager` + SSE event bus (`15s` heartbeat, `Last-Event-ID` ring), `diagnostics` (`.log.json`/`.log`/`.report.txt`), `ttsClient` + `ttsLeaseManager`, Express 5 REST+SSE API (all §3.5 routes, Bearer SHA-256 `timingSafeEqual`, RL `10/60s`, `Range` 206/416, drain `503`), Docker/Compose/entrypoint. Unit tests covering config precedence, auth, SSE streaming/resume, bridge token security, direct Chromium arg builder, FFmpeg fallback args, cancellation. |

> **Strict rule**: Cross-domain integration tests run in **Phase 2 (verification)** owned by `verifier`, NOT by editing another builder's directory.

---

## 6. `package.json` Scripts

```json
{
  "name": "bandori-theater",
  "version": "0.1.0",
  "license": "MIT",
  "private": true,
  "type": "module",
  "engines": {
    "node": ">=22.0.0"
  },
  "scripts": {
    "build": "npm run build:web && npm run build:host && npm run build:rust",
    "build:web": "vite build",
    "build:host": "tsc -p tsconfig.node.json",
    "build:rust": "node scripts/build-rust-exporter.mjs",
    "typecheck": "tsc -p tsconfig.node.json --noEmit && tsc -p tsconfig.web.json --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:rust": "cargo test --manifest-path native/bandori-export-rs/Cargo.toml --workspace",
    "test:all": "npm run test && npm run test:rust",
    "lint": "eslint --max-warnings=0 .",
    "format": "prettier --write .",
    "format:check": "prettier --check .",
    "verify:contracts": "node scripts/verify-blueprint.mjs",
    "dev:host": "node out-host/host/main.js",
    "start": "node out-host/host/main.js"
  }
}
```

*(CI note: unlike OurNotes `release.yml`, BandoriTheater CI MUST run `typecheck`, `lint`, `format:check`, `build:web`, `build:host`, `test`, **`test:rust`**, and `build:rust` on Ubuntu with Node 24 + Rust 1.98! Note in `tsconfig.node.json`, compile `src/shared`, `src/assets`, `src/rag-ai`, `src/host` with `"module": "NodeNext"` or `"CommonJS"` consistently — recommended: `"type": "module"` + `"module": "NodeNext"` / `"moduleResolution": "NodeNext"` across Node 24, matching Vite ESM cleanly!)*

---

## 7. Verification Plan for `@verifier`

1. **Phase 0 Gate (before fanning out 5 builders)**:
   - Confirm `src/shared/*` passes `typecheck`, `lint`, and `format:check`.
   - Confirm `.gitignore` excludes `*.moc`, `*.moc3`, `*.mtn`, `*.asset`, `live2d*.min.js`, `*.ttf`, `*.otf`, `cache/`, `output/`, `target/`, `*.node`, `.env`.
   - Confirm zero proprietary binaries / copyrighted assets exist in `git status`.
2. **Phase 1 Per-Builder Gate**:
   - File boundary audit: verify each builder modified ONLY its exclusive ownership table paths.
   - `npm.cmd run typecheck`, `npm.cmd run lint`, `npm.cmd run format:check`.
   - `npm.cmd run test` (Vitest) — all unit tests green, including:
     - `assets-builder`: SPA `200 text/html` rejection, `cn→jp→en→tw→kr` fallback, `337..341` overlay, `buildData.asset` `.bytes` strip + cross-bundle + `"praramGeneralA"` + override `.mtn`, `anamorphic: true`, `00_muon`, GBP 19-key round-trip (`main001` dangling `at=3`, `900000` duo, `ev346 ±95px`, `requirePlaySound=1`).
     - `rag-ai-builder`: `'BDTH'` SQ8 slab compaction/dot, `absentRanges` longest-first, `EXPLICIT_OUTFIT_RULES`, `NO_BGM_REQUEST_RE`, zero-duration `action→say` collapse + nod dedup, `BandoriOfficialLinter` 0 `ERROR`s on official JP patterns (incl. Sakiko kanji `私` and `"default"` exprs), `irodoriControl` 15% cap.
     - `renderer-builder`: `VirtualClock` f32 `framesForSeconds` parity (`0.75s→46`, `2.0s→121`, `30.0s→1801`), `25fps`/`24fps` step accumulators, Cubism 2.1 loads without Cubism 4, `cameraController` explicit `0` hard cut + `fieldRotation` Y reset, 16-byte LE packet framing (kinds 1–4), `gpuYuv420` BT.709 math & no `flush` inside fence wait.
     - `rust-builder`: `cargo test --workspace` green (fixed-point BT.709 math, `duck.rs` `end_sample` clamp, `PipeBuf::Shared` zero-copy recycle, `QUEUED_FRAMES=8`, `filter_chain_for_input` skips `format=nv12`, `bandori-bridge` rejects host port & checks constant-time `x-bandori-bridge-token`, `crf=30`/`dedup=true` defaults, `Drop` cleans `.partial.mp4`).
     - `host-builder`: config precedence, `BANDORI_*` env overrides, Express 5 REST + SSE (`Last-Event-ID`, heartbeat, cancel), Bearer auth + redaction + `429 rate_limited` vs `queue_full`, `Range` 206/416, `directChromium` flags + single `256 MiB` `/dev/shm` check, `setparams=colorspace=bt709` before `scale`.
3. **Phase 2 End-to-End Integration Smoke (Local Windows)**:
   - `npm.cmd run build` succeeds (produces `out/renderer/`, `out-host/`, `bandori-export-napi.node`, `bandori-export-rs.exe`).
   - Run real HTTP server on ephemeral port → hit `/api/v1/health`, `/api/v1/story/validate`, `/api/v1/story/import-gbp` & `export-gbp` round-trip, `/api/v1/export` → stream `/api/v1/jobs/:id/events` SSE → cancel cleanly.
   - *(When operator places licensed `cache/sdk/live2d.min.js` + OFL `cache/fonts/JiangChengYuanTi_500W.ttf`)*: run 1 short Direct Chromium 1080p & 720p export smoke test using a Bestdori-cached MyGO!!!!! costume + `bg01000` (visually verifying un-squeeze calibration against `LIVEHOUSE RiNG` lettering & `bg00001` clock, nameplate band color, lip-sync, BT.709 TV metadata via `ffprobe`, and zero orphaned Chromium/partial MP4 files).
   - Security & hygiene sweep: zero secrets in logs/git, zero GPL/AGPL/MPL headers copied, zero tracked `.moc`/`.mp3`/`.ttf`/`.node`.
