# 01 — SekaiTheater (MySekaiStoryteller) Architecture Report

> **Target audited**: `D:\Users\桌面\mzkbot\MySekaiStoryteller` (`sekai-theater` v`1.0.0-beta.4`, HEAD `7362f5f` dated `2026-12-25 09:19:04 +0800`, GPL-3.0)
> **Purpose**: Authoritative `file:line`-cited engineering reference for designing **BandoriTheater** (headless BanG Dream! / MyGO!!!!! story video generator).
> **Exclusions**: `config.yaml`, `.env`, and untracked `doc/optimization-audit-2026-12-18.md` were skipped; no secrets are reproduced anywhere in this report.

---

## Executive Summary

SekaiTheater (formerly `MySekaiStoryteller-API`) is a single-process Node.js (`>=20`) rendering host (`out-host/host/main.js`) paired with a Vite-built PixiJS v7 + Live2D WebGL2 renderer (`out/webrenderer/`), a direct-launched headless Chromium worker pool (bypassing Playwright CDP WebSocket sniffing), and a 6-crate Rust (`edition = "2024"`, `rust-version = "1.98"`) native engine (`native/mss-export-rs/`) exposed via both NAPI-RS (`mss-export-napi.node`) and CLI (`mss-export-rs`).

Key architectural breakthroughs to note for BandoriTheater:
- **Deterministic 60 Hz VirtualClock** (`@sinonjs/fake-timers` + explicit `Ticker.shared.update` + Unity-faithful f32 `framesForSeconds()`), decoupled from encode FPS (`24/25/30/60`) via floor-accumulator stepping so non-divisor framerates never speed up story timing.
- **Direct Chromium HTTP-only DevTools launcher** (`PUT /json/new`, `GET /json/close/<id>`) eliminates CDP `Network.enable` base64 sniffing on binary WebSocket video frames — pushing raw NV12 pipe throughput from `33.9 fps` (Playwright main-thread WS) / `102.2 fps` (Playwright 2× Worker 32 KB chunked) up to **`291 fps`** on single-WS full frames (`JpegFrameSink.ts:229-232`, `WorkerPipeTransport.ts:189-192`).
- **Same-context GPU BT.709 YUV converter + async PBO ring** (`GpuYuv420Converter.ts`) feeding **zero-copy Rust `/bridge/rs-stream` binary WS** (`PipeBuf::Shared(Arc<Vec<u8>>)` + bounded recycle channel `QUEUED_FRAMES=8`) into Intel QSV/VAAPI (`veryfast`, `-async_depth 4`, `-low_power 1`), NVENC, AMF, or CPU `libx264`/`libx265`.
- **Unified 3-phase AI Story Harness** (read-only Phase 1 exploration strictly isolated from Phase 2 dialogue writing, deterministic cast/outfit/BG/BGM locks, 27-rule `dialogueLinter`, official invariant `officialLinter`, hybrid Embedding + Cross-Encoder Rerank + SQ8 vector cache + BM25/CJK-bigram RAG, 58 built-in Markdown personas, parallel Stage 3 voice/staging/direction/translation, and targeted `director-review` patching).

**Notable doc/code drifts verified during audit**:
- `doc/architecture.md:62` says "574 模型"; actual `src/host/assets/model-metadata.json` contains **575** models (`1,402` backgrounds, `421` BGM tracks, `1,991` SE cues).
- `doc/architecture.md:69` and `JpegFrameSink.ts:21` say "3-slot PBO"; actual code passes **`pboRingSize = 4`** in `JpegFrameSink.ts:288-307` and `GpuYuv420Converter.ts:242`, while `WebCodecsMp4Encoder.ts:502-504` uses **`3` slots** and `GpuYuv420Converter.create()` defaults to **`2`** (`GpuYuv420Converter.ts:206`).
- `config.ts:509` still defaults `assets.soundtrackBase` to jsDelivr (`cdn.jsdelivr.net/gh/Sekai-World/sekai-master-db-diff@master/`), which `soundtracks.ts:24,279-286` filters out via `LEGACY_OVERLIMIT_SOUNDTRACK_RE` in favor of `metadata.pjsk.moe` → `metadata.exmeaning.com` → `raw.githubusercontent.com`.
- `config.ts:103` defaults `video.maxOutputMbps` to `6.5`, whereas `VideoApiServer.ts:770` (and `:1058`) and `VideoExportManager.ts:1985` fall back to `3.5` if unset.
- `Story.ts:480,490` default `CameraMove`/`CameraZoom` `duration` to `500`, whereas `DollyZoom` (`Story.ts:498`) still requires `duration` explicitly (no `.default(500)` in schema, even though `DollyZoomSnippet.ts:9` passes fallback `500`).
- **No SSE endpoints exist** anywhere in `src/host/`; async export progress is REST polling (`GET /api/v1/export/:taskId/status`).

---

## 1. Repository Structure, Tech Stack, Dependencies & CI

### 1.1 Layout & scale
Counts verified on disk: **225** `.ts`/`.tsx` files under `src/` (223 excl. `.d.ts`; 243 total files under `src/`), **18** `.rs` files under `native/mss-export-rs/crates/`, **58** persona `.md` files under `personas/pjsk/`, **109** unit test files (`scripts/run-tests.mjs --list`), and **7** story test files (`--stories --list`).

```text
MySekaiStoryteller/
├── .github/workflows/ci.yml        # Single ubuntu-latest CI job (Node 22 + Rust stable)
├── Dockerfile                      # Multi-stage Playwright v1.63.0-noble + Rust + FFmpeg + Noto CJK
├── docker-compose*.yml             # Base, intel.yml (/dev/dri + iHD), nvidia.yml overlays
├── docker/entrypoint.sh            # Dynamic full Chromium discovery + GPU presets + secret-safe banner
├── deploy/mysekai-host.service     # systemd unit template
├── config.example.yaml / .env.example
├── personas/pjsk/                  # 28 top-level chars + 30 VS (6 × 5 units) = 58 .md files
├── doc/                            # Architecture, API, export-modes, cloud-assets, audits
├── native/mss-export-rs/           # 6-crate Cargo workspace (edition 2024, MSRV 1.98, v0.2.0)
│   └── crates/{mss-core,mss-audio,mss-encode,mss-bridge,mss-cli,mss-napi}/
├── scripts/
│   ├── run-tests.mjs               # Cross-platform node --test auto-discovery (--group/--stories)
│   ├── export/build-rust-exporter.mjs  # Builds workspace + copies cdylib -> mss-export-napi.node
│   ├── assets/build-*.mjs          # Offline semantic index builders from CN/JP corpus
│   ├── stories/                    # Corpus fetcher, pjsk-scenario converter, motion installer, evals
│   └── {ai,api,assets,audio,config,export,rag,renderer}/  # 109 unit + 7 story tests
└── src/
    ├── common/                     # Shared official constants/timing, Story Zod schema, TTS helpers
    ├── shared/ffmpeg.ts            # Shared FFmpeg resolver, filters, encoder probes, pipe fallback
    ├── webrender/                  # Vite root: index.html, bootstrap.ts, browser-bridge.ts
    ├── renderer/
    │   ├── public/                 # live2d.min.js (Cubism 2.1), live2dcubismcore.min.js (3.0–5.0), OTF fonts
    │   ├── assets/                 # main.css, MiSans-Medium.ttf, UI SVGs
    │   └── src/{app,components,effects,layers,managers,model,services,snippets,types,utils}/
    └── host/
        ├── main.ts, config.ts, env.ts, exportDiagnostics.ts
        ├── ai/{staged/,agent/,*.ts}
        ├── assets/                 # cloudAssets, cloudCatalog, moesekai, media, motion3, soundtracks, http + 4 JSONs
        ├── bridge/                 # bridgeLifecycle, bridgeRoutes, bridgeSecurity, wsHub
        ├── export/                 # rustExporter.ts, segmentCoordinator.ts
        ├── pool/                   # renderPool.ts, directChromium.ts
        ├── rag/                    # embeddingClient, rerankClient, retriever, storyCorpus, vectorIndex
        ├── resources/resourceCatalog.ts
        ├── servers/{VideoApiServer.ts,routes/{aiRoutes,assetRoutes,ttsLeaseRoutes}.ts}
        ├── static/staticRoutes.ts
        ├── tools/{fetchAssets,fetchMedia}.ts
        └── tts/TtsLeaseManager.ts
```

### 1.2 Tech stack & dependencies (`package.json:1-91`, `native/mss-export-rs/Cargo.toml:1-22`)
- **Runtime**: Node.js `>=20` (`package.json:88-90`; CI uses Node `22`, `.github/workflows/ci.yml:26`). Host compiles to CommonJS ES2022 (`tsconfig.node.json:3-4,11`); renderer compiles to ESNext bundler mode (`tsconfig.web.json:3-5`).
- **Node dependencies** (`package.json:59-72`):
  - Rendering/Live2D: `pixi.js ^7.4.3`, `pixi-live2d-display-advanced ^1.0.1`, `@pixi/sound ^5.2.3`, `@pixi/unsafe-eval ^7.4.3`, `fontfaceobserver ^2.3.0`.
  - Virtual clock & capture: `@sinonjs/fake-timers ^15.4.0`, `mp4-muxer ^5.2.2`, `playwright ^1.54.0` (**resolved to `1.63.0`** in `package-lock.json:3708-3711`).
  - Host server & infra: `express ^5.2.1`, `ws ^8.18.0`, `zod ^4.2.1`, `js-yaml ^5.4.1`, `tslog ^4.10.2`, `ffmpeg-static ^5.2.0`.
- **Dev dependencies** (`package.json:74-87`): `typescript ^5.8.3`, `vite ^7.3.2`, `eslint ^9.39.1`, `prettier ^3.7.4`, `@electron-toolkit/eslint-config-{ts,prettier} ^3.0.0`.
- **License**: **GPL-3.0** (`package.json:5`, `native/mss-export-rs/Cargo.toml:16`), plus `VIDEO-LICENSE.md` / `VIDEO-LICENSE-CN.md` (video output rules) and `src/renderer/RedistributableFiles.txt:1-6` (Live2D Proprietary Software License redistribution list for `public/live2d.min.js` and `public/live2dcubismcore.min.js`).
- **Rust workspace** (`native/mss-export-rs/Cargo.toml:1-22`): `resolver = "3"`, `version = "0.2.0"`, `edition = "2024"`, `rust-version = "1.98"`, `[profile.release]` `opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`.
  - Crates: `mss-core` (`serde`, `serde_json`), `mss-audio` (`mss-core`, `rayon 1`, `symphonia 0.5` features `mp3,pcm,wav,ogg,vorbis,aac,isomp4`), `mss-encode` (`mss-core`, `rayon 1`), `mss-bridge` (`mss-encode`, `tungstenite 0.24`), `mss-cli` (`mss-audio`, `mss-core`, `mss-encode`), `mss-napi` (`napi 2` features `napi8,async,serde-json`, `napi-derive 2`, `napi-build 2`).

### 1.3 Build, test & CI pipeline
- **Vite web build** (`vite.config.ts:1-23`): `root: 'src/webrender'`, `publicDir: 'src/renderer/public'`, `base: './'`, `outDir: 'out/webrenderer'`, `assetsInlineLimit: 0`.
- **Host build**: `tsc -p tsconfig.node.json` → `out-host/` (`package.json:38`, `tsconfig.node.json:10`).
- **Rust build** (`scripts/export/build-rust-exporter.mjs:1-68`): runs `cargo build --release --workspace` (auto-probes `rustup` toolchain preferring `1.98` if `cargo` is missing, `:16-25,47-58`), then `copyNapiAddon('release')` copies `mss_export_napi.dll` / `libmss_export_napi.dylib` / `libmss_export_napi.so` → `native/mss-export-rs/target/release/mss-export-napi.node` (`:27-41,62-66`).
- **Test runner** (`scripts/run-tests.mjs:1-158`): cross-platform `node --test` discovery of `scripts/**/*.test.mjs`. `--stories` runs `scripts/stories/` (7 files); default runs all others (109 files); supports `--group api|config|export|renderer|audio|assets|ai|rag|cloud|pool`.
- **GitHub Actions CI** (`.github/workflows/ci.yml:1-64`): single `ubuntu-latest` job (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, `MSS_RESOURCE_DIR=resources`):
  1. `npm ci --no-audit --no-fund`
  2. `npm run typecheck` (`typecheck:host && typecheck:web`)
  3. `npx eslint --quiet .` (`eslint.config.mjs` ignores `native/`, `personas/`, `live2d*.min.js`, etc.)
  4. `npm run format:check`
  5. `npm run build`
  6. `npm run test:rust` (`cargo test --workspace`)
  7. `npm run build:rust`
  8. `npm run test:all` (109 unit tests; **no E2E Chromium export test or `--stories` test in CI**).

---

## 2. Headless Rendering & Capture Pipeline

### 2.1 Renderer bootstrap & browser bridge (`src/webrender/`)
- `src/webrender/src/bootstrap.ts:5-22`: loads `main.css`, installs `unhandledrejection` → `electron:on-error`, awaits `installBrowserBridge()`, then dynamically imports `renderer/src/app/App`.
- `src/webrender/src/browser-bridge.ts:15-339`: shims Electron's `window.electron.ipcRenderer` and `window.api.getFolder` over HTTP/WS so the renderer remains host-agnostic:
  - JSON channels → `POST /bridge/invoke/:channel` (`browser-bridge.ts:15-26,45-56`).
  - Binary channels → `POST /bridge/bin/:channel?args=<urlencoded JSON>` with raw `octet-stream` body (`:28-35,89-112`).
  - TTS / translation proxy → `POST /bridge/proxy/{tts,translation}-fetch` returning status in `x-mss-status` and ok flag in `x-mss-ok` (`:115-162`).
  - Events → WebSocket `/bridge/ws?worker=<id>&token=<tok>` (`:211-283`), forwarding `{type, args[]}`. On open, sends `bridge:webgl-info` once (`probeWebglRendererOnce()`, `:175-196,241`) because Direct Chromium never calls CDP `page.evaluate()`. Reconnects every `2000 ms` only if previously connected (`:259-274`).
  - Sets `globalThis.__apiOnlyMode = true` and `__hostMode = 'web'` (`:297-298`).

### 2.2 Direct Chromium vs Playwright (`src/host/pool/directChromium.ts`, `renderPool.ts`)
- Playwright attaches CDP (`Network.enable`) to every page and DedicatedWorker, forcing Chromium's `DevToolsPipeHan` thread to base64-encode binary WS video frames (~146 MB/s → ~195 MB/s JSON) and stalling Node's main thread in `JSON.parse()` + GC (`directChromium.ts:177-184`).
- Default (`MSS_DIRECT_CHROMIUM !== '0'`, `renderPool.ts:376`): spawns full headless Chromium directly via `DirectBrowser.launch` (`directChromium.ts:223-336`) with isolated `--user-data-dir=<tmp>/mss-chrome-*`, HTTP-only `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` (`:80-86`), stderr regex parse for `DevTools listening on ws://127.0.0.1:(\d+)/` (`:281`), and HTTP-only target lifecycle `PUT /json/new?<url>` / `GET /json/close/<id>` (`:363-395`) — **zero CDP WebSocket session**.
- `DirectPage.evaluate()` explicitly throws (`:154-156`); shutdown does `SIGTERM` → `3s` → `SIGKILL` (`:10,407-444`).
- Fallback: Playwright `chromium.launch` iterating `browserChannels` (`['msedge','chrome','chromium']`) then bundled (`renderPool.ts:393-413`).
- Key Chromium flags (`renderPool.ts:102-142`, `directChromium.ts:13-28`): `--autoplay-policy=no-user-gesture-required`, `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--mute-audio`, `--force-color-profile=srgb`, `--ignore-gpu-blocklist`, `--enable-gpu-rasterization`, `--enable-zero-copy`, `--disable-gpu-vsync`, `--disable-features=LocalNetworkAccessChecks` (required for localhost Rust WS), Linux `--no-sandbox` + conditional `--use-angle=gl` (`render.linuxGpuAngle`).

### 2.3 Deterministic 60 Hz VirtualClock (`VirtualClockController.ts`, `src/common/official/timing.ts`)
- **Unity `WaitForSeconds` f32 parity** (`src/common/official/timing.ts:13-41`): `framesForSeconds(s)` accumulates `Math.fround(elapsed + Math.fround(1/60))` until `>= Math.fround(s)` (`0.75s → 46`, `2.0s → 121`, `30.0s → 1801`, `0.2s → 12`, `0.5s → 30`).
- **Non-divisor encode FPS stepping** (`timing.ts:60-81`): `storyFrameForVideoFrame(k, fps)` computes `whole * 60 + floor((rest * 60) / fps)`; each output frame advances `storyStepsForVideoFrame(k, fps) = base(k+1) - base(k)` (`25fps → 2,2,3,2,3…`, `24fps → 2,3,2,3…`), eliminating the 20–25% speedup bug caused by naive `ceil(60/fps)`.
- **Fake-timers controller** (`src/renderer/src/managers/video-export/VirtualClockController.ts:1-458`):
  - Stops `Ticker.shared` (`autoStart = false`) and installs `@sinonjs/fake-timers` (`shouldAdvanceTime: false`) faking `setTimeout/Interval`, `rAF/cAF`, `performance`, `Date` (`:153-180`).
  - Captures `realNow` and `nativeSetTimeout` at construction (`:111-114`) so real sleeps/backpressure never deadlock.
  - `storyMillis(count) = Math.round((count * 1000) / 60)` (`:222-224`) so 30 steps = exact `500 ms` (not `499 ms`).
  - **Same-frame continuation cap** `SAME_FRAME_TIMER_CAP = 1024` (`:16,281-285`) prevents infinite `setTimeout(0)` polling loops.
  - **Fake-timers heap-scan optimization** (`:226-243,332-354`): checks `timerHeap.peek()` before scanning; drains due timers directly via `timerHeap.remove` + `duringTick = true`; assigns `clock.now = target` directly when no timers remain in `(now, target]` instead of calling `clock.tick()`, fixing a bug where 12k pending timers burned 132s in `firstTimerInRange` (`CHANGELOG.md:90`).
  - Microtask-first flushing: 16 microtask yields per timer fire with a `MessageChannel` macrotask yield only every 64 fires (`:324-328`), plus 64 microtask yields at end-of-step when timers fired or step changed (`:370-376`) — previously every macrotask yield cost `22.7 ms` (51% of export wall time!).
  - Built-in step profiler `takeStepProfile()` reports `steps, tickerMs, timerMs, sameFrameAwaitMs, flushMs, onStepMs, scanMs, clockTickMs, callbackMs, timerFires, maxPendingTimers` (`:55-76`).

### 2.4 Export pipeline (`VideoExportManager.ts`) & static-frame skipping
- Only `fast` mode survives: `exportVideo()` (`VideoExportManager.ts:588-622`) delegates legacy `'record' | 'stream' | 'frames'` to `exportVideoFast()` (`:704-2735`).
- `encodeFps = segmentRange?.encodeFps ?? max(1, min(fastFps ?? 30, fps))` (`:719-727`).
- **Same-context RenderTexture path** (`:992-1019,1431-1476`): when `jpegSink.isSharedContext` and aspect matches, renders stage into `sinks.sceneRT` and calls `jpegSink.captureTexture(glTexObj, false)` with zero cross-context `texSubImage2D(canvas)` copy.
- **Static-frame repeat** (`:1360-1405`): compares `App.getStaticSceneSignature()` (`App.ts:1003-1049`) against `prevSceneSig`; if static, calls `encoder.repeatLastFrame()` or `jpegSink.repeatLastFrame()` (emitting a 16-byte `KIND_REPEAT_FRAME` WS packet instead of 3.11 MB), incrementing `skippedStaticFrames`.
- Keyframes forced at frame 0, every `encodeFps * 4` (~4 s), and every 4th frame in ending tail (`:1381-1385`).

### 2.5 GPU YUV420 converter & async PBO ring (`GpuYuv420Converter.ts:1-747`)
- **WebGL2 GLSL ES 3.00 fragment shaders** for both **`yuv420p` (I420)** (`:61-106`) and **`nv12`** (`:108-136`):
  - BT.709 limited-range math (`:47-57`):
    - `Y = (16 + 219 * clamp(dot(c, (0.2126, 0.7152, 0.0722)), 0, 1)) / 255`
    - `U = (128 + 224 * clamp(dot(c, (-0.1145721..., -0.3854278..., 0.5)), -0.5, 0.5)) / 255`
    - `V = (128 + 224 * clamp(dot(c, (0.5, -0.4541529..., -0.0458470...)), -0.5, 0.5)) / 255`
  - **2×2 chroma box average in 1 fetch** (`sampleChromaAvg`, `:40-45`): samples at `((cx*2)+1)/W, ((cy*2)+1)/H` with `GL_LINEAR`, cutting chroma texture bandwidth by 75%.
  - Requires `width % 4 === 0 && height % 4 === 0` (`:197-199`); packs 4 output bytes/texel into an RGBA8 FBO of `(W/4) × (H*3/2)` (`:293-295`).
- **Two modes**:
  - `create(w, h, pboRingSize=2, fmt='yuv420p')` (`:202-234`): offscreen `OffscreenCanvas` context; reuses `srcTexture` via `texSubImage2D` when dimensions match (`:452-463`).
  - `createShared(gl, w, h, pboRingSize=4, fmt)` (`:242-252`): shares PixiJS's WebGL2 context (`enqueueTextureAsync`, `:542-580`), saving/restoring 14 GL state fields (`captureGlState`/`restoreGlState`, `:361-415`) around the pack quad, with **zero cross-context copy**.
- **Async PBO ring**: `JpegFrameSink` uses **`4` slots** (`JpegFrameSink.ts:288-307`), `WebCodecsMp4Encoder` uses **`3` slots** (`WebCodecsMp4Encoder.ts:502-504`). Each enqueue issues shader draw → `gl.readPixels(..., PIXEL_PACK_BUFFER, 0)` → `fenceSync` → `gl.flush()`, then harvests the oldest slot via `clientWaitSync` (up to 64 `MessageChannel` yields before `nativeSetTimeout(0)`, guard `1000`, `:480-498`) + `getBufferSubData` (`:510-532`). `willYieldOnNextEnqueue` (`:588-591`) skips buffer-pool allocation during ring warmup.

### 2.6 WebCodecs vs Rust pipe encoding & transport
- **Sink decision** (`VideoExportManager.ts:645-699,883-897,1022-1061`): probes `resolveFastUseWebCodecs()` (cached per `App` WeakMap including negative `null` results!) in parallel with `GET /bridge/binary-stream-endpoint` (`backend === 'rust'`).
  - **`WebCodecsMp4Encoder.ts:248-336`**: `auto` rejects software GL (`swiftshader|llvmpipe|softpipe`), `gpuRenderer === 'cpu'`, and Linux without GPU or Linux NVIDIA (`:263-274`). `auto` tries **only `prefer-hardware`** (`:284-285`) with `latencyMode: 'realtime'` (`:300-301`) to avoid HW B-frame queues stalling same-GPU WebGL, runs 2 warmup + 5 timed probe frames, and rejects if elapsed `> 150 ms` (`:14,215-232,322-324`). Streams `mp4-muxer` (`chunked: true`, `chunkSize: 16 MiB`, `fastStart: false`, `:445-456`) via `KIND_WRITE_FILE_AT = 1` over binary WS (fallback `electron:write-file-at`). Note: `mode === 'webcodecs'` rethrows on init failure (`VideoExportManager.ts:1051-1053`) and allows `no-preference`.
  - **`JpegFrameSink.ts:1-848`** (despite the legacy name, prefers **raw YUV/NV12**!):
    1. Best: shared-context `GpuYuv420Converter` (`nv12` for Intel/QSV/VAAPI, else `yuv420p`) → Rust `/bridge/rs-stream` single-WS `KIND_PIPE_FRAME = 2` + `KIND_REPEAT_FRAME = 3` (16 B static repeat, flushed every `60` repeats, `:16,541-569`).
    2. Optional: `WorkerPipeTransport.ts:1-436` — 2 Web Workers slicing frames into `32 KB` `KIND_PIPE_FRAME_CHUNK = 4` packets (`maxInFlight = 6`, zero-copy `postMessage` ArrayBuffer transfer + recycle back). Benchmarks: Playwright CDP `33.9 fps` (1× WS) → `62.2 fps` (1× Worker) → `102.2 fps` (2× Worker); **Direct Chromium** `291 fps` (1× WS) vs `253 fps` (2× Worker) — hence `preferWorkerPipe` is only true when `MSS_DIRECT_CHROMIUM=0` or `MSS_WORKER_PIPE=1` (`bridgeRoutes.ts:1237`, `JpegFrameSink.ts:229-232`).
    3. Fallback: HTTP `electron:frames-stream-chunk` rawvideo batches (target `8 MiB`, max `4` frames, max `2` in-flight, `:13-15`).
    4. Fallback: `AsyncFrameCapturer.ts:1-405` offscreen `convertToBlob('image/jpeg')` (`maxInFlight=3..6`) → HTTP `image2pipe` MJPEG or temp frame files.
- **Client WS backpressure** (`BinaryWsClient.ts:1-339`): module-load-captured `nativeSetTimeout`/`nativeClearTimeout` (`:1-2`, immune to VirtualClock!); `highWater = 32 MiB`, `lowWater = 16 MiB` (`:9-10`), `8 ms` poll (`:296`, Worker uses `2 ms`), control ack timeout `15 s` (`:254`).

### 2.7 BT.709 VUI tagging & `src/shared/ffmpeg.ts`
- **4-layer BT.709 limited-range (`tv`) enforcement**:
  1. WebGL shader outputs BT.709 TV math (`GpuYuv420Converter.ts:47-57`); WebCodecs tags `VideoFrame.colorSpace` + `normalizeDecoderColorSpace()` (`WebCodecsMp4Encoder.ts:54-64,603-608`). `requiresColorConversion` (`:792-801`) returns `true` if any chunk lacks metadata or deviates from `bt709/tv`, forcing host re-encode.
  2. Pipe rawvideo input args carry `-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv` (`ffmpeg.ts:111-122,1385`, `pipe.rs:292-293,304`).
  3. Every filter chain injects `setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709` (`ffmpeg.ts:103-108,555`, `color.rs:17-21`, `hardware.rs:356`).
  4. Stream-copy remux & concat inject `-bsf:v {hevc,h264}_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0` (`ffmpeg.ts:926-930,969,1011`, `pipe.rs:829-838,943-948`, `segments.rs:66`), retrying without BSF if FFmpeg rejects it.
- **FFmpeg resolver & security** (`src/shared/ffmpeg.ts`): `MSS_FFMPEG_PATH` → `ffmpeg-static` → PATH (`:24-61`), checks `isFile()` + POSIX exec bit (`stat.mode & 0o111`, `:41-49`). All spawns use arg arrays (no shell), `windowsHide: true`, `-nostdin`. `runFfmpegWithProgress` retries `ETXTBSY`/`EAGAIN` 3× (`:590-607`), timeout `max(totalDuration * 3, 120)s`. `FramesPipeSession` validates rawvideo multiples, `120 s` idle / `300 s` finish timeout, SIGKILL on abort (`:1419-1512`).
- **Node FFmpeg fallback encoder flags**: `libx264` (`-crf N -threads 4 -x264-params aq-mode=3:deblock=2,2:rc-lookahead=20`, `:415-424`), `libx265` (`-crf N -x265-params log-level=error -tag:v hvc1`, `:427-447`), `nvenc` (`p4`, `-cq`, `-b:v 0`), `amf` (`quality`, `-qp_i/-qp_p/-qp_b`), `qsv` (`medium`, `nv12`, `-global_quality`, `:460-507`). Smoke probe: `256×256` 3 frames, 10 s timeout, order `nvidia → intel → amd → cpu` (`:234,300-316,377-404`).

### 2.8 Live2D rendering, Cubism runtime & PixiJS layers
- **Bundled Cubism runtimes** (`src/renderer/public/`):
  - `live2d.min.js` (129 KB): legacy **Cubism 2.1 SDK** (checks magic `'moc'`).
  - `live2dcubismcore.min.js` (207 KB, © 2019 Live2D Inc.): **Cubism Core 5.x** supporting `MocVersion_30=1`, `MocVersion_33=2`, `MocVersion_40=3`, `MocVersion_42=4`, `MocVersion_50=5` (verified by regex on file).
  - Higher-level integration: `pixi-live2d-display-advanced ^1.0.1`; `App.ts:281-283` calls `configureCubism4({ memorySizeMB: forExport ? 256 : 128 })`.
- **`CubismWebGL2Optimizer.ts:1-1031`** (installed at `App.ts:284` via hooking `Cubism4InternalModel.prototype.updateWebGLContext`):
  - Consolidates all model drawables into 1 `DYNAMIC_DRAW` position VBO, 1 `STATIC_DRAW` UV VBO, 1 `STATIC_DRAW` IBO (`UNSIGNED_INT` if `totalVerts > 0xffff`), cached VAOs per `WebGLProgram` (`:314-427`), and per-frame dirty-check `syncVertexPositions` (`:429-454`).
  - Tracks GL state & per-program uniform caches (`ProgramCache`, `:41-61,586-606`), skips `drawModel` `gl.getParameter` save/restore stalls (`:489-500`), skips invisible / `opacity <= 0.0001` drawables (`:626,968-974`).
  - **`WEBGL_multi_draw` batching** (`:377-399,568-584,886-895`): batches consecutive non-mask draws (`clipMaskBuf == null`) into `multiDrawElementsWEBGL`, flushing on any state/uniform change or when `pendingDraws === 1`. Mask-pass draws bypass multi-draw. Note: **no telemetry counters** exist for batch sizes or draw-call reductions. Falls back automatically when `!VAO`, high-precision mask, non-premultiplied alpha, or shader compile failure (`:521-538`).
- **`AdvancedModel.ts`** (3,055 lines) & **`MotionBlend.ts`** (202 lines):
  - Two parallel motion channels (`extendParallelMotionManager(2)`, `:266`): body (channel 0, fade `0.5 s` or `0.125 s` for same-category / `_to_` link motions, `MotionBlend.ts:46-60`, `timing.ts:269-273`) and facial (channel 1, fade `0.25 s`, `MotionBlend.ts:66-71`).
  - Disables built-in `eyeBlink`/`breath` (`AdvancedModel.ts:286-291`) and drives deterministic VirtualClock-compatible `|sin|` blink (`EYEBLINK_MEAN=3s ±2s`, `SPEED=10`, `timing.ts:282-284`, `UserData` `eyeblink,...` hooked at `AdvancedModel.ts:575-603`) and 3 s breath (`2°/frame`, `timing.ts:287-289`).
  - Mouth lip-sync hooks `coreModel.update()` (`:718-735`), skipped when `vertexUpdateSuppressed` (fast-forward/prepare); handles both Cubism 4 `setParameterValueById` (`:775`) and Cubism 2 `setParamFloat` (`:783-786`).
  - **AmbientColor FBO elimination (commit `5f00099`)**: `ModelLayer.ts:70-137` calls Cubism 4 `renderer.setModelColor(r,g,b,1)` directly (falling back to `ColorMatrixFilter` only for mixed/Cubism 2 models); `BackgroundLayer.ts:47-58` sets `sprite.tint` directly — yielding **`-33% renderMs` (46.9 fps / 1.48× rt)**. *Minor discrepancy*: `BackgroundLayer.ts:52` uses evening `[0.9, 0.8, 0.66]` / night `[0.62, 0.68, 0.82]` whereas `ModelLayer.ts:132-135` uses `MODEL_COLOR_EVENING = [0.99, 0.9, 0.8]` / `MODEL_COLOR_NIGHT = [0.83, 0.86, 0.91]`.
- **PixiJS stage & layer stack** (`App.ts:234-263,330-407`):
  - Fixed logical canvas **`1280×720`**, `resolution = forExport ? scale * (outputWidth / 1280) : scale` (`App.ts:234-243`), `preserveDrawingBuffer: forExport`, `antialias: !forExport`, `Ticker.shared.maxFPS = forExport ? 120 : 60` (`:270`).
  - `scenarioContainer` (`zIndex = 0`, `filterArea = screen`) wraps **only** `BackgroundLayer` (`z=-1`) and `ModelLayer` (`z=0`) so `FlashbackFilter`, `SepiaFilter`, `CameraBlurFilter`, and `DollyZoomFilter` affect scene+characters without blurring UI (`App.ts:330-344,368-383`).
  - Sibling layers: `EnvironmentLayer` (`z=1`, holds `FlashbackFilter`/`SepiaFilter`, `EnvironmentLayer.ts:11-21`), `UILayer` (`z=2`, `k = min(w/1920, h/1080)`, `UILayer.ts:51-88`), `SpecialEffectLayer` (`z=3`, fxContainer/movie/black/white/wipe/sideFade, `SpecialEffectLayer.ts:80-121`), watermark sprite on stage (`z=4`, `UILayer.ts:66-67,87`).
  - `OfficialFilters.ts:1-482`: GLSL filters for ToneMonochrome (`Flashback` 0.5, `Sepia` 0.75), `Live2DHologramShaderFilter` (virtual-clock `step(dtSec)` + Mulberry32 PRNG), `Live2DBlurFilter` (7×7), `UIGaussianBlurFilter` (7-tap cross, default `2.8`), `CameraBlurFilter` (5×5 separable), and `DollyZoomFilter` (barrel distortion + 7-tap radial blur).

### 2.9 Snippet system (49 files in `src/renderer/src/snippets/`)
All snippets: `AmbientColor`, `AttachCharacterShader`, `BackgroundBlur`, `BaseSnippet`, `BgmVolume`, `BlackIn`, `BlackOut`, `BlurIn`, `BlurOut`, `CameraMove`, `CameraZoom`, `ChangeBackgroundImage`, `ChangeBgm`, `ChangeLayoutMode`, `CharacterShake`, `CostumeChange`, `DoParam`, `DollyZoom`, `FlashbackIn`, `FlashbackOut`, `FullScreenText`, `HideTalk`, `LayoutAppear`, `LayoutClear`, `LayoutDepth`, `Motion`, `Move`, `Movie`, `PlaceInfo`, `PlayScenarioEffect`, `PlaySe`, `SekaiIn`, `SekaiOut`, `SepiaIn`, `SepiaOut`, `ShakeScreen`, `ShakeWindow`, `SideFade`, `SimpleSelectableSnippet`, `Snippet`, `StopScenarioEffect`, `StopSe`, `StopShakeScreen`, `StopShake`, `StopShakeWindow`, `Talk`, `Telop`, `Wait`, `Wipe` (+ `stageTiming.ts`).
- `TalkSnippet.ts:1-384`: captures `currentTalkLipSync` before delay; brings speaker to front; schedules `data.actions[]` via `CharacterActionScheduler`; animates mouth on `beforeModelUpdate` using 60 Hz voice RMS envelope or `textLipSequence` (38-entry `LIP_LEVELS` table, `timing.ts:292-297`); gates completion on `areTrackedMotionsSettled` + `getLayoutRunningEndMs` + `AUTO_NEXT_PAGE_DELAY_MS` (`2.0 s` / 121 f) or `AUTO_WAIT_AFTER_VOICE_MS` (`0.5 s` / 30 f). Unison sentinel `ALL_TALK_CHARACTERS = 900_000` (`TalkSnippet.ts:54`).

---

## 3. Native Rust Engine (`native/mss-export-rs/`)

### 3.1 `mss-core` — 60 Hz timeline, static spans & segments
- **`timing.rs`**: exact Rust port of `src/common/official/timing.ts` (`STORY_FPS=60`, Unity f32 `frames_for_seconds`, `ms_to_frame_count`, `normalize_effect_duration_ms`, `visible_text_length` skipping `U+200B`, `talk_auto_frame_timing`).
- **`timeline.rs:252-725`** (`bake_story_plan`): computes exact `delay_start_frame`, `start_frame`, `end_frame`, `duration_frames`, `blocking` (`WaitFinished` vs `Now`), `StoryPlanTalk`, `StoryPlanLayout`, `StoryPlanFullScreenText`, and `StoryPlanActionCue[]`, reserving `+1` fence frame between non-last snippets and `story_end_frame(last) = last + 31` (`15 + 1 + 15`). Starts at `PLAYCORE_WARMUP_FRAMES = 10`.
- **`analyze_static_spans`** (`timeline.rs:730-864`): classifies frames into `BlackoutCovered (hard_static=true)`, `Wait (false)`, or `IdleHold (false)`. Note: `Talk` only marks `[start, max(typing_end, voice_end, start+window_open))` active — the 121-frame post-typing hold classifies as `IdleHold`, and action cues mark only their single trigger frame.
- **`segments.rs:7-46`**: `MIN_SEGMENT_FRAMES = 300` (> 240-frame GOP); `split_segments(range, jobs)` produces `min(jobs, max(frames/300, 1))` contiguous slices (**no explicit GOP boundary check** beyond the minimum length). `build_concat_list(fps, entries)` outputs `ffconcat version 1.0` with cumulative rounded microsecond durations (cumulative drift `< 0.5 µs`), normalizing `\` → `/` and escaping `'`.

### 3.2 `mss-audio` — decode, ducking, LipSync & mixer
- **`decode.rs`**: fast-path RIFF/WAVE parser (`PCM 16/24-bit`, `f32 32-bit`, `smpl` loop chunk, `:105-186`) + `symphonia 0.5` fallback (`mp3, pcm, wav, ogg, vorbis, aac, isomp4`), sidecar `<file>.loop.json` loader (`:296-304`), linear channel resampler (`:81-102`).
- **`duck.rs`**: CRI `ProjectSekai.acf` gains `BGM=0.75`, `SE=0.80`, `VOICE=0.90`, `MONO_PAN_GAIN = 1/√2` (`:7-10`).
  - **Ducking**: Voice ducks BGM to **`0.65`**, SE to **`0.80`**; **instantaneous drop (no attack ramp)**; 0.5 s release — Voice uses CRI `SquareReverse(0.5)`: `1 - (1 - x)^1.5`, SE uses linear `x` (`:12-17,41-47,49-96`). Overlaps take per-sample `min`. (Precondition: callers must ensure `end_sample <= total_samples` because release slice doesn't re-clamp `end_sample`.)
  - **BGM volume tweens**: sorted linear ramps (`:98-140`). **Loop wrapping**: plays through `loop_end`, wraps to `loop_start + (played - loop_start) % (loop_end - loop_start)` (`:142-161`).
- **`lipsync.rs`**: 60 Hz backward-looking RMS (`step_samples = sr / 60`, channel-averaged before RMS, built at **native sample rate before resampling**, `mix.rs:349-352`); shaping `a = rms * tvs`, `shaped = a * (a + 1)^(tvs * 1.75)`, `< 0.06 → 0`, else `clamp(0.2, 1.0)` (`lipsync.rs:48-58`); piecewise EMA smoothing (`prev < 0.1 → 0.6/0.4`; `|Δ| < 0.1 → 0.2/0.8`; else `0.25/0.75`, `:60-69`). Stops once past EOF and `value < 0.001`.
- **`mix.rs`**: mixes parallel-decoded voices, SE (one-shot + crossfading loops), and crossfading BGM cues (overlapping past next cue start by `next.fade_ms`) into **48 kHz stereo `s16le`**, emitting either 256 KiB-buffered canonical WAV (`:911-960`) or streaming directly to FFmpeg stdin AAC (`-f s16le -ar 48000 -ac 2 -c:a aac`, `:962-1046`). Corrupt media files warn to stderr and skip non-fatally (`:421-423`). Net BGM gain = `bgm.volume (0.35) * 0.75 * cue.volume * pan * fade * duck * tween`.

### 3.3 `mss-encode` — hardware encoders, pipe engine & concat-mix
- **`color.rs`**: fixed-point `rayon`-parallel BT.709 limited-range RGBA → I420 (exact ADR-0023 parity, 6-tap left-sited chroma, `:78-175`), plus `fast_frame_hash` stride-sampled FNV-1a (verified with full byte equality on hit, `:52-74`).
- **`hardware.rs`**:
  - Platform priority (`:141-149`): macOS `[VideoToolbox]`, Windows `[Nvenc, Qsv, Amf]`, Linux `[Nvenc, Vaapi, Qsv]`.
  - Process-global `OnceLock` probe cache keyed by `(ffmpeg_path, codec, backend, low_power, vaapi_device)` (`:57-89`); VAAPI reads `MSS_VAAPI_DEVICE` (default `/dev/dri/renderD128`, `:47-55`).
  - **Encoder args** (`:177-233,373-433`):
    - **QSV** (`nv12`): `-preset veryfast -async_depth 4 [-low_power 1] -global_quality {qp}` — `veryfast`+`async_depth 4` jumped Intel UHD 630 Iris/EU throughput from `73 fps` (concurrent `~20 fps`) to **`137 fps` (+88%)** (`:196-210`).
    - **VAAPI** (`-vaapi_device`, `hwupload` — skips redundant `format=nv12` when input is already `nv12` via `filter_chain_for_input`, `:346-371`): `[-low_power 1] -rc_mode CQP -qp {qp}` (`:219-224`).
    - **NVENC** (`yuv420p`): `-preset p4 -rc vbr -cq {qp} -b:v 0` (`:186-195`).
    - **AMF** (`nv12`): `-rc cqp -qp_i {qp} -qp_p {qp}` (`:211-218`).
    - **VideoToolbox** (`yuv420p`): `-q:v round((51-qp)/0.4)` (`:180,185`).
    - **Software**: `libx264` (`veryfast`, `aq-mode=3:deblock=2,2:rc-lookahead=20`), `libx265` (`medium`, `log-level=error`, `-tag:v hvc1`). HEVC always adds `-tag:v hvc1`.
  - **Fallback chain** (`:435-490`, `pipe.rs:1069-1088`): `QSV/VAAPI low_power` → same backend non-LP → software (`libx264 veryfast` / `libx265 medium`).
- **`pipe.rs`**:
  - Bounded frame channel **`QUEUED_FRAMES = 8`** (`:21,352`) + bounded recycle channel **`QUEUED_FRAMES + 2 = 10`** (`:353`).
  - `PipeBuf::{Owned(Vec<u8>), Shared { data: Arc<Vec<u8>>, offset }}` (`:23-26`): writer thread (`mss-export-writer`) recycles `Owned` and uniquely-owned offset-0 `Shared` buffers via `try_send` (dropping excess when full — eliminating 3.11 MB `mmap`/`munmap` churn and fixing a **1.2 GB memory leak**, `CHANGELOG.md:14`, `pipe.rs:173-186`).
  - `write_shared_frame()` (`:472-525`) takes `Arc<Vec<u8>>` at offset `16` directly from tungstenite's receive buffer (zero copy!); `repeat_last_frame()` clones the `Arc` (`:441-468`).
  - `write_output_atomically()` writes `*.partial.mp4` then renames (`:47-98`). `PipeAbortHandle::abort_now()` kills FFmpeg + sets `AtomicBool` without waiting on the session mutex (prevents deadlock when a worker is blocked on `SyncSender::send`, `mss-napi/src/lib.rs:626-643`).
  - **Rate-control bitrate gate** (`run_remux`, `pipe.rs:906-919`): if `!transcode && max_mbps > 0 && duration >= 2.0s && actual_mbps > max_mbps`, forces CRF transcode; otherwise stream-copies with BT.709 VUI BSF.
- **`segments.rs:26-112`** (`concat_segments`, CLI aliases `concat-segments` | `concat-mix`): lossless `-f concat -safe 0 -c:v copy` + `-bsf:v bt709_vui_bsf` (retry without BSF on error) + `-tag:v hvc1` (HEVC) + AAC mux + `-t` exact duration + `-movflags +faststart`, atomic write.

### 3.4 `mss-bridge` (`/bridge/rs-stream`), `mss-cli` & `mss-napi`
- **`mss-bridge/src/lib.rs:1-1142`**: synchronous `tungstenite 0.24` TCP server (rejects port `9881` reserved for Express, `:469-471`; 250 ms read timeout; `TCP_NODELAY`; 1 thread/connection; auth via `x-mss-bridge-token` or `?token=` with `constant_time_eq`, path restricted to `/bridge/rs-stream` or `/stream`, `:562-590`).
  - **16-byte LE binary header** (`:839-846`): `[0..4) streamId u32`, `[4] kind u8`, `[5] flags u8`, `[6..8) reserved u16`, `[8..16) offsetOrCountOrSeq u64`:
    - `1 = KIND_WRITE_FILE_AT` (`u64::MAX` = append, `BufWriter` 256 KB).
    - `2 = KIND_PIPE_FRAME` (`flags & 2` = dedup copy path; default = zero-copy `write_shared_frame(Arc::new(bin), 16, repeat)`).
    - `3 = KIND_REPEAT_FRAME` (requires empty reorder buffer).
    - `4 = KIND_PIPE_FRAME_CHUNK` (`CHUNK_FLAG_LAST=1`, `CHUNK_FLAG_FIRST=2`; `offsetOrCount = seq`; per-connection chunk reassembly pulling recycled buffers from `PipeSession`; cross-connection `BTreeMap<u64, Arc<Vec<u8>>>` reorder buffer in `SharedPipeState`, `:40-108,865-904`).
  - **JSON control ops** (`:183-242,610-837`): `ping`, `open-file`, `open-pipe` (returns 32-hex `pipeToken` + `frameBytes`; defaults `crf=27`, `dedup=true`, `rust_yuv_convert=true`), `attach-pipe` (non-owner Worker WS feeds same `SharedPipeState`), `repeat-frame`, `close`, `abort`. Connection drop aborts owned pipes only (`:932-947`).
  - Allowed-output path guard mirrors host realpath containment (`:381-454`).
- **`mss-cli`** (`mss-export-rs`): 10 subcommands (`version`, `probe-encoders`, `remux`, `pipe-encode`, `plan-segments`, `bake-plan`, `concat-segments`/`concat-mix`, `mix-wav`, `mix-plan`, `lip-sync`) outputting 1-line JSON (`mss-cli/src/main.rs:467-499`).
- **`mss-napi`** (`mss-export-napi.node`, `mss-napi/src/lib.rs:1-712`): sync exports (`version`, `probeEncoders`, `planSegments`, `bakeStoryPlan`, `analyzeStaticSpansJson`, `computeLipSyncFrom{Pcm,File,Bytes}`, `openPipeSession`, `abortPipeSession`, `startBridgeServer`, `getBridgeServerInfo`, `stopBridgeServer`) + async libuv `AsyncTask`s (`mixAudioPlanAsync`, `mixWavAsync`, `runRemuxAsync`, `concatSegmentsAsync`, `{write,repeat}PipeFrameAsync`, `finishPipeSessionAsync`). Note: `openPipeSession` defaults `crf=23`, `dedup=false` (different from bridge `crf=27`, `dedup=true`), and `writePipeFrameAsync` copies `chunk.to_vec()` (`:550`).

### 3.5 Host wrapper (`rustExporter.ts`) & `SegmentCoordinator` (`segmentCoordinator.ts`)
- **Fallback chain** (`src/host/export/rustExporter.ts`): gated by `MSS_USE_RUST_EXPORTER` and `MSS_USE_RUST_NAPI` (`:296-302`); resolves `$MSS_RUST_NAPI_PATH` → `target/{release,debug}/mss-export-napi.node` (`:323-347`), ABI/load failure gracefully falls back to CLI (`$MSS_RUST_EXPORTER_PATH` → `target/{release,debug}/mss-export-rs`, `:376-404`), and unavailable functions return `null`/throw so callers fall back to JS `ffmpeg.ts` / `AudioMuxer`. (`analyzeStaticSpansRust` is NAPI-only, `:593-598`.)
- **`SegmentCoordinator`** (`src/host/export/segmentCoordinator.ts:1-395`):
  - Activation (`shouldUseParallelSegments`, `:86-111`): `exportJobs > 1`, `useRustExporter !== false`, memory guardrail OK, `>= 2` idle workers, `floor(idle / (1 + queuedPeers)) >= 2` (prioritizes whole-job parallelism under multi-user load!), `>= 4` snippets, estimated frames `>= 1800` (`MIN_PARALLEL_SEGMENT_FRAMES = 900`, `:17,110`).
  - 3 phases: (1) Single worker `__prep` runs TTS once + bakes timeline + mixes single WAV into `mkdtemp(tmpdir/mss-segs-*)`; (2) `planRustSegments` partitions `[0, totalFrames)` into K slices, rendered in parallel with 1 retry per failed segment (`:247-261`); (3) `runRustConcatSegments` (`concat-mix`) performs lossless `-c:v copy` + BT.709 VUI + AAC mux (`:268-281`).

---

## 4. Host Server, RenderPool, Config & Docker

### 4.1 REST API contract (No SSE — poll-based)
Verified zero `text/event-stream` / `EventSource` handlers exist in `src/host/`. Single HTTP+WS server on port `9881` (`main.ts:192-349`).
- **Auth & security** (`VideoApiServer.ts:219-223,368-411,653-722`):
  - `MSST_API_KEY` → `MSS_API_KEY` → `server.apiKey` (empty = auth disabled; startup warns if bound to `0.0.0.0`/`::` without key, `config.ts:1182-1189`). SHA-256 + `timingSafeEqual` Bearer check.
  - CORS default loopback-only (`localhost/127.0.0.1/[::1]/::1`), override via `corsOrigins` / `MSST_CORS_ORIGINS` / `MSS_CORS_ORIGINS`.
  - IP sliding-window rate limit: **`10 req / 60 s`** (map cap 10,000, `429` + `Retry-After`) on `POST /export`, `/script/generate`, `/script/revise`, `/generate` (`VideoApiServer.ts:108-110,577-624`).
  - `express.json({ limit: '50mb' })`; error path redaction replaces `outputDir`/`tmpdir` with `[path]` (`:414-435`).
  - Cleanup timer every 60 min: removes outputs > `24 h` (`MSS_FILE_RETENTION_HOURS`), sweeps stale temp dirs (`mss-fpipe-`, `mss-hf-`, `mss-export-`, `mss-api-audio-`, `mss-audio-`, `mss-fast-`, `mss-segs-`, `playwright_`, `.org.chromium.`) > `6 h` (`:106,176-192,478-525`).
  - Graceful shutdown (`main.ts:360-405`): `beginDraining()` → `503` on new export/AI requests → abort/drain AI (`15 s`) → drain active exports (`120 s`) → stop pool, bridge, TTS lease.

| Method | Path | Auth | Notes / Contract |
|---|---|---|---|
| `GET` | `/api/v1/health` | Open (extra fields if authed) | `status, version, draining, activeExports, queuedExports, pendingExports, cleanup, videoConfig, rustExporter` (paths redacted if unauthed), `renderPool, ttsLease, tts, llm, assets, host` (`VideoApiServer.ts:739-781`, `main.ts:277-332`) |
| `GET` | `/api/v1/status` | Bearer | Active/queued/pending counts, `maxConcurrent`, IDs, last 10 `recentExports` (`VideoApiServer.ts:783-793`) |
| `POST` | `/api/v1/export` | Bearer + RL | Zod validation, cloud pre-materialize, JP TTS preflight, queue/dispatch (`:795-808`) |
| `GET` | `/api/v1/export/:taskId/status` | Bearer | `status`: `queued`/`pending`/`processing`/`completed`/`failed`/`unknown`, `elapsedSeconds`, `queuePosition` (`:810-841`) |
| `POST` | `/api/v1/export/:taskId/cancel` | Bearer | Cancels job + cleans temp dirs (`:843-848`) |
| `POST` | `/api/v1/cleanup` | Bearer | Manual retention + stale temp sweep (`:850-863`) |
| `GET` | `/api/v1/cleanup/stats` | Bearer | Last cleanup metrics (`:865-867`) |
| `GET` | `/api/v1/files` | Bearer | Paginated `.mp4/.json/.log/.txt` listing (`page, limit, sort`) (`:869-931`) |
| `GET` | `/api/v1/download/:filename` | Bearer | Strict filename + realpath containment, HTTP **`Range` 206 / 416** (`:933-1012`) |
| `POST` | `/api/v1/script/generate` | Bearer + RL | AI script generation (`timeout<=1.8e6ms`), AI slot queue (`maxConcurrent` default `min(8, max(4, workers*2))`, `maxQueue=max(8, max*4)`), writes `script-*.json` (`aiRoutes.ts:62-97,361-425`) |
| `POST` | `/api/v1/script/revise` | Bearer + RL | AI revision against existing `story` + `instruction` (`aiRoutes.ts:427-482`) |
| `POST` | `/api/v1/generate` | Bearer + RL | Generate + prewarm cloud assets + **releases AI slot immediately** before export queue (`aiRoutes.ts:484-574`) |
| `GET` | `/api/v1/resources` | Bearer | Merged local/cloud catalog for clients/bots (`assetRoutes.ts:30-37`) |
| `POST` | `/api/v1/cloud/refresh` | Bearer | Force refresh cloud catalog (`:40-58`) |
| `GET` | `/api/v1/assets/moesekai/{models,media}` | Bearer | Browse upstream models/BG/BGM (`:61-159`) |
| `POST` | `/api/v1/assets/fetch` | Bearer | Single-flight manual asset download (`409` if running) (`:161-280`) |
| `POST` | `/api/v1/tts/lease`, `/lease/release` | Bearer or Bridge token | Global GPT-SoVITS weight mutex (`TtsLeaseManager.ts:43-188`: TTL 90 s, idle reset 30 s, acquire timeout 180 s) (`ttsLeaseRoutes.ts:15-86`) |

**Internal `/bridge/*` (loopback same-Origin + random 32-byte per-boot `x-mss-bridge-token`, CORS stripped, `bridgeSecurity.ts:202-240`, `main.ts:99`)**:
- `GET /bridge/binary-stream-endpoint` (`bridgeRoutes.ts:1220-1258`)
- `GET /bridge/temp-file?path=` (contained to `tmpdir`, `499` on cancelled tombstone)
- `POST /bridge/invoke/:channel` (50 MB JSON), `POST /bridge/bin/:channel` (500 MB raw)
- `POST /bridge/proxy/{tts,translation}-fetch` (10 MB, origin+basePath allowlist, `GET|HEAD|POST` only, `redirect:'manual'`, `:8,82-120`)
- `POST /bridge/rust/compute-lipsync` (50 MB raw), `POST /bridge/rust/mix-audio-plan` (100 MB JSON)
- `WS /bridge/ws?worker=&token=` (JSON control) and `WS /bridge/ws-bin?token=` (Node fallback `kind=1` only, 128 MB max payload, `wsHub.ts:60,199-207`)
- Static router (`staticRoutes.ts:1-145`): `/resources/*` (with strict **`cloudOnly` allowlist** returning `403` for non-`cloud/` models/images/bgm/se, `voices/`, and local YAML manifests, `:14-41,58-65`, plus extensionless `/resources/images/*` probing `.webp/.png/.jpg/.jpeg`, `:69-125`), `/apifile/*` (auth-protected at `main.ts:251`), `/` (`out/webrenderer`, fonts `immutable` 1-year cache).

### 4.2 RenderPool (`src/host/pool/renderPool.ts`)
- **Timeouts**: `WORKER_READY_TIMEOUT_MS=60s`, `RELAUNCH_DELAY_MS=30s`, `BROWSER_CLOSE_TIMEOUT_MS=5s`, `WS_RECONNECT_GRACE_MS=45s`, `WATCHDOG_INTERVAL_MS=15s`, `WATCHDOG_GRACE_MS=60s` (`renderPool.ts:75-83`); launch batch concurrency `2` (`:212,1005`).
- **Dynamic `/dev/shm`** (`:85-100,384,400-405`): on Linux, calls `fs.statfsSync('/dev/shm')`; adds `--disable-dev-shm-usage` **only** if `< 256 MiB` or stat fails (Playwright passes `ignoreDefaultArgs: ['--disable-dev-shm-usage']` when `>= 256 MiB`).
- **Selection & recycling**: `pickIdleWorker()` picks ready idle worker with **lowest `exportsCompleted`** (`:1247-1259`). Per-worker recycle after `workerRecycleExports` (default `5`, excluding `__prep`/`__seg`). Shared browser recycle after `sharedBrowserRecycleExports` (default `30`) **only when all workers idle and queue empty** (`:958-1017`).
- **Memory guardrail** (`minFreeMemoryMb`, default `0` = off, `:1265-1364`): Linux reads `min(/proc/meminfo MemAvailable, cgroup v2 memory.max-(current-inactive_file) | cgroup v1 limit-(usage-total_inactive_file))`; fallback `os.freemem()`. Gates direct dispatch, buffered flush, and `canUseParallelSegments()`.
- **Cancellation**: routes to `SegmentCoordinator.cancel` or sets `abortSent=true` + WS `api:abort-export` + `bridgeLifecycle.cleanupTask` (tombstones dir for 5 min / max 500 entries, HTTP `499`, `bridgeLifecycle.ts:52-53,136-182`).
- **Diagnostics outputs** (`src/host/exportDiagnostics.ts:12-109`): writes three files asynchronously beside every `.mp4`: `.log.json` (sanitized `ExportDiagnostics`), `.log` (per-snippet/motion trace), `.report.txt` (human summary: encoder, segments, convert, color, wallMs / realtime×, pumpFps, avgAbsDriftMs, approximations, anomalies).

### 4.3 Configuration precedence & Docker/Compose
Precedence (`env.ts:122-147`, `config.ts:6-11,686-765,1206-1334`): **fine-grained `MSS_*` env > presets (`MSS_GPU_PROFILE` > `MSS_GPU_MODE`, `MSS_MEMORY_PROFILE`) > `config.yaml` (`MSS_CONFIG_PATH`) > `.env` (never overrides process env) > Zod defaults**.
- **Presets** (`config.ts:686-725`): `intel` (`encoder='intel'`, Linux `linuxGpuAngle=false` + Vulkan ANGLE), `nvidia` (`encoder='nvidia'`, Linux `--use-angle=vulkan`), `amd`, `cpu` (`libx264`); `MSS_MEMORY_PROFILE=low` (`workers=1, maxConcurrentExports=1, workerRecycleExports=2, fps=30, fastFps=30, renderScale=1.0`).
- **Extra env vars outside `config.ts`**: `MSS_CONFIG_PATH`, `MSS_ENV_FILE`, `MSS_FILE_RETENTION_HOURS`, `MSS_DIRECT_CHROMIUM`, `MSS_WORKER_PIPE`, `MSS_LLM_MAX_CONCURRENT`, `MSS_LLM_MAX_QUEUE`, `MSS_FFMPEG_PATH` (`ffmpeg.ts:26`), `MSS_VAAPI_DEVICE` (`hardware.rs:50`), `MSS_USE_RUST_NAPI`, `MSS_RUST_NAPI_PATH`, `MSS_RUST_EXPORTER_PATH` (`rustExporter.ts:301,327,381`).
- **Docker** (`Dockerfile:1-153`):
  - Base `mcr.microsoft.com/playwright:v1.63.0-noble` (aligned to `package-lock.json:3709`); `BUILD_MIRROR=cn` switches rustup/crates/npm to `rsproxy.cn` / `npmmirror.com`; global mode `sed`s `npmmirror.com` back to `npmjs.org` (`Dockerfile:68`).
  - Runtime installs Mesa GL/EGL/Vulkan, `vainfo`, amd64 Intel VAAPI/QSV (`libdrm-intel1 intel-media-va-driver-non-free libmfx-gen1.2 libvpl2`), `ffmpeg`, `fonts-noto-cjk`, `curl`; copies `out/`, `out-host/`, pruned `node_modules/`, `mss-export-napi.node`, `mss-export-rs`, `config.example.yaml`, `personas/`.
  - Sets `MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=131072` (limits glibc heap arena bloat from multi-threaded buffers), `HEALTHCHECK` hits `/api/v1/health`.
- **`docker/entrypoint.sh:1-162`**: dynamically discovers full `/ms-playwright/chromium-*/chrome-linux{,64}/chrome` (**never `chromium_headless_shell`**), applies GPU mode defaults without clobbering explicit env, prints secret-free startup banner.
- **Compose** (`docker-compose.yml:1-43`, `intel.yml`, `nvidia.yml`): `init: true`, `shm_size: 2gb`, `stop_grace_period: 150s` (exceeds 120 s drain), volumes `./{apifile,resources,cache}`. Intel overlay mounts `/dev/dri`, `group_add: [video, render]`, `ipc: host`, `MSS_GPU_MODE=intel`, `LIBVA_DRIVER_NAME=iHD`.

---

## 5. Asset Sourcing, Caching & Catalog Indexing

### 5.1 Upstream sources & dual-protocol mirror failover
- **Canonical mirrors** (`src/host/assets/http.ts:8-115`): `['https://storage.pjsk.moe', 'https://storage.exmeaning.com']`. Healthy origin pinned **10 min**; failed origin demoted **5 min** (`isLikelyOriginFailure` excludes HTTP `400/401/403/404/405/410/422`).
- **HTTP downloader** (`http.ts:12-432`): retry statuses `{408,425,429,500,502,503,504}`, `20 s` header/body-stall timeout re-armed per chunk, `Content-Length` truncation check, exponential backoff (`500 ms * 2^attempt + jitter`), `atomicWrite` via `.tmp`+rename (and `writeFileFastAsync` for bulk motion JSONs).
- **Model index** (`moesekai.ts:282-573,812-897`): ignores legacy dead `assets.pjsk.moe/sekai-extra-assets/` URLs; fetches canonical form listings `{site}/listings/{region}/canonical/live2d-model` and `live2d-motions`, resolving `{site}/{region}@{ver}/{assetName}.asset.json` + storage listing for `.model3.json`.
- **Media & SE** (`media.ts:118-355,600-776,1107-1363`): supports canonical directory-listing (`{origin}/sekai-{region}-assets/{prefix}/`) and legacy `/api/assets/bundles` pagination. Validates magic bytes (WebP `RIFF/WEBP`, PNG, JPEG) and rejects HTML error shells (10 prefixes, `:357-428`). Extracts BGM loop points from WAV `smpl`, HCA header, or `cues.json` → `<file>.loop.json` sidecar.
- **Soundtrack names** (`soundtracks.ts:16-326`): `metadata.pjsk.moe/jp/master/` → `metadata.exmeaning.com/jp/master/` → `raw.githubusercontent.com/Sekai-World/sekai-master-db-diff/master/` (7-day cache, 20 s timeout).
- **In-app UI assets** (`cloudAssets.ts:416-482`): 17 fixed paths from `https://storage.pjsk.moe/client/jp` (`jp-7.0.0`), offline-tolerant fallback.

### 5.2 Offline semantic metadata (committed JSONs in `src/host/assets/`)
Built via `scripts/assets/build-{background-names,bgm-semantics,model-se-semantics}.mjs` over a downloaded CN/JP official scenario corpus (`scripts/stories/fetch-official-corpus.mjs`, validating `TalkData[] && Snippets[]`, `pjsk-scenario.mjs` maps Actions 0/1/2/4/6/7/8 + 45 EffectTypes):
- `background-names.json`: **1,402** backgrounds (`source: cn-official-corpus:5466scenarios`; `PlaceInfo` weighted 10× vs `Telop` 1×).
- `bgm-semantics.json`: **421** tracks (`source: soundtracks+corpus:2370scenarios`; mood/unit/scene tags from `musicSoundTracks` + dialogue keywords).
- `model-metadata.json`: **575** models (`characterId, unit, outfitCategory, outfitLabel, isDefault, isSubCharacter, model3Path, cloudPath`).
- `se-semantics.json`: **1,991** SE cues (regex + surrounding ±2 snippet dialogue context).

### 5.3 Unity motion conversion & 3-layer motion3 donor
- **`src/host/assets/motion3.ts:1-535`**: exact cubic-polynomial-to-Cubism-Bezier conversion (NOT polyline sampling!) for both `sse-motion.json` (`[d,c,b,a]` coeffs) and `live2d-motion` clip v2 (CRC-32 binding resolver from `.moc3` binary strings for `Parameters/{id}` hash `0xdcb67730` and `Parts/{id}` hash `0x8c4054fa`, `:96-149`). Maps `OnLive2DInvokeUserData` → `motion3.UserData` for blink timing. Runs at concurrency `16` during `downloadModel` (`moesekai.ts:1269`).
- **Motion3 donor** (`shared.ts:54-120`, `cloudAssets.ts:949-1066`, `resourceCatalog.ts:844-903`): outfits with zero own body motions borrow from same-`characterId` (or same-`subStem` `sub_*`, excluding non-human `dayo|robo|mascot|...` and `back*/black*`) preferring same generation (`v2` vs `v1`) → `isDefault` → id. `lendDonorMotions()` materializes donor if absent, copies missing `motions/*.motion3.json`, updates target `model3.json` atomically, and records `motionDonor`.

### 5.4 On-demand cache, `cloudOnly` isolation & AI catalog view
- **Cache layout**: `{assets.cacheDir}/catalog.json` (TTL `6 h`, re-applies built-in BG metadata on load, `cloudCatalog.ts:43,688-703`), `{cacheDir}/motion/{bundle}/` (resumable shared motion cache), `{resources}/{models,images,audio/bgm,audio/se}/cloud/`, `{resources}/inapp/{ver}/`.
- **Single-flight locks** (`cloudAssets.ts:68-88`): `modelLocks`, `backgroundLocks`, `bgmLocks`, `seLocks`, `inappFileLocks` shared between `/generate` prewarming (`prewarmCloudAssets`) and export materialization (`resolveStoryCloudAssets`, 6 parallel pools: `modelConcurrency<=4`, `mediaConcurrency<=6`).
- **`cloudOnly: true` isolation**: skips local YAML manifests/files in `ResourceCatalog` (`resourceCatalog.ts:658,725-731,800`), rejects non-`cloud/` refs in `resolveStoryCloudAssets` (`cloudAssets.ts:1244-1279`), `bridgeSecurity.ts:127-135`, and `staticRoutes.ts:14-41`.
- **Exposed schemas**: `GET /api/v1/resources` returns `ResourceCatalogData` (`models[], images[], imageDetails[], voices[], bgm[], bgmDetails[], seDetails[], cloudOnly?, cloud?`; 30 s TTL invalidated by `cloud.generatedAt`). AI consumes `CatalogView` (`prompt.ts:852-867`) with prompt budgets `imageList=80`, `bgmList=40`, `seList=30` (`prompt.ts:2501-2589`), filtering out solid curtains, illustrations (unless asked), back-view models, and banned SEs (`se00249`, `se00005`).

---

## 6. AI Story Harness, Vector RAG, Personas, Camera & TTS

### 6.1 Unified 3-phase writer (`src/host/ai/storyWriter.ts`, `staged/*`, `agent/*`)
- **Modes** (`config.ts:462`, `storyWriter.ts:2080-2113`): `single` (also forced for `mode==='chat'`), `staged` (default), `agent` / `hybrid` (functionally merged into `generateUnified({ explore: true })`).
- **Stage model routing & caching** (`llm.ts:341-576`):
  - `chainFor(stage)` tries `[stageOverride.model ?? config.model, ...stageOverride.fallbackModels, ...config.fallbackModels]` (`:372-390`); skips switching on `abort`/`401`/`403`; auto-drops `response_format` on `400`/`422` when `jsonMode==='auto'` (`:604-618`).
  - **Prompt caching**: builds byte-identical `sharedPrefix` after `cast` (`buildSharedContextPrefix`, `staged/helpers.ts:1344-1382`, injected into every stage's `system` prompt with `cacheKey: sharedPrefix`, `storyWriter.ts:2347-2361`). Supports `anthropic` (`cache_control: ephemeral`) and `openai` (`prompt_cache_key = sha1(cacheKey)`), plus optional host `responseCache`.
  - **Truncated JSON salvage**: `repairTruncatedJson()` (`llm.ts:193-308`) enabled on `SALVAGE_STAGES` (`cast`, `polish`, `critic`, `emotion*`, `staging`, `direction*`, `director-review`), **NOT** on `dialogue*` (`storyWriter.ts:2390-2401`).
- **Phase 1 — Read-only exploration (`agent/phase1Explore.ts:72-532`)**:
  - Whitelist: `PHASE1_EXPLORE_TOOLS = {lookup_character, search_official_corpus, search_assets}` (subset of 15 tools in `toolkitDefinitions.ts:1-729`), `2..4` turns.
  - Native function calling → on `toolCallingUnsupported` switches to **ReAct JSON envelope** → on other errors falls back to `staged-fallback`.
  - **Strict context isolation**: tool conversation history is discarded; only `researchBrief` (`<=2200` chars) enters Phase 2 (`storyWriter.ts:2290-2330`).
- **Phase 2 — Cast, locks & dialogue**:
  - **RAG Pass A** (`cast`), **`cast`** (`normalizeCastPlan` / `fallbackCastPlan` share `assembleDeterministicCast`, `staged/cast.ts:152-351`: caps `8` default / `16` explicit / `28` multi-unit / `30` all / `8` scenes; 1-mention max 2, single-line max 1, `>=2` non-group strict; enforces outfit keywords, `backgroundLock`, `sceneBackgroundLocks`, `userBgmLock`, verbatim `quotedLines` only).
  - **RAG Pass B** (`dialogue`), **`dialogue`** → `dialogue-repair` → `dialogue-cast-repair` (silent named cast) → `dialogue-expand`/`-2` (`estimateDialogueSeconds < 0.8 * target`) → `condenseDialogue` → quote repair → `dialogue-polish` (temp `0.35`, accept-if-better) → `dialogue-persona-critic` (temp `0.3`) → deterministic cleanups (`stripSpokenInnerMonologue`, `repairAdjacentRepeatedLines`, `repairDialogueAddresses`, `reduceEllipsisOverload`) → hard quote gate (`storyWriter.ts:2490-2929`).
- **Phase 3 — Parallel compile, validate & director review (`storyWriter.ts:2931-3449`)**:
  - Parallel `Promise.all`: **`emotion`** (Voice Direction, temp `0.25`, min coverage 30%, `ttsSpecialScene <= 15%`, 5-pass `stabilizeEmotions`, optional `emotion-repair`) chained into **`tts-translate`** (chunk 12, conc 4) alongside **`staging`** (`enrichStagingBaseline` BG/BGM locks, `maxBgmPlays` cap, stop recovery ≤2 lines, SE auto-fill).
  - **`direction`** (+ `direction-repair` / `fallbackDirection`, short ≤16-char lines drop 2nd beat motion, listener budget 18%, speaker motion cap 80%) → **`direction-density`** (triggers if lines ≥6 & coverage < 0.6, target 0.72).
  - `composeStory()` (`staged/composer.ts:1846-2217`; Talk delay budget ≤12%, `suppressCollidingMotionSnippets`, `normalizeLayoutTransitionBarriers`, `syncTalkEmotionContinuity`) → `alignStoryTtsEmotionsAndCaptions` → `enforceOfficialStoryInvariants` → optional **`director-review`** (≤12 patches, whitelisted ops, re-validated; keeps original on failure).

### 6.2 Linters & semantic guards
- **`dialogueLinter.ts:1-1642`**: 27 codes (`therapy_cliche`, `ai_slop_phrasing`, `stage_direction_leak`, `inner_monologue_spoken`, `moralizing_ending` [last 2 lines], `uniform_cadence` [≥5 lines Δ≤3], `exclamation_overload` [>0.28], `ellipsis_overload` [>0.30], `address_mismatch`, `gender_label_violation`, `persona_ooc`, `prompt_coverage_gap`, `prompt_quote_missing` [exact `includes`], `prompt_plot_order`, `prompt_avoid_violation`, `prompt_secret_leak`, `monologue_overload` [6 lines >26 chars], `speaker_imbalance` [>0.72], `repetitive_opener` [≥3], `antithesis_tick`, `zero_width_char`, `adjacent_repeat` [LCS≥8], `non_cast_character`, `cast_silent`, `phrase_repetition`, `prompt_length_violation`). `shouldPolish = hasHigh || issues.length >= 2` (`:1635-1641`).
- **`officialLinter.ts:1-3885`**: enforces 7 PJSK invariants (`Talk.delay == 0` share `>= 85%`, zero ±100px Slow slide, no repeat body motion `< 0.4 s` after `LayoutAppear`, `closeWindowOnFinish` before transitions/breaks ≥300 ms, effect pairing, catalog animation validity, `Normal ≤2` stage slots / `Three` banned), auto-closes dangling effects in last 4 snippets, clamps Irodori speeds (`0.92–1.08` normal, `0.85–1.18` climax) and `ttsSpecialScene <= 15%`, strips zero-width chars, caps emoji to 2. `auditStoryActingAndFidelity` + `actingAudit.ts:352-775` score prop-motion mismatches, `stale_normal_facial_run >= 4`, `repeated_motion_run >= 4`, `listener_frozen >= 4`, `listener_tense_smile_flip`, `simultaneous_motion_collision < 0.25`.
- **`bgmGuard.ts:1-1299`**: 10-step `detectSceneSekaiContext()` prevents SEKAI-exclusive tracks playing in real-world scenes or wrong units (`isBgmAllowedInScene`, `:673-698`); user-requested BGM locks exempt.
- **`castIntent.ts:1-863`**: unified alias/romanization/honorific/VS-unit intent extractor with explicit-unit-keyword matching (no member-name voting), single-char compound guards (e.g. `新宿` won't match `远野新`), absent-mention exclusion.
- **`facialSemantics.ts:1-2537`**: parses real `.motion3.json` curves (`eyeOpen <= 0.08`, `shadow > 0.15`, `browY <= -0.25`) to classify 18 facial roles / 17 motion roles and validate compatibility against line dramatic mood.

### 6.3 Vector RAG & SQ8 cache (`src/host/rag/`)
- **Embedding client** (`embeddingClient.ts:24-203`): default `qwen3-embedding-8b` (auto `Instruct:/Query:` prefix), batch ≤128, query LRU 256, L2-normalized `Float32Array`.
- **Rerank client** (`rerankClient.ts:4-261`): default `qwen3-reranker-8b` at `/rerank`, `candidatePool=32`, sigmoid calibration for raw logits (`:82-98`), multi-vendor parser (`results[] | data[] | output.results[]`), retries 400/422 with inline instruction, gracefully returns `null` on failure.
- **SQ8 binary index** (`vectorIndex.ts:6-429`): magic **`'PJSK'`**, version `1`, `QUANT_SQ8_SYM = 2`, `16-byte LE` header + `N * f32` scales + contiguous `N * D * i8` matrix (`<domain>-<modelSlug>-<dims>d/embed-cache.{sq8.bin,index.json}`), keyed by `chunkHash = sha256(text).slice(0,32)`. `IncrementalSq8Cache` loads contiguous `baseData: Int8Array` + appends `extraRows[]`, prunes stale hashes only when coverage `>= 70%`.
- **Hybrid retriever** (`retriever.ts:28-1314`):
  - CJK bigram + ASCII + canonical entity (`char:*`, `unit:*`, `kw:*`) BM25 (`k1=1.2`, `b=0.75`, phrase hit bonus up to `1.5`, coverage bonus `2.0`).
  - Dense: all rows if `<= 2000`, else all cached + top-160 uncached prefiltered (`0.78*lex + 0.16*char + 0.06*recency`); score `0.75*maxSim + 0.25*meanSim`. Embedding failure seamlessly drops to `lexical_fallback` (floor `0.35`).
  - RRF (`k=60`): hybrid weights `dense 1.0 / lex 0.75 / char 0.35`; reserved seats for `dialogue_voice` & `worldview_lore` (≤4 each).
  - Final blend (hybrid+reranked): `0.65*rr + 0.20*dense + 0.10*lex + 0.05*ch` + recency boost (`0.10 * factor`, `0` for lore) + cast co-occurrence bonus (`0.05/0.08`), cap `1.2`.
  - Adaptive truncation (elbow delta `0.065`, relative drop `0.78`, `maxChunks=12`, soft `1800` / max `4800` chars), ±1 neighbor expansion on top-2 hits, Jaccard dedup `> 0.75`, `maxPerStory=2`.
- **Corpus chunking** (`storyCorpus.ts:8-2069`): `WINDOW_SIZE=8`, `WINDOW_STRIDE=6` (2-line overlap), `.jsonl`/`.jsonl.br`, domain isolation guard rejects foreign `bdon.moe`/`ournotes` payloads (`:14,731-767`), personas chunked as lore (`1200–1450` chars).

### 6.4 Character profiles (`src/host/ai/personas.ts`, `personas/pjsk/`)
- 58 `.md` files (28 main/sub + 30 unit-scoped Virtual Singers across 5 units). Loader supports optional YAML frontmatter (`personas.ts:38,437-457`), though shipped files have **no frontmatter** and rely on H1/heading inference (`核心机制`, `角色档案/基本信息/心理模型`, `知识与边界` w/ fixed 称呼, `交互协议`, `语言与风格`, `共情公式`, `上下文与逻辑`, `环境感知`, `安全与防御协议`).
- `stripPersonaProtocolNoise()` removes chatbot-defense boilerplate; section-aware char budgets: `planning=4200`, `dialogue=11000`, `acting=2200` (`:689-691`).
- Scoring (`personaFor`, `:594-684`): exact name `+100`, unit match `+200/+220`, VS unit mismatch `-120`, variant context `+150/-150`.

### 6.5 Camera snippets (500 ms default, commit `ac65e03`)
- `src/renderer/src/snippets/{CameraMove,CameraZoom,DollyZoom}Snippet.ts:9` all call `normalizeEffectDurationMs(this.data.data.duration, 500)`.
- `src/common/types/Story.ts:480,490` default `CameraMove`/`CameraZoom` `duration` to `500` (**note gap**: `DollyZoom` at `:498` lacks `.default(500)`!).
- `TimelineCalculator.ts:146-148` sets `SNIPPET_TYPE_DEFAULTS` for `CameraMove`, `CameraZoom`, `DollyZoom` to `500`.

### 6.6 TTS pipeline (`TTSService.ts`, `TTSManager.ts`, `ConcurrentExportPipeline.ts`, `LipSyncCoordinator.ts`)
- **Dual providers** (`TTSService.ts:14-617`):
  - **GPT-SoVITS**: global server weights protected by host FIFO lease (`POST /api/v1/tts/lease` → `/set_gpt_weights` + `/set_sovits_weights` → `/tts` → release; `404`/3 network errors permanently disable lease). Concurrency capped to **`2`** (`ConcurrentExportPipeline.ts:291-296`).
  - **IrodoriTTS** (`/v1/audio/speech`, stateless): refuses non-Japanese input (`isJapaneseSpeechText`, `ttsText.ts:65-67`; host preflight auto-translates or returns `400`, `main.ts:218-224`); per-line overrides (`ttsCaption`, `ttsSpeed`, `ttsSpecialScene`, `speakerKvScale=1.15`, `speakerKvMinT=0.9`, `cfgScaleCaption=3.5/4.2`, `cfgScaleSpeaker=5.0`, max 2 emoji, `\u200D` ZWJ preserved, `ttsText.ts:12-57,591-898`). Uses full concurrency (`maxConcurrentTts=4` in `VideoExportManager.ts:829-832`).
- **Concurrent lookahead**: `ConcurrentExportPipeline` (`ttsLookahead=4`, `maxConcurrentTts=4`, injectable virtual-clock-safe `waitMs/nowMs`, O(1) incremental time cursor, `non_verbal_skip` for pure punctuation, event-driven `waitForTTSReady`). `onTtsReady` triggers `LipSyncCoordinator.predecode()`, which calls `POST /bridge/rust/compute-lipsync` (fallback `OfflineAudioContext.decodeAudioData`) and prewarms the next 3 ready Talks (`VideoExportManager.ts:1771`).
- **Telemetry**: `buildTtsTelemetrySummary()` (`ConcurrentExportPipeline.ts:19-94`) + `TTSService.synthesizeIrodori()` (`:580-589`) emit wire-level per-line logs: `emo=`, `ref=<last-2-segments|none>`, `unit=`, `pack=`, `cfg_cap=`, `cfg_spk=`, `special=`, `caption=`, `input=`.

---

## 7. BandoriTheater Blueprint: Reuse, Adapt, Avoid & Engineering Lessons

### 7.1 Reuse verbatim (clean-room / license-compliant — note GPL-3.0!)
> **License note**: SekaiTheater is **GPL-3.0** (`package.json:5`), and bundled `live2d.min.js` / `live2dcubismcore.min.js` are under Live2D's proprietary redistribution EULA (`RedistributableFiles.txt:1-6`). Verify license compatibility before copying code verbatim.

- **Direct Chromium launcher** (`directChromium.ts`) + dynamic `/dev/shm` `< 256 MiB` check (`renderPool.ts:85-100`).
- **60 Hz VirtualClockController** (incl. `MessageChannel` microtask-first flushing, `SAME_FRAME_TIMER_CAP=1024`, heap-scan bypass, `nativeSetTimeout` capture) + `framesForSeconds` / `storyStepsForVideoFrame` accumulator math.
- **GpuYuv420Converter** (BT.709 limited-range I420/NV12 shaders, 2×2 `GL_LINEAR` chroma fetch, shared-context `enqueueTextureAsync`, async PBO ring) + `BinaryWsClient` + `WorkerPipeTransport` (as fallback if Playwright is ever used).
- **Native Rust export workspace** (`mss-encode`: `color.rs`, `hardware.rs` QSV `veryfast + async_depth 4` / VAAPI `low_power` / `OnceLock` cache / `filter_chain_for_input`, `pipe.rs` `QUEUED_FRAMES=8` + `PipeBuf::Shared` recycle + deadlock-free abort, `segments.rs` `concat-mix`; `mss-bridge` 16 B LE binary WS protocol; `mss-core` `build_concat_list` exact µs manifest; `mss-napi` async tasks).
- **Host security & ops patterns**: `bridgeSecurity.ts` (realpath containment, Origin strip, per-boot 32 B token, tombstone `499`, proxy allowlist), `VideoApiServer.ts` (`Range` 206/416, draining `503`, IP rate limiter, path redaction), `TtsLeaseManager.ts`, `ExportDiagnostics` 3-file output (`.log.json`/`.log`/`.report.txt`), `Dockerfile` (`MALLOC_ARENA_MAX=2`, full Chromium discovery, `shm_size: 2gb`, `stop_grace_period: 150s`), `scripts/run-tests.mjs`, `scripts/export/build-rust-exporter.mjs`.
- **Generic AI infrastructure**: `llm.ts` (`chainFor(stage)`, `promptCache`, `repairTruncatedJson`, `jsonMode:'auto'`), `phase1Explore.ts` (read-only Phase 1 + strict context isolation + ReAct fallback), `vectorIndex.ts` SQ8 cache (change magic from `'PJSK'` to `'BDTH'`!), `embeddingClient.ts` / `rerankClient.ts`, `ConcurrentExportPipeline` lookahead + telemetry.

### 7.2 Adapt for BanG Dream! / MyGO!!!!!
- **Live2D Cubism 2.1 vs 4/5**: SekaiTheater optimizes **Cubism 4** (`CubismWebGL2Optimizer.ts`, `renderer.setModelColor`), while classic GBP / MyGO!!!!! / Ave Mujica assets require **Cubism 2.1** (`live2d.min.js`)! Do **not** assume `CubismWebGL2Optimizer` or `renderer.setModelColor` work on Cubism 2.1 models (`ModelLayer.ts:95-119` falls back to `ColorMatrixFilter` FBO for non-Cubism 4!). Either implement a Cubism 2 batcher/color-tint hook or budget for `ColorMatrixFilter` overhead.
- **Asset layer**: replace `moesekai.ts` / `media.ts` / `soundtracks.ts` / `motion3.ts` with a Bestdori resolver (`buildData.asset`, `.moc`/`.mtn`/`.exp.json`, `1024×1024` anamorphic BG un-squeeze, `text/html` 200 SPA-shell guard, region fallback). Keep `http.ts` mirror failover, stall timeouts, `atomicWrite`, single-flight locks, and `cloudOnly` isolation.
- **Timeline & audio constants**: replace PJSK `ProjectSekai.acf` ducking (`0.75/0.80/0.90`, `SquareReverse(0.5)`), `word_interval=0.06s`, and `LIP_LEVELS` with GBP-measured values (and anchor audio events directly to planned story frames for sample-reproducible exports, `doc/optimization-audit-2026-12-15.md:123`).
- **AI harness & linters**: replace `bgmGuard.ts` (SEKAI scopes → band/live/school/era scopes), `castIntent.ts` (5 units + VS → 9 Bandori bands + honorifics), `facialSemantics.ts` (parse `.exp.json`/`.mtn` instead of `.motion3.json`), `personas/` (author clean YAML-frontmattered Bandori personas so `loadPersonas` doesn't rely on regex heading scraping), and `officialLinter.ts` (GBP 5-slot layout, motion/expression distributions, camera grammar).
- **Camera defaults**: unify `.default(500)` on `CameraMove`, `CameraZoom`, **and** `DollyZoom` in Zod schema — or adopt NotesTheater's richer `Focus`/`Zoom`/`PanV2`/`Track` system with explicit `0` hard cuts.

### 7.3 PJSK-specific debt & pitfalls to AVOID
1. **Hardcoded PJSK assumptions across shared layers**: `'PJSK'` SQ8 magic (`vectorIndex.ts:6`), `bdon.moe`/`ournotes` foreign-domain regex (`storyCorpus.ts:14`), PJSK character IDs `1/4/8/12/17/18` loud lip-sync list (`timing.ts:302`), `Wonderhoy` sanitize (`officialLinter.ts:831-835`), `se00249`/`se00005` bans, `bg_c000501` SEKAI IDs, and `MIZUKI_SPEAKER_RE` (`dialogueLinter.ts:978-982`) — extract domain packs from day 1!
2. **Legacy export naming & monolithic files**: `JpegFrameSink.ts` actually sends raw NV12/I420; `VideoExportManager.ts` is 2,825 lines, `officialLinter.ts` 3,885, `storyWriter.ts` 3,625+, `validate.ts` ~4,000, `AdvancedModel.ts` 3,055. Split cleanly by responsibility from the start.
3. **Config & default drift**: duplicate fallbacks (`maxOutputMbps` `6.5` vs `3.5`; `crf` `27` in bridge vs `23` in NAPI; `dedup` `true` in bridge vs `false` in NAPI; `soundtrackBase` dead jsDelivr default in `config.ts:509`; `DollyZoom` missing `.default(500)` in `Story.ts:498`; `AmbientColor` RGB mismatch between `BackgroundLayer.ts:52` and `ModelLayer.ts:132-135`; `stageOrder` omitting 3 stage names; `agent` vs `hybrid` collapsing silently; `revise()` always reporting `pipeline:'staged'`). Single source of truth!
4. **Silent permanent caching of transient failures**: `resolveFastUseWebCodecs` caches `null` permanently per page (`VideoExportManager.ts:683`), `TTSService` disables GSV lease permanently after 3 network errors (`TTSService.ts:667-671`), and `hardware.rs` `PROBE_CACHE` never expires — add negative TTLs.
5. **Non-blocking `exportVideoFast` pitfalls**: `dialogue*` missing from `SALVAGE_STAGES` (`storyWriter.ts:2390-2401`); `duck.rs` release slice assumes `end_sample <= total_samples`; `PipeSession::Drop` leaves `.partial.mp4` on disk if dropped without `finish()`/`abort()` (`pipe.rs:735-750`); `write_pipe_frame_async` copies the Node `Buffer` (`mss-napi/src/lib.rs:550`); `mss-export-rs` `plan-segments` doesn't enforce `jobs >= 1` in CLI; `build-model-se-semantics.mjs` has zero CLI flags.
6. **Doc/comment drift & unmeasured perf claims**: add GPU timer-query instrumentation before claiming GPU bottlenecks (`doc/optimization-audit-2026-12-15.md:120,132`) and assert PBO slot counts / catalog counts from code rather than duplicating numbers in docs.
7. **Inconsistent `AmbientColor` / non-reusable `CubismWebGL2Optimizer`**: `CubismWebGL2Optimizer` mutates global prototypes with no uninstall and has zero batch telemetry.

### 7.4 Security advisories, CVEs & CI lessons
- **CVEs**: Zero `CVE-*` / `GHSA-*` references or `overrides` exist in the repository; security posture relies on `SECURITY.md` hardening (Bearer auth, loopback `/bridge/*`, realpath checks, IP rate limit, non-root, `0600` `.env`). **Note**: `express ^5.2.1`, `ws ^8.18.0`, `playwright 1.63.0` should still be scanned via `npm audit` / `cargo audit` in BandoriTheater CI.
- **Verified CI lessons from commit `7362f5f` (2026-12-25)**:
  1. **Cross-platform path normalization (`src/host/assets/soundtracks.ts:94`)**: `path.basename()` fails on Linux CI when given Windows-style backslash strings (`audio\bgm\bgm00003.mp3`). Always normalize via **`path.posix.basename(value.trim().replace(/\\/g, '/'))`**.
  2. **FFmpeg 7.0.2 `scale` color-matrix regression (`scripts/export/color-blocks.test.mjs:101`)**: `scale=out_color_matrix=bt709:out_range=pc,format=yuvj420p` failed/shifted in Ubuntu FFmpeg 7.0.2 unless preceded by **`setparams=colorspace=bt709,`** (`setparams=colorspace=bt709,scale=out_color_matrix=bt709:out_range=pc,format=yuvj420p`). Always tag colorspace *before* `scale`!
  3. **Parallel segment test duration threshold (`scripts/export/export-perf.test.mjs:823`, block `:821`)**: `SegmentCoordinator.shouldUseParallelSegments()` requires `estimatedSec * fps >= 1800` (`MIN_PARALLEL_SEGMENT_FRAMES * 2`); test fixtures with 12 Talk lines needed `delay: 3.0` (not `1.0`) to cross the threshold at 60 fps.
- **Docker/npmmirror lockfile lesson (`Dockerfile:66-69`)**: `package-lock.json:3710` resolved packages from `registry.npmmirror.com`; international builds must rewrite mirror URLs back to `registry.npmjs.org` — keep lockfiles pinned to the canonical public registry and apply mirrors only at install time.
- **Recent performance & quality commit milestones**:
  - `d60e0ac` (2026-12-25): 2× Worker 32 KB chunked WS pipe (`41.4 fps / 1.32× rt` under Playwright), parallel AAC pre-encode, shared browser recycle.
  - `bacd05d` (2026-12-25): unified `castIntent.ts`, absent-mention masking, strict cast/BG/BGM/outfit locks, per-scene locks, dialogue completeness.
  - `5f00099` (2026-12-25): dropped ambient `ColorMatrixFilter` FBOs + `WEBGL_multi_draw` Live2D batching (**`-33% renderMs`, `46.9 fps / 1.48× rt`**).
  - `428f344` (2026-12-25): Direct Chromium (zero CDP sniffing), single-WS pipe, pooled `Shared` buffers (fixing 1.2 GB leak), VAAPI `-low_power 1`.
  - `ae90a20` (2026-12-25): static standing-pose fallback + `suppressCollidingMotionSnippets`.
  - `ac65e03` (2026-12-25): defaulted omitted camera effect durations to `500 ms` (`CameraMove`/`CameraZoom`/snippets/timeline; `DollyZoom` schema still missed).
  - `7362f5f` (2026-12-25): `path.posix` `soundtrackKey`, FFmpeg 7.0.2 `setparams=colorspace=bt709`, parallel segment test duration fix.
