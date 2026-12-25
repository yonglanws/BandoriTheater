# 02 — NotesTheater (`ournotes-player`) Architecture Report

> **Research target:** `D:\Users\桌面\StarMoe\ournotes-player` (`notes-theater` v0.4.0, upstream `empty-sekai/ournotes-player` fork)
> **Purpose:** Engineering reference for **BandoriTheater** (headless BanG Dream! / MyGO!!!!! story video generator).
> **Note on license:** `ournotes-player` is licensed **AGPL-3.0-only** (`package.json:5`, `native/ournotes-export-rs/Cargo.toml:15`). Its Section 7 exception (`LICENSE-EXCEPTION:1-30`) **does NOT apply** to modified code or any server / Node.js / non-browser execution. Any verbatim reuse triggers AGPL-3.0-only including Section 13 network-use source disclosure — see [§7.3](#73-agpl-30--licensing-considerations).

---

## 1. Repository Structure, Tech Stack & Pipeline

### 1.1 Tech Stack Summary

Unlike PixiJS-based 2D stage renderers, NotesTheater is a **pure-ESM Node 22+ + direct WebGL2 Unity-shader port + Rust NAPI-RS/CLI** application (`package.json:1-49`, `host/package.json:1-19`, `native/ournotes-export-rs/Cargo.toml:1-22`):

| Layer | Technology | Notes |
| --- | --- | --- |
| Core Engine (`src/`) | Pure ES2024 JavaScript, raw **WebGL2** (no PixiJS, no Three.js) | Runs the game's compiled HLSLcc GLSL ES 3.00 shaders (`src/engine/glsl.js:3-6`) and URP 17 post-processing (`src/engine/postfx.js:10-16`). |
| Live2D Runtime (`src/live2d/`) | External `live2dcubismcore.min.js` (**MOC3**, Cubism 3/4/5) + optional `live2dcubismmotionsynccore.min.js` (**5.0.4**, `0x05000004`) | Neither WASM binary is bundled (`src/live2d/cubism.js:4-6`, `src/live2d/motionsync.js:10-14`). Includes a pure-JS CRI Lips port (`src/live2d/crilips/`). |
| Headless Browser | Direct Chromium / Chrome / Edge via **Node built-in `WebSocket` CDP** (`scripts/lib/story-author/chrome.js:1-2`) | No Playwright runtime dependency (Docker only uses `mcr.microsoft.com/playwright:v1.63.0-noble` as a base image for preinstalled Chromium + Node 22, `Dockerfile:11-15`). |
| Host Server (`host/`) | Node `http` server, pure ESM workspace | Only 3 runtime deps in `host/package.json:14-18`: `ffmpeg-static ^5.2.0`, `js-yaml ^4.1.0`, `ournotes-player-site: npm:ournotes-player@0.1.8`. |
| Native Exporter (`native/`) | **Rust edition 2024** (`rust-version = "1.98"`), `napi 2`, `symphonia 0.5`, `rayon 1`, `tungstenite 0.24` | Builds both in-process `ournotes-export-napi.node` and standalone `ournotes-export-rs` CLI (`Dockerfile:86-88`). Clean fallback to JS/FFmpeg. |
| AI / RAG / TTS | OpenAI-compatible `/chat/completions`, `/embeddings` (`qwen3-embedding-8b`), `/rerank` (`qwen3-reranker-8b`), GPT-SoVITS `/tts` & Irodori-TTS `/v1/audio/speech` | Zero external SDKs; native `fetch` + zero-dependency SQ8 binary vector store (`host/rag/vectorIndex.js:1-13`). |
| Tooling / Lint | ESLint 10 (`@eslint/js` 10.0.1, `globals` 17.13.0) | `node --test` built-in test runner (`package.json:33-47`). Zero TypeScript build step in app runtime. |

### 1.2 Directory Layout

```text
ournotes-player/
├── src/                        # Browser/engine core (no PixiJS)
│   ├── data/                   # Asset store & manifest loaders
│   ├── engine/                 # 17 modules: glsl.js, postfx.js, loop.js, math.js, audio.js, particles.js, prefab.js, ugui.js, uitext.js, tween.js, ...
│   ├── live2d/                 # cubism.js, character.js, drawing.js, motion.js, lipsync.js, motionsync.js, physics.js, paramloop.js, crilips/ (13 files)
│   └── story/                  # ADV engine: session.js, player-core.js, renderer.js, field.js, interfaces.js, commands/ (29 files), features/ (17 files), simple/
├── host/                       # Pure-API Node 22+ backend (npm workspace)
│   ├── main.js, config.js, pipeline.js, doctor.js
│   ├── ai/                     # prompt.js, staged.js, agentTools.js, storyWriter.js, officialLinter.js, dialogueLinter.js, actingSemantics.js, personas.js, personaParser.js, catalogSelection.js, corpusExamples.js, official-targets.js, ttsText.js, validate.js
│   ├── api/                    # server.js, http.js
│   ├── export/                 # rustExporter.js, segmentCoordinator.js
│   ├── net/                    # urlGuard.js (SSRF protection)
│   ├── queue/                  # taskQueue.js
│   ├── rag/                    # vectorIndex.js, retriever.js, storyCorpus.js, embeddingClient.js, rerankClient.js
│   ├── render/                 # renderer.js, page.js, pageServer.js, gpuYuv420.js, rawFramePool.js, mp4Muxer.js, ffmpeg.js, audioMix.js, compile.js, sitePatches.js, fetchRetry.js
│   ├── story/                  # cloudSite.js, cloudCatalogData.js, cloud-catalog.json, cloud-dictionaries.js, siteFormat.js, fsAsync.js, resourceGuide.js
│   ├── tts/                    # tts.js, irodoriControl.js, voices.js
│   ├── tools/                  # build-cloud-catalog.mjs, fetch-story.mjs, render-story.mjs, site-story.mjs, ai-site-story.mjs, check.mjs, tts-check.mjs
│   └── tests/                  # 41 test files (*.test.mjs)
├── native/ournotes-export-rs/  # Rust workspace (6 crates, edition 2024)
│   └── crates/                 # ournotes-core, ournotes-audio, ournotes-encode, ournotes-bridge, ournotes-cli, ournotes-napi
├── personas/                   # 29 built-in non-PJSK BanG Dream! personas (鸡狗 12, 家团 5, 梦限大 6, 茉团 6)
├── scripts/
│   ├── init-config.mjs         # Interactive config.yaml & .env generator
│   ├── story-author.mjs        # CLI authoring tool
│   ├── lib/story-author/       # script.js (2,597 LOC), grammar.js, chrome.js, page.js, server.js, site.js
│   └── stories/                # official-baseline.mjs, official-bench.mjs, ai-eval.mjs, compiled-command-audit.mjs, frame-audit.mjs
├── schema/                     # 21 JSON Schemas (story-script.schema.json, episode.schema.json, model-json.schema.json, ...)
├── tests/
│   ├── unit/                   # Engine/Live2D/story tests (incl. 26 story-*.test.mjs)
│   ├── data/, types/, fixtures/
├── docker/entrypoint.sh        # Full-Chromium discovery + GPU profile presets
├── Dockerfile                  # 2-stage Ubuntu Noble Playwright base + Rust builder
├── docker-compose{,.intel,.nvidia}.yml
└── .github/workflows/          # release.yml, commitlint.yml
```

### 1.3 Build, Test, Lint & CI Pipeline

- **NPM scripts** (`package.json:27-43`):
  - `npm start` → `node host/main.js`
  - `npm run build:rust` / `npm run test:rust` → `node native/ournotes-export-rs/build.mjs [--test]`
  - `npm test` → `node --test tests/unit/*.test.mjs`
  - `npm run test:host` → `node --test "host/tests/**/*.test.mjs"` (41 test files)
  - `npm run test:stories` → `node --test scripts/stories/*.test.mjs`
  - `npm run lint` → `eslint .` (`eslint.config.js:8-24`: `ecmaVersion: 2024`, globals `Live2DCubismCore`, `Live2DCubismMotionSyncCore`, `spine`; `no-useless-assignment: "off"` because Unity ports preserve source assignment order).
  - Evaluation/audit scripts: `baseline:stories`, `eval:stories`, `audit:stories`, `audit:frames`.
- **CI (`.github/workflows/release.yml:1-82`)**:
  - Triggered by `v*` tag push or `workflow_dispatch`.
  - Runs on `ubuntu-latest` with **Node 24** (`release.yml:21-26`).
  - Steps: `npm ci --no-audit --no-fund`, `npm test`, `npm run test:host`, `npm run lint`, plus tag check asserting `package.json` version matches tag and `CHANGELOG.md` has `## [${VERSION}]` (`release.yml:28-46`).
  - Release job uses `orhun/git-cliff-action@v4` (preferring reviewed `release-notes/${GITHUB_REF_NAME}.txt`) and `softprops/action-gh-release@v3` (`release.yml:48-82`).
  - **Gap to note:** CI does **not** run `npm run test:rust` or compile the Rust workspace, nor does it run Chromium E2E tests.

---

## 2. Rendering & Live2D Engine

### 2.1 Live2D Engine (`src/live2d/`)

#### Cubism Runtime & WASM Heap-Growth Guard (`src/live2d/cubism.js`)
- **Format:** Strictly **MOC3** (Cubism 3/4/5). Checks `"MOC3"` magic header and `b[4] <= C.Version.csmGetLatestMocVersion()` (`src/live2d/cubism.js:72-75`).
- **External Core (`src/live2d/cubism.js:8,13-32`):** Expects page-loaded `globalThis.Live2DCubismCore`; polls `csmGetVersion()` up to `CORE_WAIT_MS = 10000`.
- **Critical bugfix — `rebindViews(C)` (`src/live2d/cubism.js:51`):** Cubism Core's typed array views (`parameters`, `parts`, `drawables`) point into WASM heap memory. Loading a second model can grow the WASM heap into a new `ArrayBuffer`, silently detaching all earlier models' views so updates stop reaching the screen. Tracking all live models in `liveModels` and reconstructing `new C.Parameters(core._ptr)` / `Parts` / `Drawables` whenever `core.parameters.values.buffer !== heap` eliminates this silent corruption.

#### Batched WebGL2 Draw Path (`src/live2d/drawing.js`)
- Draws every drawable with the game's own Unity shaders: `"Live2D Cubism/Lit-URP-ADV-optimize"` and `"Live2D Cubism/Mask"` (`src/live2d/drawing.js:14-15`).
- **1024×1024 RGBA8 mask texture** (`MASK_SIZE = 1024`, line 16) divided across up to 36 junctions using 4 channels × tile grids (`src/live2d/character.js:392`).
- **Missing vertex attributes:** Cubism meshes lack normals/tangents read by URP shaders; supplied via instanced divisor-1 constant buffer: `MISSING_NORMAL = [0, 0, 1, 0]`, `MISSING_TANGENT = [1, 0, 0, 1]` (`src/live2d/drawing.js:12-13,55`).
- **Shared mesh buffers + `bufferSubData` (`src/live2d/drawing.js:107,112`):** All drawables share single `pos` (`DYNAMIC_DRAW`), `color` (`DYNAMIC_DRAW`), `uv` (`STATIC_DRAW`), `idx` (`STATIC_DRAW`, `Uint16` or `Uint32` when `verts > 0x10000`). `_sync()` diffs `m.pos` and `m.color` (`Math.fround`) and uploads via `gl.bufferSubData` (lines 107, 112) instead of reallocating buffers with `bufferData` each frame.
- **`WEBGL_multi_draw` batching with `b.mat === mat` guard (`src/live2d/drawing.js:59,163-186,262-280`):** Consecutive drawables are coalesced into `multiDrawElementsWEBGL` ONLY when every uniform/state key matches:
  - `cont && b && b.prog === prog && b.state === state && b.mat === mat && b.tex === tex && b.transform === r.transform && b.lightingEnabled === r.lightingEnabled && eq4(b.mc, mc) && eq4(b.sc, sc) && eq4(b.mt, mt) && eq4(b.mf, mf)` (`b.mat === mat` at `src/live2d/drawing.js:280`).
  - Why `b.mat === mat` is essential: two drawables can share program/render state/texture/transform while carrying different material floats/colors (e.g., `_Color`, tint, rim); without identity check, the second drawable silently inherits the first's uniforms. Also flushes batch on drawing switch (`prev.drawing !== it.drawing`, line 182).

#### Motions & Discrete Layer Snapping (`src/live2d/motion.js`)
- Evaluates Unity streamed cubic `AnimationClip` curves in float32 order (`Live2DClip`, `src/live2d/motion.js:94`) and `CubismFadeMotionData` fade blending (`fadeCharacterMotion`, line 21).
- **Critical visual bugfix — `DISCRETE_LAYER_PARAM_RE` (`src/live2d/motion.js:6-9`):** Mutually exclusive arm-layer and hand-pose visibility params (`/^(?:paramArm[LR]_layer(?:_?\d+)?|hand_[LR]_?\d+|paramArm[LR]Line|ParamRarmGJ|ParamStallON[LR]|ParamJaket[LR]B\d*)$/i`) snap discretely (`override(..., 1)`) during cross-fades instead of blending through 50%/50% semi-transparent double-arm ghosts. If the incoming motion omits such a param, the outgoing motion resets it to `P.def[i]`.

#### Expressions, Blinking, Physics & Lip-Sync (`src/live2d/character.js`, `lipsync.js`, `motionsync.js`)
- **Fixed execution order** reproducing Unity's `CubismUpdateController` chain at 30 Hz (`_onLateUpdateInternal`, `src/live2d/character.js:860-877`):
  - `100` `_fade()` (motion crossfade) → `149` `_neutralizeDefaultMotionEyeBlink()` → `150` `store.save()` → `300` `_expressionUpdate()` (non-legacy additive/multiply/overwrite with sine fade) → `350` `paramLoop` → `400` eye blink multiply → `500` `mouthController` → `501` `motionSync` → `600` harmonic breath → `799` `lip.managedLateUpdate()` (`AdvLipSyncLateApplier`) → `800` `physics.evaluate()` → `10000` `_renderLateUpdate()` → `10100` `_maskLateUpdate()` → auto blink update / lip controller update → angle & look overrides.
- **Double-buffered mesh latency** matching the game (`_onDynamicDrawableData`, `src/live2d/character.js:346`): frame displays the Core result finished earlier; `Live2DCharacter.load()` (`character.js:924`) runs 4 warmup ticks + 6 delay frames.
- **Auto Eye Blink (`_blinkUpdate`, `src/live2d/character.js:668`):** 4 linear phases (wait `mean ± dev`, closing `1.0`, closed `0.5`, opening `1.5`), scaled by `timescale`, driven by deterministic `UnityRandom`. Eye-blink stop override (`_eyeBlinkStopRate`, `character.js:712`) smoothly opens eyes and neutralizes default-motion blink curves.
- **Lip-Sync (3 tiers):**
  1. **MotionSync Core 5.0.4 (`src/live2d/motionsync.js:37`):** `MOTIONSYNC_CORE_VERSION = 0x05000004`, 48 kHz fresh PCM capture ring (`SampleQueue`, line 153). Re-reads WASM views each access.
  2. **CRI Lips JS port (`src/live2d/crilips/`):** 13 modules (biquad, FFT, mel, neural nets, lipscore, pipeline) for models without MotionSync.
  3. **`AdvLipSyncPolicy` (`AdvCalm`, `src/live2d/lipsync.js:24,45`) + timed pseudo lip sync:** Attack/release/hold shaping (`openCap: 0.82`, `minSpeech: 0.145`, `hold: 0.05` for MotionSync) with `smoothDamp` float32 port.
  - **Host site-engine patch (`host/render/sitePatches.js:12,25-65`):** Injects `DISCRETE_LAYER_PARAM_RE` snapping into `ournotes-player@0.1.8` and provides `makePcmRmsAnalyzer` (40 ms RMS window, threshold `0.004`, gain `4x`) falling back to timed pseudo lip-sync when neither MotionSync nor CRI Lips data exists.

### 2.2 Shader & Post-FX Engine (`src/engine/`)

- **`src/engine/glsl.js` (HLSLcc WebGL2 runner):**
  - Splits packed `#ifdef VERTEX` / `#ifdef FRAGMENT` GLSL ES 3.00 shaders and rewrites `#define UNITY_SUPPORTS_UNIFORM_LOCATION 1` → `0` so std140 UBOs work in WebGL2 (`glsl.js:57-59`).
  - **UBO `bufferSubData` + bit-equality dirty check (`glsl.js:219-222`):** Compares packed `Uint32Array` view (`b.bits`) against `b.uploaded` element-by-element (`sameElements`); skips upload when identical, and uses `gl.bufferSubData` after initial allocation (avoiding GPU buffer orphan churn).
  - **Uniform caching (`holds`, `glsl.js:188`):** Tracks `Float64Array` snapshot preserving `-0` vs `+0` via `1 / last[i] === 1 / a[i]`.
  - **Render-state caching (`ShaderLib.state`, `glsl.js:371,427`):** Two-level cache: `WeakMap` (`byFloats`) keyed by the material floats object + `Map` (`byValues`, capped at 256) keyed by concatenated state-relevant float values. Freezes returned state objects.
- **`src/engine/postfx.js` (URP 17 Post-Processing):**
  - Full chain: `LutBuilderLdr` (256×16 internal LUT), Bokeh DoF (`subShader: 1` for GLES 3.0, 42-tap 3-ring N-gon kernel, `_depthOfField`, `postfx.js:471`), Camera Motion Blur, Gaussian Bloom (LQ pyramid), `UberPost`, `FinalPost` (FXAA).
  - **`WeakMap` LUT & curve caching (`postfx.js:153-155,256-257,383`):** `curveTex` (`WeakMap`) caches R16F 128×1 `TextureCurve` textures; `_curveIds` (`WeakMap`) assigns stable numeric IDs so `buildLut()` builds a flat string key `_lutCacheKey` from all grading params + curve IDs and **skips the `LutBuilderLdr` blit entirely** on static grading frames.

### 2.3 GPU RGBA → YUV420p/NV12 Converter (`host/render/gpuYuv420.js`)

- Supports viewports with `width % 4 === 0 && height % 2 === 0` (`isSupportedDimensions`, line 272) — specifically accommodates OurNotes' non-multiple-of-4 height `1920x886` (`best`) as well as `1300x600` (`standard`).
- Packs output into an `RGBA8` FBO of size `(width / 4) × (height * 3 / 2)` (4 output bytes per pixel).
- **Hardware 2×2 box averaging (`sampleChroma2x2`, lines 63,379):** `srcTex` uses `GL_LINEAR`; sampling at `(bx + 1.0) * invW` computes the 4-tap chroma average in one hardware texture fetch (75% fewer fetches), while Y samples hit exact texel centers `(x + 0.5) * invW`.
- **Three fragment shaders (BT.709 limited-range `Y:16..235, U/V:16..240`):**
  1. `PACKED_FRAG_I420_ALIGNED` (`gpuYuv420.js:70-99`): branchless planar I420 for `height % 4 === 0` (e.g. `1300x600`).
  2. `PACKED_FRAG` (`gpuYuv420.js:109-125`): general planar I420 fallback for `height % 4 === 2` (e.g. `1920x886`).
  3. `PACKED_FRAG_NV12` (`gpuYuv420.js:147-168`): branchless semi-planar NV12 (interleaved UV) for **all** supported dimensions including `1920x886` — matches QSV/VAAPI/AMF native input!
- **Same-context `tryCreateShared(gl, ...)` (`gpuYuv420.js:320,444`):** Reuses the renderer's own WebGL2 context via `gl.copyTexSubImage2D` from the default framebuffer with `uFlipY = 1` (eliminating a second WebGL2 context and cross-context compositor stall). Saves and restores all mutated GL state (`FBO`, `viewport`, `program`, `VAO`, `activeTexture`, `tex2D`, `PBO`, `scissor/blend/depth/cull/stencil`, `colorMask`).
- **PBO Ring (`gpuYuv420.js:340,579-595`):** `pboCount` clamped to `[2, 4]` (callers in `page.js:608-609,709-710,785-786` pass **`pboCount: 4`**). Renders & calls `fenceSync` + single `gl.flush()` **before** waiting on the oldest slot.
  - **ANGLE-Vulkan gotcha (`gpuYuv420.js:534-537`):** Never call `gl.flush()` inside `_waitFence` — on ANGLE-Vulkan every `flush()` calls `vkQueueSubmit`, starving the very fence being polled. Uses `MessageChannel`-backed `fastYield()` (`gpuYuv420.js:180`) to avoid `setTimeout`'s ~4 ms clamp.
- **`fastBufferEquals` (`gpuYuv420.js:205`):** 32-bit `Uint32Array` word-at-a-time equality for aligned frame deduplication.

### 2.4 Capture Pipeline & Render Page (`host/render/page.js`, `rawFramePool.js`, `mp4Muxer.js`)

Four-tier capture waterfall (`createCapturePipeline`, `host/render/page.js:951-977`):
1. **WebCodecs hardware encoding (`page.js:475,533,760-902`):** Probes H.264/HEVC `prefer-hardware` with 2 warmup + 5 timed frames; auto-falls back on Linux SwiftShader/NVIDIA or if 5 frames take > 250 ms (`page.js:533`). Uses `StreamingMp4Muxer` (`mp4Muxer.js:54,192,223-237`) writing `colr(nclx)` BT.709 tags and `co64` offsets directly to Rust WS (`KIND_WRITE_FILE_AT`) or HTTP `/mp4chunk`.
2. **Rust Binary WebSocket Raw Pipe (`rust-ws-pipe`, `page.js:589,602-609`):** Default fast path when WebCodecs isn't used. Picks `nv12` for Intel/QSV/VAAPI/AMD (and Linux GPU auto), `yuv420p` for x264/x265/NVENC (`preferredRustPipeFormat`, line 589). Pairs `RawFramePipeSender` (`rawFramePool.js:6-9,84-90`, batch target 8 MiB, max 4 frames, repeat flush threshold 60) with `KIND_PIPE_FRAME` / zero-payload `KIND_REPEAT_FRAME`.
3. **Raw HTTP I420 Pipe (`raw-http-pipe`, `page.js:706-710`):** Streams to `/job/:id/rawframe` & `/frame-repeat` (deduplicated).
4. **JPEG Snapshot Pool (`pipe`, `page.js:337,553-567`):** `MAX_IN_FLIGHT = 3` 2D snapshot canvases prevent tearing; reads `blob.arrayBuffer()` before POSTing and **re-encodes from the live snapshot canvas up to 4 times** (250 ms × attempt backoff) to survive Chrome blob-storage eviction under pressure (`page.js:43-67`). Every fetch drains its response body (`arrayBuffer()`) so keep-alive sockets return to Chrome's pool (`page.js:34-36`).

Also notable in `page.js`:
- `preloadBrowserFonts` (`page.js:1011,1087`) warms CJK fonts (`"あア漢한Aa0"`) before `probeWebCodecs` so font decode never skews WebCodecs timing (`page.js:1316-1321`).
- `SiteRecordingAudio` (`page.js:221,1098`) decodes voice cues with `OfflineAudioContext` at 6× concurrency so MotionSync receives exact 48 kHz PCM on the virtual clock.
- `runWarm` (`page.js:1298-1321`) pre-loads `/site-engine/*`, fonts, WebGL2 context, and WebCodecs probe while the LLM & TTS run in parallel (`host/pipeline.js:141`).
- `scheduleSiteActions` (`page.js:1106,1205`) runs mid-line `HostActions` on the `ournotes-player@0.1.8` site engine's clock (stripping `<[^>]*>` rich-text tags before character-count timing fallback).
- Production HTTP stability: `pageServer.js:521-522` raises `keepAliveTimeout = 120000`, `headersTimeout = 125000`.

### 2.5 Direct Chromium Launch & `/dev/shm` Check (`scripts/lib/story-author/chrome.js`)

- Zero Playwright runtime dep — spawns Chromium directly with `--headless=new --remote-debugging-port=0`, reads `DevToolsActivePort`, connects over Node's built-in `WebSocket` (`chrome.js:76-119`).
- **Dynamic `/dev/shm` check (two slightly inconsistent thresholds!):**
  - `Browser.launch` (`chrome.js:54-60,88`): `fs.statfsSync("/dev/shm")` → appends `--disable-dev-shm-usage` when total < **512 MiB** (or statfs fails).
  - `BrowserPool._launchEntry` (`chrome.js:295`): appends `--disable-dev-shm-usage` when total < **256 MiB** (or statfs fails). *(Minor inconsistency worth unifying in BandoriTheater!)*
- **`BrowserPool` (`chrome.js:274`):** Reuses warm Chrome processes (`maxJobsPerBrowser = 12`, `idleTimeoutMs = 300000`), creating an isolated `Target.createBrowserContext` + target per job and disposing both on close. Adds cache-cap flags (`--disk-cache-size=1048576 --media-cache-size=1048576 --disable-gpu-shader-disk-cache`).
- **CDP `Network` domain disabled by default (`chrome.js:173-174`):** Enabling `Network.enable` caused Chrome to drop the DevTools socket mid-render on 3-model stories with cue uploads even with buffer caps. Gated behind `OURNOTES_CDP_NETWORK=1`.
- **Fail-fast crash race (`host/render/renderer.js:716`):** `Promise.race([job.result, browser.onClosed().then(...)])` fails immediately (< 5 s per `docs/host-tuning.md:45`) instead of stalling until `render.taskTimeoutMs`.

---

## 3. Smooth Camera System & Story Commands

### 3.1 Story Script Compiler & Smooth Camera (`scripts/lib/story-author/script.js`, `grammar.js`)

#### Coordinate System & Camera Distance Scale (`grammar.js:6-36`)
- **Aspect ratio:** **13:6** (`standard`: `1300x600`, `best`: `1920x886`, `host/config.js:553-555`).
- **Stage slots (`POSITIONS` / `SLOT_WORLD_X`):** `far-left: 1 (-2.1)`, `left: 3 (-1.05)`, `center: 5 (0)`, `right: 7 (+1.05)`, `far-right: 9 (+2.1)` (spacing `1.05` world units).
- **Directional motion suffixes (`SIDE`):** `{ 1: "L", 3: "L", 5: "C", 7: "R", 9: "R" }` — auto-selected by `resolveMotion()` (`script.js:360`) so characters turn toward their partner.
- **Camera distances (`CAMERAS` / `DIST_ZOOM_RATES`):** `full: 0 (1.0x)`, `near: 1 (1.2x)`, `middle: 2 (1.4x)`, `far: 3 (1.8x)`, `close: 4 (2.8x)`, `very-close: 5 (4.0x)`, `macro: 6 (6.0x)`.
- **Track clamping (`clampTrack`, `grammar.js:189`):** Forces `0` at `very-close`/`macro`, clamps to `[-0.25, +0.25]` at `close`, preventing speakers from drifting off-frame.
- **Default easing (`easeFor`, `grammar.js:202-204`):** Preserves explicit ease; else `Linear` for `duration >= 4.0`, `OutSine` for `Zoom`/`PanV2` when `duration >= 0.8`. Allowed eases: `OutQuad`, `OutSine`, `Linear`, `OutQuint`, `InOutSine`, `InOutQuad` (`grammar.js:45`).

#### Automatic Smooth Transition Constants (`script.js:53-59`)
```js
const FOCUS_MOVE      = 0.5;   // positions beat camera follow
const FOCUS_PUSH      = 0.35;  // zoom/push in (e.g. middle -> close)
const FOCUS_RETURN    = 0.55;  // pull back (e.g. close -> middle/near)
const FOCUS_PAN       = 0.5;   // same-distance lateral pan (wide/medium)
const FOCUS_CLOSE_PAN = 0.4;   // same-distance lateral cut-pan (close/very-close/macro)
const TRACK_DEFAULT   = 0.5;   // fallback duration for standalone Track moves
```
- **Explicit `0` preserves hard cut (`script.js:1688,1701,1725-1728`):** `autoDuration()` only runs when `focusDuration === undefined && cameraDuration === undefined && auto`. Passing `focusDuration: 0` (or `cameraDuration: 0`) emits a hard cut with no `Duration`, and `keepZeroTrack` keeps `Track` at `0` as well instead of substituting `TRACK_DEFAULT`.
- **Blocking off-screen pull-back (`script.js:1667,1685-1707`):** Computes `isInFrame(id, shot, staged)` using `closeSafeHalfWidth(distZoom, shot.zoomMul, m.offset.z)` and threshold `0.7 * halfWidth`. Even when `noWait: true` is passed by the caller, `focusNoWait` is forced to **`false`** (blocking before the next Talk line) when `move > 0` and:
  1. `b.kind === "say"` and the speaker is off-frame (`!speakerVisible`), OR
  2. `b.kind === "camera"` with `auto` pulling back (`distance < lastShot.distance`), OR
  3. `b.kind === "positions"` and `lastShot.distance >= CAMERAS.close` or any newly staged character is off-frame (`!stagedAllVisible`).
  The matching `Track` row inherits blocking only when `!focusNoWait && trackMove > 0 && hasFocusRow`.
- **`syncCloseSafeFraming` (`script.js:1932`):** During single-character close-ups (`distance >= CAMERAS.close`), computes `minClearance = closeSafeHalfWidth(distZoom, Math.min(1, zoomMul), offset.z) + CLOSE_SAFE_NEIGHBOR_MARGIN` (`0.95`, `grammar.js:29`). Adjacent non-focused characters inside `minClearance` are smoothly nudged outward via `MoveToDirection` (`m.closeSafeOffset`), and automatically restored (`desired = 0`) when pulling back.
- **`closeSceneEffects` closure linter (`script.js:1578,2271,2564`):** At scene boundaries and episode end, deterministically resets dangling `DoF`, `Role`, `Tilt`, BG/char `Brightness`, `Frame` (tracking `hiddenByHideAnime` workaround for `0.1.8` where `Hide_anime` leaves `isShowing === true`, `script.js:1523,2111`), `PostEffect`, `CameraShake`, `Look`/`LookTarget`, `Angle`, `Still`, `Subtitles`, and `UICenterTalkWindow`.

### 3.2 Runtime Camera Commands (`src/story/commands/camera.js`, `camera-rotate.js`)

| Command | Handler | Key Behavior |
| --- | --- | --- |
| `Focus` | `camera.js:81` | Moves camera to slot focus point (or `TargetName` head height minus `_characterHeadFocusOffsetY`), resets yaw to `0`, zooms to `_fieldZoomRatio`, applies distance blur + curved lens. **Resets `fieldRotation.character` and `fieldRotation.background` Y rotation to `0` (`camera.js:113`)** so prior `Pan` angles never leak across shots! Auto-sets char/bg blur per `AdvQuality` gates. |
| `Zoom` | `camera.js:53` | Multiplies `focusZoomRatio * Parameter1` (`<= 0` resets to `1`), updates `focusCameraDistance` to `closestFocusDataByZoomRatio`, adjusts blur radius + curved lens; `Parameter3 === "sharp"` skips BG blur. |
| `PanV2` | `camera.js:16` | Arc-orbits camera around focus point using `slide` rate (`1 - slide` arc offset in X/Z) and rotates character stages Y concurrently. |
| `Track` | `camera.js:32` | Horizontal offset `Parameter1 + focusCameraPosition.x`; updates `panV2Base.x` and zeros `panV2Offset.x`. |
| `Pedestal` | `camera.js:42` | Vertical offset `Parameter1 + focusCameraPosition.y`; updates `panV2Base.y`. |
| `Tilt` / `Role` / `Pan` | `camera-rotate.js:34-48` | `Tilt`: `rotateX(-Parameter1)`; `Role`: `rotateZ(Parameter1)`; `Pan`: rotates main camera + `fieldRotations(ctx).{character, background}.rotateY(y)`. All gated by `cameraPrologue` (no-op in Overlay mode, `camera.js:10`). |

### 3.3 Complete Story Command Surface (68 `AdvCommand` Entries)

`src/story/interfaces.js:9-16` defines the full `ADV_COMMAND` table (indices 8 and 22 are `null` → 68 registered commands; `docs/story-features.md:7` confirms all 68 have handlers):

| Category | Commands (`src/story/commands/*.js`) |
| --- | --- |
| **Dialogue / Text / UI** | `Talk` (rich text, typewriter, voice/lip-sync modes incl. `airlipsync`, `airlipsync_voice`, `everyonelipsync`, `airlipsync_holdopen`, plus `HostActions` mid-line timed acting, `talk.js:247,277`), `Location` (telop banner, `talk.js:337`), `TalkWindow` (`UIDefaultTalkWindow`/`UICenterTalkWindow`, `ui.js`), `Subtitles` (`subtitles.js`), `ChatWindow`, `ChatTalk`, `ChatStamp`, `ChatRead`, `ChatTyping` (phone UI, `chat.js`) |
| **Choice / Flow / Timing** | `ChoiceSet`, `ChoiceShow` (with auto-mode `Random.Range` pick after 1 s), `GoTo` (`choice.js:33,36,46`), `Timeline` (stub rejecting missing timeline data, `timeline.js:6`), `Delay` (pause/speed-aware + video timeline sync, `misc.js:74`), `Wait` (`misc.js:90`), `CancelDelay` (`misc.js:101`), `ForceAuto` (`misc.js:105`) |
| **Background / Stage / Media** | `Stage` (crossfade via `captureAdvBack`, shadow multiply texture, stage particles/lights/volumes/FOV, `scene.js:4`), `StageEnv` (`All`/`Light`/`Effect`/`PostEffect`/`FocusPosition`, `stageenv.js`), `Still` (`still.js`), `Alpha` (`alpha.js`), `Movie`, `Clip` (`video.js`), `Frame` (`frame.js`), `Effect` (particle groups, `effect.js`) |
| **Audio** | `Bgm` (auto-crossfade, loop, startSec, auto-stop, `sound.js:20`), `Se` (delay, stop by ID/all, fade-in/out, `sound.js:39`), `Voice` (`voice.js`), `SoundVolume` (`misc.js:132`) |
| **Characters & Acting** | `Character`, `In`, `Out`, `Motion`, `Look`, `LookTarget`, `MoveToDirection` (`character.js`), `Costume`, `Expression`, `EyeBlink`, `Pause`, `Resume` (`misc.js`), `MotionLoop` (`motionloop.js`), `Angle` (additive head/body tilt, `angle.js`), `MoveToRight`, `MoveToLeft`, `MoveToUp`, `MoveToDown`, `MoveToForward`, `MoveToBack`, `Forward`, `Back` (`placement.js`) |
| **Effects / Post / Transitions** | `FadeOut`, `FadeIn` (rule transitions `0001..0005` + color, `transition.js:8-10`), `Flash` (`flash.js`), `Shake`, `CameraShake` (deterministic `UnityRandom` DOTween shake waypoints, `shake.js`), `Brightness` (`brightness.js`), `RimLight` (`stageenv.js:60`), `DoF` (`dof.js`), `PostEffect` (`posteffect.js`) |

---

## 4. Host AI Harness, Linters & Vector RAG

### 4.1 Multi-Stage AI Pipeline & Deterministic Plan Locks (`host/ai/staged.js`)

Four pipeline modes (`host/config.js:634-636`, `host/pipeline.js:55`): `staged` (default), `hybrid` / `agent` (Phase 1 read-only tool exploration → Phase 2 isolated dialogue + critic → Phase 3 storyboard + voice direction + acting review, falling back to `staged`), and `single` (used automatically for `mode: "chat"`).

- **Pass 1 → 2 → 3 isolation (`staged.js:1-5`):** Pass 1 picks cast/stage/BGM/tone/understanding/pairwiseAddress/retrievalQueries (`buildCastMessages`, line 174). Pass 2 writes dialogue ONLY (with full personas of chosen cast, no camera/motion noise). Pass 3 directs finished lines referencing `line` IDs; `mergeStagedScript` (line 2567) restores dialogue text **verbatim** so directing can never silently rewrite lines.
- **Deterministic locks in `applyDeterministicPlanLocks` (`staged.js:577`) & `extractPromptMentionedModels` (`staged.js:469`):**
  - **`NO_BGM_REQUEST_RE` (`staged.js:450,580`):** Matches `不要/别加/不用/关闭/关掉/去掉/移除 + 背景音乐/配乐/bgm`, `无 bgm`, `静音纯人声`, `纯人声无配乐` → forcibly sets `plan.setting.music = ""`.
  - **`EXPLICIT_OUTFIT_RULES` (`staged.js:452-460`):** Regex-locks outfit class (`演出服/打歌服/live服/舞台服/队服` → `/^live_/i`; `校服/制服/水手服/学园服` → `/^school_/i`; `练习服/排练服/运动服/体操服` → `/(?:lesson|practice|sport|jersey|training)/i`; `私服/便服/日常服` → `/^casual_/i`), upgrading existing cast members' model variants if available.
  - **`absentRanges` masking (`staged.js:449,525,535,554`):** `ABSENT_MENTION_PREFIX_RE` detects phrases like `聊起`, `提到`, `回想起`, `关于`, `不像`, `参考`. Terms are sorted **longest-first** (`b.length - a.length`, `sortedTerms` at line 525) so an absent full-name match (e.g. `聊起千早爱音`) adds `[start, end]` to `absentRanges`, preventing its shorter given-name substring (`爱音`) from falsely forcing that character onstage!
  - Guarantees explicitly mentioned (non-absent) characters appear onstage up to `maxOnStage`, replacing only unrequested extras. Shared by both `normalizeCastPlan` (line 368) and `fallbackCastPlan` (line 655).
- **Additional normalizers (`staged.js`):** `enforceGroupShots` (line 1800), `spreadPositions` (line 1894), `sanitizeOminousExpressions` (line 2096 — blocks `exp_grinning01`/`exp_shadow*` in warm scenes), `enforceCameraAndGazeBudgets` (line 2185), `buildVoiceDirectionMessages`/`applyVoiceDirection` (lines 2895, 3050), `buildDirectorReviewMessages`/`applyDirectorReviewPatches` (lines 3070, 3246).

### 4.2 Prompt Engineering & Measured Official Targets (`host/ai/prompt.js`, `official-targets.js`)

- Grounded in **30 measured official episodes** (8 local chapters + 22 duo friendship stories; 1,300 Talk rows, 1,158 text lines; `prompt.js:2-4`, `official-targets.js:3-10`).
- `VOICE_STYLES` (`prompt.js:129-139`): Explicit MyGO!!!!! per-character cadence rules (e.g., Tomori 6–12 chars with `……`, Anon 16–24 chars 2/3 two-line with `!/？`, Soyo 12–18 chars polite, Taki 14–18 chars blunt/rhetorical, Rana 4–8 chars single-line non-sequitur).
- `MOTION_NOTES` (`prompt.js:30`) & `EXPRESSION_NOTES` (`prompt.js:63`): Semantic glosses for Live2D clips/expressions — explicitly warning against shadowed/yandere expressions (`exp_grinning01`, `exp_shadow01/02`, `exp_hatred01`, `exp_dispair01`, `exp_bsmile*`) in warm scenes.
- `officialDenominatorNote()` (`prompt.js:306`) reconciles Talk-row rates vs text-line rates so single/staged prompts and evaluators never drift.
- `stagingRules()` (`prompt.js:260`) encodes exact camera rhythm (`middle` 2-shot vs `close` solo every 3–4 lines; 3-person uses `near` 1.2× `focus 5`, never `far` 1.8× which crops outer members), restrained optional `PanV2`/`Pedestal`/`DoF`, and show-don't-tell rules.

### 4.3 Deterministic Linters & Auto-Repair (`host/ai/officialLinter.js`, `dialogueLinter.js`)

#### `officialLinter.js` (Acting & Directing Hygiene)
- **`lintOfficialScript` (`officialLinter.js:51`):** Flags `unclosed_effect` (frame/postEffect/DoF/talkWindow/fadeOut), `duplicate_bgm`, `missing_bgm`, `close_burst`, `character_exclusive_motion` (e.g., Soyo's `haruhikage`, mask-off), `trailing_short_action_motion`, `listener_tense_forced_smile`, `facial_line_mismatch`, `motion_line_mismatch`, `tts_emotion_mismatch`, `simultaneous_body_motion_collision` (`at=0` heavy listener + speaker motion), `staggered_listener_body_motion`, `orphan_look_target`, `listener_frozen` (4 silent turns), `zero_motion_cast`, `camera_restraint`, `shake_restraint`, `zero_width_chars`, `literal_backslash_escape`, `stage_direction_leak`.
- **`syncBeatEmotionContinuity` (`officialLinter.js:401`):** Auto-resets dangling `dof`/`frame`/`postEffect`, clears `dofTarget` if pointing at speaker, converts untargeted `dofLayers: 2` → `0`, redirects orphan `lookAt` to partner, softens colliding listener motions to `nod`/`idle`, replaces forced smiles during tense scenes and incompatible facials.
- **`repairActingHygieneInvariants` (`officialLinter.js:647`):**
  1. **Zero-duration `action → say` collision collapsing (`lines 659-680`):** On consecutive `{action}` → `{say}` for the same speaker where `action.duration` is absent/0: drops 1-frame-overwritten `cur.expression` when `next.expression` exists, drops colliding duplicate-stem or double-nod `cur.motion`, and **splices out the empty `action` beat** if no `lookAt`/`angle`/`move`/`zoom`/`brightness` remains.
  2. **Immediate back-to-back nod dedup (`lines 735-741`):** Replaces consecutive `mtn_nod*` on the same speaker with `mtn_idle`/`mtn_look` (or deletes motion) while leaving nods separated by another speaker intact.
  3. Strips zero-width chars, repairs stage-direction leaks & escaped newlines, strips character-exclusive motions, replaces long motions on `<= 4`-char lines, runs `alignScriptTtsEmotionsAndCaptions`, and chains `syncBeatEmotionContinuity`.

#### `dialogueLinter.js` (Anti-Cliché & OOC Prose Linter)
Zero-LLM deterministic check (`lintDialogue`, `dialogueLinter.js:130`) flagging: `therapyCliche` (line 150, 21 regexes), `aiSlopPhrasing` (11 rules), `stageDirectionLeak`, `moralizingEnding`, `addressMismatch` (checks full name AND 2-char surname vs planned nickname), `promptCoverageGap` (distinctive Han-char check), `uniformCadence` (5+ consecutive lines within 4-char width), `excessiveExclamation` (>28%), `monologueOverload` (6+ lines >30 chars), `speakerImbalance` (>72% in 10+ line 2-hander), `repetitiveOpener`, `ellipsisOveruse` (>48%), `verboseCadence` (avg >21.5 chars), `missingShortReactions`, plus `checkPersonaOoc` (`personas.js:718` — canon fact/timeline rules, e.g., Nagi hates sweet cream, Mortis can't play guitar, JHS Sakiko can't mention Ave Mujica/MyGO/family ruin, Tomori dislikes coffee/caviar).

### 4.4 Contiguous SQ8 Vector Index & Adaptive Multi-Facet RAG (`host/rag/`)

#### Binary SQ8 Format & Contiguous Slab (`host/rag/vectorIndex.js`)
- Domain-isolated (`RAG_DOMAIN = "ournotes"`, line 15), cache path `<domain>-<modelSlug>-<dims>d/` (`cacheSubdirName`, line 24).
- **Binary format (`ONV1`, `vectorIndex.js:16,78-119`):**
  - 16-byte LE header: magic `"ONV1"`, `uint16 version=1`, `uint16 quant_type=2` (`sq8_sym`), `uint32 count`, `uint32 dims`.
  - `N × 4` bytes LE `float32` per-row scales (`max_abs / 127.0`).
  - `N × D` bytes row-major `int8` quantized values in `[-127, 127]` (`quantizeSq8`, line 46).
- **`Sq8VectorStore` contiguous slab (`vectorIndex.js:154-415`):**
  - Loaded rows stay in a single contiguous **`Int8Array` (`_baseData`)** + growable **`Float32Array` (`_scales`)** (`_scalesCount` tracks active length). `get()` returns a zero-copy `.subarray()` view into `_baseData`; `dot()` scores directly against `_baseData` with offset `idx * dims` (zero per-row TypedArray heap fragmentation!).
  - Newly added incremental rows append to `_extraRows`; both `prune()` (line 229) and `save()` (line 380) compact `_baseData` + `_extraRows` back into one fresh contiguous slab and atomically write `.tmp` → `renameSync`.

#### Multi-Stage Retrieval & Cross-Lingual Corpus (`retriever.js`, `storyCorpus.js`, `embeddingClient.js`, `rerankClient.js`)
- **Stage 1:** Wide multi-channel recall (BM25 + 2–6 char CJK phrase boost + coverage + cast/pair affinity + dense SQ8) fused with **RRF (`k = 60`)** to top `candidatePool` (default 32, `retriever.js:3,27,30,372-390`).
- **Stage 2:** Cross-encoder `/rerank` (`qwen3-reranker-8b`, `rerankClient.js:32-41,117-124`): auto-detects probability `[0, 1]` vs raw logits (applies logistic sigmoid `1 / (1 + exp(-clamp(x, -40, 40)))`, line 41), and retries HTTP 400/422 by inlining `Instruct: ...\nQuery: ...` into `query` (lines 117-124). Graceful fallback to Stage 1 + BM25 lexical index when endpoints are unavailable.
- **Stage 3:** Adaptive score cutoff (`minScore: 0.42`, `highScore: 0.62`, `relativeDropRatio: 0.78`, `elbowDropDelta: 0.065`), `±1` adjacent-chunk context expansion, overlap-deduplicated merging, and **facet discipline** (`cast`/`dialogue`/`polish` block `directing_precedent` chunks; `storyboard`/`directing`/`voice` suppress raw `dialogue_voice` chunks).
- **Embedding client (`embeddingClient.js:51,60-61`):** `qwen3-embedding-8b`, L2-normalizes outputs, applies Our Notes `Instruct:` prefix to queries **only** (never documents), 128-entry LRU query cache.
- **Corpus (`storyCorpus.js`):**
  - Cross-lingual CN/JP/romaji canonical entity registry (`OURNOTES_CHAR_ENTITIES`, line 17; `OURNOTES_BAND_ENTITIES`, `OURNOTES_TOPIC_ENTITIES`) bridges Chinese prompts to Japanese `bdon.moe` episodes.
  - Strict foreign-domain rejection (`FOREIGN_PATH_RE`, line 190; `isForeignDomainObject`, line 236, rejecting PJSK `Snippets` + `TalkData`).
  - Dual chunking: 8-line/stride-6 dialogue windows (`WINDOW_LINES = 8`, line 185) + 6-beat/stride-5 `directing_precedent` windows (`DIRECTING_WINDOW_LINES = 6`, line 187), plus persona markdown chunking that strips chatbot security/injection/formatting sections (`SKIP_PERSONA_RAG_HEADINGS`, line 531).

### 4.5 Personas & Cloud Semantic Catalog

- **29 bundled non-PJSK Bandori personas (`personas/`):** `鸡狗` (MyGO!!!!! + Ave Mujica + JHS Sakiko + Mortis = **12**), `家团` (millsage = **5**), `梦限大` (Yumemita + Viola = **6**), `茉团` (Ikka Dumb Rock! + Kanata = **6**).
  - Auto-discovered when `story.personaDirs` is omitted (`host/config.js:758,771`).
  - Strictly skips any `PJSK` folder including symlinks/junctions via `fs.realpathSync` (`isExcludedPersonaPathOrTarget`, `host/ai/personas.js:78`).
  - Tiered injection (`personas.js`): `castPersonaBrief` (line 458, ~420–560 chars), `dialoguePersonaPrompt` (line 344, up to 12,000 chars stripping chatbot protocol sections), `personaVoiceAnchor` (line 483, 800–1,600 chars for polish/critic/review), `voiceDirectionPersonaHint` (line 605, for Irodori captions).
- **Cloud semantic catalog (`host/story/cloud-catalog.json`, `format: "ournotes.cloud-catalog/1"`, snapshot `2026-11-18`):**
  - **343** stages, **91** BGM cues, **345** SE cues, **267** Live2D models (**209 TW + 58 JP**), **52** characters, **58** costume labels, and **5** donor index tables (`frames`, `postEffects`, `effects`, `stills`, `transitions`; `docs/host.md:72-80` notes 53/14/10/349/6).
  - Zero-local-site mode (`cloudSite.js:151-810`) fetches only needed assets from `storage.bdon.moe/moenotes` & `assets.bdon.moe` with per-asset in-flight download locks (`withAssetLock`, line 48), per-site serialized index updates (`withSiteIndexLock`, line 59), atomic writes, and synthetic `AdvStage` prefab fallback (`synthesizeStagePrefab()`, line 643) / `probeM4aCue()` (lines 701, 743) when no donor manifest exists.

---

## 5. Native Rust Exporter (`native/ournotes-export-rs`) & FFmpeg Bridge

### 5.1 Workspace Architecture

Six crates (`native/ournotes-export-rs/Cargo.toml:1-22`, `edition = "2024"`, `rust-version = "1.98"`, `opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`):

| Crate | Responsibility | Key Deps |
| --- | --- | --- |
| `ournotes-core` | Timeline baking, static-span detection, segment planning, `build_concat_list` | `serde`, `serde_json` |
| `ournotes-audio` | Symphonia parallel decoding, linear resampler, CRI `SquareReverse(0.5)` voice ducking (`0.65`) & SE ducking (`0.80`) (`duck.rs:7-39`), 60 Hz RMS lip-sync envelope (`lipsync.rs:39-150`), WAV mixer | `rayon 1`, `symphonia 0.5` |
| `ournotes-encode` | Hardware/SW encoder selection (`hardware.rs`), bounded pipe session (`pipe.rs`), rayon fixed-point BT.709 converter (`color.rs`), atomic `ffconcat` segment joiner (`segments.rs`) | `rayon 1`, `serde` |
| `ournotes-bridge` | Local binary WebSocket server (`/bridge/rs-stream`) for zero-overhead chunk/frame streaming | `tungstenite 0.24`, `serde_json` |
| `ournotes-napi` | In-process NAPI-RS `cdylib` (`ournotes-export-napi.node`) with async libuv `Task`s | `napi 2` (`napi8`, `async`), `napi-derive 2` |
| `ournotes-cli` | Standalone `ournotes-export-rs` binary with CLI parity | `serde_json` |

### 5.2 Hardware Encoder Selection (`crates/ournotes-encode/src/hardware.rs`)

- **Platform candidate order (`hardware.rs:96`):** macOS `[VideoToolbox]`, Windows `[Nvenc, Qsv, Amf]`, Linux `[Nvenc, Vaapi, Qsv]`.
- **QSV tuning (`hardware.rs:151`):** `-preset veryfast -async_depth 4 [-low_power 1] -global_quality <qp>`. Comment notes that on Intel iGPUs (e.g. UHD 630), `faster` VME competes with WebGL2 on shared EUs; `veryfast` + `-async_depth 4` (plus VDENC `-low_power 1` when probed working) maximizes NV12 throughput with minimal EU contention.
- **VAAPI tuning (`hardware.rs:110-119,176`):** Global `-vaapi_device /dev/dri/renderD128`, `upload_filter = "format=nv12,hwupload"`, `[-low_power 1] -rc_mode CQP -qp <qp>`.
- **Zero-redundant-conversion filter chain (`filter_chain_for_input`, `hardware.rs:288`):**
  - When `input_pix_fmt == Some("nv12")`: skips emitting `format=nv12` for QSV/AMF, and simplifies VAAPI's `format=nv12,hwupload` down to just `hwupload`!
- **Fallback chain (`fallback_spec`, `hardware.rs:377`):** `qsv_lp → qsv → software`, `vaapi_lp → vaapi → software`, all others → software (`libx264` with `aq-mode=3:deblock=2,2:rc-lookahead=20` or `libx265` with `-tag:v hvc1`).
- **BT.709 tagging (`color.rs:18`):** Always injects `setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709` plus `-colorspace/-color_primaries/-color_trc bt709 -color_range tv`. Note `color.rs` also has a `rayon`-parallel fixed-point BT.709 RGBA→I420 converter (6-tap horizontal 1:2:1 chroma filter) verified against exact RGB patch values (`mod tests`, line 177).

### 5.3 Bounded Streaming Pipe (`crates/ournotes-encode/src/pipe.rs`)

- **Bounded backpressure & recycle pool (`pipe.rs:16,136-153,339`):**
  - `QUEUED_FRAMES = 8` (`mpsc::sync_channel::<PipeBuf>(8)`).
  - Recycle channel (`recycle_tx`, line 339) sized `QUEUED_FRAMES + 2` (10 slots). Writer thread calls `try_send(v)` (line 150, drops excess immediately if full) after `v.clear()`, avoiding multi-MB `mmap` churn and unbounded growth.
- **`PipeFormat` (`pipe.rs:86`):** `Yuv420p`, `Nv12`, `Rgba`, `Mjpeg`.
- **`PipeBuf` (`pipe.rs:18`):**
  ```rust
  enum PipeBuf {
      Owned(Vec<u8>),
      Shared { data: Arc<Vec<u8>>, offset: usize },
  }
  ```
  `Owned` buffers and uniquely-owned `Shared` buffers (`Arc::try_unwrap(data)`, line 153) are recycled directly back to `recycle_tx`.
- **`write_chunk_owned` (`pipe.rs:460-488`):** Zero-copy handoff for incoming WebSocket `Vec<u8>` packets containing a 16-byte header prefix (`header_offset = 16`). Wraps the owned packet in `Arc::new(data)`, stores `Shared { data, offset: last_offset }` as `last_out_shared` (line 488) for zero-copy `repeat_last_frame` (`pipe.rs:425-446`), and enqueues `Shared { data, offset: header_offset }` **without copying frame bytes**.
- **Atomic output (`write_output_atomically`, `pipe.rs:51`):** Encodes to `*.partial.<ext>`, renames only on exit code 0, removes partial on failure/Drop (`pipe.rs:737`).
- **Deadlock-free abort (`ournotes-napi/src/lib.rs:652`, `pipe.rs:178`):** `abort_pipe_session()` kills FFmpeg via `PipeAbortHandle::abort_now()` *before* `try_lock()` on the session mutex — because a blocked `WritePipeFrameTask` inside `SyncSender::send` holds that mutex!

### 5.4 Local Binary WebSocket Bridge (`crates/ournotes-bridge/src/lib.rs`)

- Binds `127.0.0.1` ephemeral port; explicitly **rejects port 9881** (`lib.rs:332-333`).
- **Auth:** Constant-time token comparison (`constant_time_eq`, line 233) checking `x-ournotes-bridge-token`, `x-mss-bridge-token` (MSST heritage, line 440!), or `?token=`.
- **Path containment:** `is_within_allowed_roots` (line 285) + `resolve_with_existing_realpath` (lines 258, 292) prevents traversal/symlink escapes into disallowed directories.
- **16-byte little-endian binary packet header (`lib.rs:21-23,617`):** `u32 stream_id` (0..4), `u8 kind` (`1 = WRITE_FILE_AT`, `2 = PIPE_FRAME`, `3 = REPEAT_FRAME`), `u8 flags` (bit 2 = dedup), `u64 offset_or_count` (8..16).
- **Distinct error channel:** Async binary write failures emit `op: "async-error"` so client ack queues stay aligned (`lib.rs:639`).

### 5.5 FFmpeg JS Wrapper (`host/render/ffmpeg.js`)

- Strict executable validation (`validateFfmpeg`, line 15): bundled `ffmpeg-static` or explicit path whose basename is `ffmpeg`/`ffmpeg.exe` (never scans `PATH`, always `spawn` with arg arrays, never shell). Calls `setRustExporterFfmpeg(binary)` so Rust uses the exact same binary.
- **Auto encoder benchmark (`ffmpeg.js:218,265`):** Caches 1-frame 128×128 probe results per `${binary}\0${codec}[:lp]`; when QSV works, runs a **15-frame 640×360 benchmark (`isQsvFasterThanX264`)** and only selects QSV over `libx264` when faster!
- **BT.709 VUI bitstream injection (`buildBt709BsfArgs`, `ffmpeg.js:408-412`):** `h264_metadata` / `hevc_metadata` BSF with `colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0`, retrying without BSF on older FFmpeg builds.
- Fast `Int16Array` little-endian `writeWav` path (`ffmpeg.js:460`).
- **Real-world note (`docs/host-tuning.md:5-22`):** `ffmpeg-static` lacks `h264_nvenc`; production servers set `video.ffmpegPath: /usr/bin/ffmpeg`. On NVENC, `-cq 20` produced 20.6 MB (4.6 Mbps) vs `libx264 crf 20` 4.33 MB — tuning NVENC to `crf: 28` matched visual quality at 5.87 MB (1.31 Mbps).

---

## 6. Host HTTP API, Queueing, TTS, Docker & Tests

### 6.1 HTTP API (`host/api/server.js`)

- Default bind `127.0.0.1:9881` (`host/config.js:48`). Exact-origin CORS allowlist (off by default, no `*`, `server.js:93`).
- Optional Bearer auth with SHA-256 + `crypto.timingSafeEqual` (`server.js:103`). Unauthenticated `/api/v1/health` redacts `site.dir`, `tts.baseUrl`, and `ffmpeg`/`browser` paths when `apiKey` is enabled (`server.js:189-190`).
- Single-IP LRU sliding-window rate limiter (default 60 req / 60 s, bucket cap `4096`, `server.js:26,113-144`) on `/generate`, `/render`, `/script/generate` → HTTP 429 `rate_limited` + `Retry-After` (distinct from queue-full 429 `queue_full`).
- Error & URL redaction (`_fail`, `server.js:455`): strips credentials, Bearer tokens, and `api_key/token/secret/password`; 5xx responses return `"internal server error"`.
- Client-disconnect cancellation (`server.js:262,284`): aborts `generateScriptOnly` LLM slots and cancels queued/running render tasks on socket close.
- Safe download containment (`_download`, `server.js:384`): `safeName`, `realpath` check, `nosniff`, `attachment`, stream destroy on client close.

| Method & Route | Purpose |
| --- | --- |
| `GET /api/v1/health` | Service, site mode (`product`/`site-format`/`cloud-only`/`cloud-auto`), queue, ffmpeg, browser, LLM/TTS stats (no auth) |
| `GET /api/v1/status` | Queue summary + last 50 tasks + output count |
| `POST /api/v1/generate`, `/api/v1/render` | Sync (`wait: true`, default) or async (`wait: false` → 202 + `statusUrl`) |
| `POST /api/v1/script/generate` | Script-only AI generation |
| `POST /api/v1/script/check` | Validate & auto-fix `ournotes.story-script/1` |
| `GET /api/v1/tasks`, `GET /api/v1/tasks/:id[/status]`, `POST /api/v1/tasks/:id/cancel` | Task listing, polling, cancellation |
| `GET /api/v1/resources` | Catalog (bases, stages, music, sounds, models, motions, expressions, voices, personas) |
| `GET /api/v1/files`, `GET /api/v1/download/:filename` | Paginated output listing & streaming download |
| `POST /api/v1/cleanup`, `GET /api/v1/cleanup/stats` | Manual retention cleanup & stats |

### 6.2 Task Queue (`host/queue/taskQueue.js`)

- Priority + FIFO in-memory queue (`concurrency = 1`, `maxSize = 20`, `taskTimeoutMs = 3600000`, `retentionMs = 3600000`, `taskQueue.js:18-19`).
- Keeps task timeout timer **referenced** (`setTimeout`, line 125) so process fires timeout even if idle; cleanup timer `unref()`'d (`_cleanup`, lines 31-32).
- Terminal settlement (`_settle`, line 166) drops `run`, `controller`, `resolve`, `reject` closure refs immediately and prunes history past `max(200, maxSize * 10)`.
- **Note:** Unlike SSE streaming APIs, NotesTheater uses **polling** (`GET /api/v1/tasks/:id`) rather than SSE.

### 6.3 TTS Integration (`host/tts/tts.js`, `irodoriControl.js`)

- Dual provider behind `createTtsClient`:
  - **`gpt-sovits` (`POST /tts`):** Server-side global weight switching (`set_gpt_weights`/`set_sovits_weights`) forces `concurrency = 1` automatically whenever any voice defines weights (`switchesWeights`, `tts.js:787-789`).
  - **`irodori` (`POST /v1/audio/speech`):** Stateless OpenAI-compatible payload carrying `ref_wav`/`ref_wavs`, `lora_adapter`, `caption`, `speaker_kv_scale` (`1.15`), `speaker_kv_min_t` (`0.9`). Parallelizes freely; refuses non-Japanese text (`isJapaneseSpeechText`, line 197).
- **Two-layer emotional control (`irodoriControl.js:2-6,58-218`):**
  - `sanitizeIrodoriCaption` (line 58) strips identity/age/gender/voice-type words (which fight `ref_wav`/LoRA), caps 120 chars / 4 clauses.
  - `normalizeIrodoriSpeechText` (line 127) strips unsafe ASMR emojis, caps curated emojis to 2/line, maps punctuation-only/lone-sokuon lines (`……っ`, `……！`) to paralinguistic cues (`😮 あっ……`, `😭 うっ……`, `😮‍💨 ふぅ……`, `🌬️ はっ……`).
  - `timbreLockMode: "normal"` (`host/config.js:118,734`) locks base reference audio and clamps speed to `[0.92, 1.08]` (`clampIrodoriSpeed`, line 168); `specialScene: true` unlocks emotion refs, widens speed to `[0.85, 1.18]`, raises `cfg_scale_caption >= 3.6` while keeping `cfg_scale_speaker >= 4.5`.
  - `capSpecialScenes` (line 185) deterministically caps `specialScene: true` to `<= 15%` of dialogue lines.
- **Pipeline details:** Context-aware `translateLines` (`tts.js:539`) injects speaker persona hints, pairwise honorific anchors, and JP canon exemplars. `smoothEmotions` (`tts.js:650`) eliminates single-beat A-B-A emotion flickers. Disk cache hashes full voice key; `storeAudio` (`tts.js:205`) normalizes non-WAV via temp file + rename so killed FFmpeg never poisons cache.

### 6.4 Docker & Compose (`Dockerfile`, `docker/entrypoint.sh`, `docker-compose*.yml`)

- **2-stage `Dockerfile`:** Base `mcr.microsoft.com/playwright:v1.63.0-noble`; Stage 1 installs Rust stable (supporting `BUILD_MIRROR=cn` via `rsproxy.cn` + `npmmirror.com`), runs `npm ci`, `npm run build:rust`, verifies both `ournotes-export-napi.node` and `ournotes-export-rs`, then `npm prune --omit=dev`. Stage 2 installs Mesa/Vulkan/EGL/GL, `intel-media-va-driver-non-free`, `libmfx-gen1.2`, `libvpl2` (amd64 only), `ffmpeg`, `fonts-noto-cjk`, copies artifacts + `personas/`, sets `NODE_OPTIONS=--max-old-space-size=1536`, `MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=131072`, `OURNOTES_ASSETS_CLOUD_ONLY=true`.
- **`docker/entrypoint.sh`:** Auto-discovers full Chromium binary (Playwright `<1.56` `chrome-linux/chrome` and `>=1.56` `chrome-linux64/chrome`, **never** `chromium_headless_shell`), applies `OURNOTES_GPU_PROFILE` presets (`intel`/`nvidia`/`amd`/`cpu`) without clobbering explicit overrides, handles missing or directory-mounted `config.yaml` gracefully, logs secret presence booleans only (never prints secrets!).
- **Compose files:** Base sets `init: true`, `shm_size: 2gb`, `stop_grace_period: 150s`, `./output` + `./cache` volumes. `docker-compose.intel.yml` mounts `/dev/dri`, `video`/`render` groups, `LIBVA_DRIVER_NAME=iHD`, and `ipc: host` (noting it bypasses `shm_size`). `docker-compose.nvidia.yml` uses `deploy.resources.reservations.devices` with `gpu`/`video`/`compute`/`utility`.

### 6.5 Test Coverage Highlights

- **41 host tests** (`host/tests/*.test.mjs`) + **26 unit story tests** (`tests/unit/story-*.test.mjs`, plus engine/Live2D/crilips unit tests).
- **`host/tests/beta4-perf-and-fixes.test.mjs` (333 lines, 7 targeted regression tests):**
  1. `Sq8VectorStore` contiguous `Int8Array` slab across `load`, `dot`, `putBatch` → `_extraRows`, `prune` compaction, and `save`.
  2. `Live2DDrawing` `bufferSubData` (0 `bufferData`, 2 `bufferSubData`) + `WEBGL_multi_draw` batching + `b.mat === mat` and `b.transform === r.transform` guards.
  3. `extractPromptMentionedModels` & `fallbackCastPlan` ordering.
  4. `repairActingHygieneInvariants` breaking immediate back-to-back nods on the same speaker while leaving speaker-separated nods untouched.
  5. `extractPromptMentionedModels` absent-only masking (`聊起千早爱音`), explicit outfit upgrade (`演出服` → `live_01`), and `NO_BGM_REQUEST_RE` lock.
  6. `repairActingHygieneInvariants` collapsing zero-duration `action → say` expression flicker & duplicate motion (deleting empty action beat, retaining beat carrying `lookAt`).
  7. `GpuYuv420Converter.tryCreateShared` using `copyTexSubImage2D` with `uFlipY = 1` and restoring `viewport` & `FBO`.
- **`tests/unit/story-feature-camera.test.mjs` (273 lines):** `DOTween.Shake` deterministic waypoints, `Shake`/`CameraShake` layer routing & Overlay no-op, `Tilt`/`Role`/`Pan` + `Focus` resetting `fieldRotation` Y to `0`, `DoF` layer/quality gates, `MoveTo*` & `Forward`/`Back` draw-order priority, `Brightness`, and `Angle` additive override + `InOutQuad`.

---

## 7. Comparison vs SekaiTheater & Recommendations for BandoriTheater

### 7.1 Head-to-Head Comparison Matrix

*(SekaiTheater column reflects only what `ournotes-player` docs/code explicitly document about MySekaiStoryteller / SekaiTheater, e.g. `docs/host.md:9-19`, `host/config.js:113,710,790`, `CHANGELOG.md:9-16`, `host/tests/beta4-perf-and-fixes.test.mjs`, `host/ai/officialLinter.js`, `host/tts/tts.js`, `native/ournotes-export-rs/crates/ournotes-bridge/src/lib.rs:440`.)*

| Dimension | NotesTheater (`ournotes-player`) | SekaiTheater (MSST, as documented in repo) |
| --- | --- | --- |
| **Rendering Engine** | Raw WebGL2 executing Unity HLSLcc GLSL ES 3.00 shaders + URP 17 post-FX (`src/engine/glsl.js`, `postfx.js`); **no PixiJS** | PixiJS-based 2D stage renderer (`docs/host.md:11-12`) |
| **Viewport / Aspect** | Native **13:6** (`1300x600` / `1920x886`) (`host/config.js:553-555`) | PJSK ADV viewport |
| **Live2D & Lip-Sync** | Cubism MOC3 (3/4/5) + `rebindViews`, `DISCRETE_LAYER_PARAM_RE`, MotionSync 5.0.4, CRI Lips JS port, `AdvCalm` policy | Cubism Live2D via PixiJS |
| **GPU Readback** | Same-context `tryCreateShared` `copyTexSubImage2D`, branchless I420 **and NV12** shaders, up to 4-slot PBO ring, `MessageChannel` yield | Shared heritage (`beta4` optimizations ported between MSST ↔ NotesTheater) |
| **Rust Exporter** | `ournotes-export-rs` (6 crates incl. `ournotes-bridge` WS server, `PipeBuf::{Owned, Shared}`, `QUEUED_FRAMES=8`, QSV `veryfast` + `async_depth 4` + `low_power 1`, VAAPI `low_power 1`, NV12 skip-format filter chain) | Same NAPI-RS / WS bridge heritage (`x-mss-bridge-token` alias at `bridge/lib.rs:440`) |
| **Camera System** | Automatic smooth durations (`FOCUS_PUSH 0.35`, `RETURN 0.55`, `PAN 0.5`, `CLOSE_PAN 0.4`, `TRACK_DEFAULT 0.5`), explicit `0` hard cuts, blocking off-screen pull-back, `syncCloseSafeFraming`, `fieldRotation` reset | Snippet-based camera directives |
| **AI Harness & Linters** | `staged` + `hybrid`/`agent` 3-stage context-isolated workflow, `absentRanges` masking, `EXPLICIT_OUTFIT_RULES`, `NO_BGM_REQUEST_RE`, `officialLinter.js` ported from MSST, `dialogueLinter.js`, 29 built-in BanG Dream! personas | Origin of `officialLinter.ts`, `mode`/`history`/`pipeline` API fields (`pipeline.js:43,55`) |
| **RAG Storage** | Zero-dep `ONV1` SQ8 binary store with contiguous `Int8Array` slab + `Float32Array` scales, `qwen3-embedding-8b` + `qwen3-reranker-8b` + BM25/CJK bigram fallback, cross-lingual CN/JP entity bridge | Vector RAG (ported/aligned across both) |
| **Asset Sourcing** | Cloud-first `cloudOnly` (`storage.bdon.moe/moenotes` + `assets.bdon.moe`), 343 stages / 91 BGMs / 345 SEs / 267 models, synthetic prefab fallback | Local/cached PJSK asset catalogs |
| **API Transport** | Pure JSON polling (`GET /api/v1/tasks/:id`), client-disconnect cancellation, rate limiter, redacted `/health` | Compatible request fields (`mode`, `history`, `pipeline`, `tts.irodori`) |
| **TTS Layer** | Identical schema to MSST (`host/config.js:113,710,790`): GPT-SoVITS `api_v2` + Irodori-TTS `/v1/audio/speech` + two-layer `irodoriControl.js` | Origin of `tts.irodori` config block (`host/config.js:113,710,790`) |
| **IP / Personas** | Already ships **29 non-PJSK BanG Dream! personas** (`鸡狗`/`家团`/`梦限大`/`茉团`) — zero classic GBP 7 bands! | Project SEKAI cast (strictly excluded in NotesTheater) |

### 7.2 What BandoriTheater Should Adopt (Clean-Room Architecture Patterns)

**High-priority patterns to adopt:**
1. **Smooth camera choreography & safety rails:**
   - Separate auto-transition durations (`push 0.35s`, `return 0.55s`, `pan 0.5s`, `close pan 0.4s`, `track 0.5s`) with explicit `0` meaning hard cut.
   - Force camera moves **blocking** whenever the speaking character or newly staged cast would otherwise be off-screen during a pull-back or close-up transition.
   - Implement `syncCloseSafeFraming` neighbor clearance (`halfWidth + margin`) so adjacent characters' hair/sleeves never clip at close-up borders.
   - Always reset residual field/stage yaw rotations when a new `Focus` command executes, and run a deterministic `closeSceneEffects` closure pass at scene boundaries & episode end.
2. **Live2D & WebGL2 correctness + perf patterns:**
   - WASM heap-growth `rebindViews` check after every Cubism model creation (`cubism.js:51`).
   - `DISCRETE_LAYER_PARAM_RE`-style snapping for mutually exclusive arm/hand layers (verify exact param IDs on GBP classic vs MyGO!!!!! `.moc`/`.moc3` models!).
   - `bufferSubData` for dynamic vertex buffers, `Uint32Array` dirty-check for UBOs, `WeakMap` render-state / LUT caching, and strict material-identity (`b.mat === mat`) guards on any `WEBGL_multi_draw` batching.
   - Same-context `GpuYuv420Converter` (`copyTexSubImage2D` + `uFlipY = 1` + full GL state save/restore), **branchless NV12 shader** for QSV/VAAPI/AMF (skipping `format=nv12` in FFmpeg filter chain), 4-slot PBO ring with **no `gl.flush()` inside fence polling**, and `MessageChannel` yield.
3. **Rust export & streaming bridge design:**
   - `PipeBuf::{Owned, Shared}` + `write_chunk_owned` zero-copy WebSocket packets + `QUEUED_FRAMES = 8` bounded recycle pool (`sync_channel(10)`).
   - Intel QSV `-preset veryfast -async_depth 4 -low_power 1` + VAAPI `-low_power 1` with `lp → non-lp → sw` fallback and `isQsvFasterThanX264` startup benchmark.
   - `PipeAbortHandle` lock-free abort to prevent mutex deadlock when FFmpeg stalls.
   - Local WS bridge rejecting main API port, constant-time token auth, realpath root containment, and separate `async-error` frames.
4. **AI harness, deterministic locks & linters:**
   - 3-stage context-isolated pipeline where Pass 3 references `line` IDs and **dialogue text is locked verbatim** on merge.
   - Longest-term-first `absentRanges` masking before substring matching so `"聊起爱音"` never forces Anon onstage; explicit outfit regex locks; `NO_BGM_REQUEST_RE` lock.
   - Zero-duration `action → say` collision collapsing + consecutive-nod dedup + character-exclusive motion guards + DoF auto-reset + `dialogueLinter` anti-cliché/address/OOC checks.
   - Cross-lingual CN/JP entity bridge for RAG + contiguous `Int8Array` slab + `Float32Array` scales SQ8 store + RRF + logit-calibrated reranker with graceful lexical fallback + facet isolation (dialogue vs directing precedents).
5. **Operational hardening:**
   - Direct Chromium CDP launch via Node `WebSocket` (no Playwright dep), `BrowserPool` recycling, `Browser.onClosed()` crash race, `CDP Network` disabled by default, `keepAliveTimeout = 120s`, JPEG `arrayBuffer()` + live-canvas re-encode fallback, `docker/entrypoint.sh` full-Chromium discovery (never `headless-shell`), secret-boolean-only startup logs, sliding-window rate limiter distinct from `queue_full`, and `irodoriControl.js` caption sanitization / lone-sokuon mapping / 15% `specialScene` cap.
   - Add **CI jobs** for `cargo test` and smoke-testing Chromium/FFmpeg flags (fixing NotesTheater's CI gap).

### 7.3 Pitfalls to Avoid & BandoriTheater-Specific Differences

1. **Do NOT adopt NotesTheater's `src/engine/glsl.js` / HLSLcc Unity shader engine unless targeting Unity-ripped OurNotes bundles.** BandoriTheater uses classic GBP / MyGO!!!!! Bestdori assets (PixiJS + Live2D Cubism Web SDK is drastically simpler and supports both Cubism 2 `.moc` and 3/4/5 `.moc3` — verify actual asset formats in `04-bandori-assets-and-live2d.md`).
2. **Do NOT hardcode `13:6` aspect ratio.** NotesTheater's `1300x600` / `1920x886` (`height % 4 === 2` forcing the non-branchless `PACKED_FRAG` shader!) is Our Notes-specific. BandoriTheater's authentic GBP / `webgal-mygo` stage is **16:9** (`1280x720` / `1920x1080`, both `height % 4 === 0`!), so both branchless I420 and branchless NV12 shaders work cleanly at every preset.
3. **Avoid NotesTheater's inconsistent `/dev/shm` thresholds** (`512 MiB` in `Browser.launch` vs `256 MiB` in `BrowserPool._launchEntry`) — centralize into one helper, and note `ipc: host` in `docker-compose.intel.yml:18-19` silently bypasses `shm_size`.
4. **Persona & catalog coverage gap:** `ournotes-player` only ships the 4 newer/Our Notes groups (**29 personas**: `鸡狗` MyGO/Ave Mujica, `家团` millsage, `梦限大` Yumemita, `茉团` Ikka Dumb Rock!). It does **not** cover the classic 7 GBP bands (Poppin'Party, Afterglow, Pastel*Palettes, Roselia, Hello Happy World, Morfonica, RAISE A SUILEN) — BandoriTheater must build personas & catalog entries for all target bands.
5. **Do not skip Rust / E2E in CI.** NotesTheater's `release.yml` tests JS + lint only; BandoriTheater should run `cargo test` in CI too (and avoid locking `rust-version = "1.98"` unless that toolchain is pinned in CI/Docker).
6. **Note `OURNOTES_FFMPEG` / `ffmpeg-static` NVENC gap:** `ffmpeg-static` ships without `h264_nvenc`, and NVENC `-cq 20` balloons bitrate ~4.7× vs `libx264 crf 20` (`docs/host-tuning.md:5-22`). Tune per-encoder CRF/CQ defaults separately.
7. **AGPL-3.0 licensing considerations:** `ournotes-player` is **AGPL-3.0-only** (`package.json:5`, `LICENSE-EXCEPTION:20-26`), and its browser-only Section 7 exception **expressly excludes** server/Node.js/native host execution. If BandoriTheater is not also released under AGPL-3.0-only, **do NOT copy code verbatim** from `ournotes-player` — reimplement the engineering algorithms and protocols cleanly from spec/design principles (and confirm license compatibility for any third-party personas or assets, noting game assets and Live2D Cubism Core keep their own licenses).
