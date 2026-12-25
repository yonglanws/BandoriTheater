# 系统架构指南

[返回文档总览](README.md) · [返回项目首页](../README.md)

本文档介绍 `BandoriTheater` 的总体架构、子系统模块边界、核心数据流以及当前版本（`v0.1.0`）的接线状态。

## 总体数据流

```mermaid
flowchart LR
  Client["调用方 / 脚本 / Web 客户端"] --> API["Express 5 HTTP API\nsrc/host/api/server.ts"]
  API --> Config["配置加载\nsrc/host/config/loader.ts"]
  API --> Assets["Bestdori 资源与目录\nsrc/host/assets/*"]
  API --> AI["AI 编剧 + Linter\nsrc/host/ai/*"]
  AI --> RAG["BDTH SQ8 向量检索\nsrc/host/rag/*"]
  AI --> Semantics["官方挖掘语义字典\nsrc/host/assets/semantics/*"]
  AI --> Assets
  API --> GBP["GBP 官方剧本导入\nsrc/common/bandori/gbpImporter.ts"]
  API --> TTS["TTS 客户端 / 管线\nsrc/host/tts/*"]
  API --> Export["导出层（adapter.ts 待接）\nsrc/host/export/*"]
  Export --> Pool["Direct Chromium 渲染池\nsrc/host/pool/*"]
  Pool --> Renderer["PixiJS 7 + Cubism 2.1 + DOM UI\nsrc/renderer/*"]
  Renderer --> YUV["WebGL2 BT.709 I420/NV12 PBO\nsrc/renderer/engine/gpuYuv420.ts"]
  YUV --> Bridge["WS /bridge/rs-stream\n64-hex 临时令牌"]
  Bridge --> Rust["Rust 7-crate 导出工作区\nnative/bandori-export-rs/"]
  Rust --> FFmpeg["FFmpeg BT.709 限幅封装\nMP4 输出"]
```

## 核心子系统与模块边界

| 子系统 | 目录 | 核心职责 | 当前状态 |
| --- | --- | --- | --- |
| 共享契约与 IR | `src/common/` | `StoryScript`（`bandori.story-script/1`）、API DTO、配置 Schema 与 `BANDORI_*` 映射、桥接协议、`timing.ts` 60 Hz 帧累积 | 完整 |
| 乐队/角色/GBP | `src/common/bandori/` | 9 支乐队、45 位标准角色（`1..40` + `337..341`）、19 键官方 GBP 导入器（16 种特效、`00_Muon`、`900000`） | 完整（中场换装预加载为已知待办） |
| 配置加载 | `src/host/config/` | YAML、`.env`、预设与 `BANDORI_*` 环境变量合并，安全绑定警告 | 完整 |
| Bestdori 资源与目录 | `src/host/assets/` | 礼貌限速抓取、区域回退、SPA 拦截、magic-byte 校验、跨包 `_general` 解析、Ave Mujica 覆盖层、语义字典加载 | 完整 |
| 向量检索（RAG） | `src/host/rag/` | `'BDTH'` 连续内存 SQ8 索引、元数据预过滤、BM25 + CJK bigram 词法回退、GBP 语料切片 | 完整 |
| AI 编剧与 Linter | `src/host/ai/` | `staged.ts`、`longStory.ts`（行 ID 4 阶段）、`catalogSelection.ts`、`ttsText.ts`、`bandoriLinter.ts`（19 规则 + 确定性修复） | 完整（`agent`/`single` 未路由） |
| HTTP API 与 SSE | `src/host/api/` | Express 5 `/api/v1`、SHA-256 + `timingSafeEqual` Bearer 鉴权、滑动窗口限流、CORS、SSE 回放环、`/bridge/*` WS 令牌校验 | 主体完成（存在 SPA 遮蔽 GET 与未注册路由，见 [API 参考](api.md)） |
| TTS 语音 | `src/host/tts/` | `gpt-sovits` / `irodori`（server-54 嵌套载荷）、`bangOneshotRegistry.ts`（ID `1..35`）、语速锁、前瞻窗口并发 | 模块完整（未接入宿主主导出流程） |
| 浏览器池 | `src/host/pool/` | Direct Chromium HTTP-only DevTools 启动（零 Playwright CDP）、Linux 256 MiB `/dev/shm` 阈值、内存/cgroup 护栏、Worker/浏览器回收 | 完整 |
| 导出适配器与分段 | `src/host/export/` | `adapter.ts` 端到端桥接（回环资源服务器 + AssetCache + TTS + Direct Chromium + FFmpeg 混流）、4 层 BT.709 FFmpeg 构建器、`rustExporter.ts`（NAPI → CLI → `none`）、`segmentCoordinator.ts` | 完整（已通过 1080p 实片 E2E） |
| 原生 Rust 工作区 | `native/bandori-export-rs/` | Edition 2024 7-crate：`bandori-core`、`bandori-media`、`bandori-pipe`、`bandori-audio`、`bandori-bridge`、`bandori-cli`、`bandori-napi` | 完整（`cargo test` 通过） |
| 舞台渲染器 | `src/renderer/` | `VirtualClock` 60 Hz、`UtSystem` 锁、Cubism 2.1 动态加载、`beforeModelUpdate` 口型与眨眼、GBP CN 实测 DOM/SVG UI、WebGL2 BT.709 PBO | 完整（独立端到端渲染已验证） |

## 典型请求时序

### 1. AI 生成多场剧本（`POST /api/v1/story/generate`）

```mermaid
sequenceDiagram
  participant C as Client
  participant S as server.ts
  participant M as main.ts (StoryService)
  participant L as longStory.ts
  participant A as AssetCache / Catalog
  participant R as BDTH RAG
  participant G as LLM

  C->>S: POST /api/v1/story/generate { prompt, bandIds, language }
  S->>S: Bearer 鉴权 + 滑动窗口限流 + Zod 校验
  S->>M: generate(request)
  M->>A: 读取 backgrounds / bgm / se / outfits
  alt 目录含 backgrounds 与 outfits
    M->>L: generateLongBandoriStory(...)
    L->>G: Pass 1 规划 + 理解契约（最大 2 人同屏）
    L->>G: Pass 2 纯台词写作（l1..lN）
    L->>R: 检索官方剧情范例（BDTH SQ8 / BM25）
    L->>A: ensureModelManifest(bundleKey) 读取真实动作/表情清单
    L->>G: Pass 3 按行 ID 分镜（禁用镜头）
    L->>L: 合并台词 + 19 规则 Linter + 确定性修复
    L->>G: Pass 4 日文 TTS 翻译与情绪 caption 导演
    L-->>M: { story, lint, exemplars, ttsReport, warnings }
  else 目录为空
    M->>M: 回退 generateStagedStory(...)
  end
  M-->>S: { story, diagnostics, ragHits }
  S-->>C: 200 OK
```

### 2. 导出链路设计（目标接线 vs 当前状态）

设计目标链路为：

1. `POST /api/v1/export` 校验 `StoryScript` 后返回 `202 { jobId, statusUrl, eventsUrl, cancelUrl }`。
2. 导出适配器（`src/host/export/adapter.ts`）从 `RenderPool` 租用 Direct Chromium 页面，打开渲染器并附带本次进程随机生成的 64-hex `bridge` 令牌。
3. 渲染器通过 `VirtualClock` 以 `1/60 s` 固定步进驱动 Live2D 与 UI，经 WebGL2 着色器打包为 BT.709 限幅 I420/NV12，通过 `/bridge/rs-stream` 二进制 WebSocket 推给原生 Rust 管道（`bandori-napi` / `bandori-cli`）或 FFmpeg。
4. 进度经 `JobEventStream`（`GET /api/v1/jobs/:id/events`）通过 SSE 实时推送并支持 `Last-Event-ID` 断点回放。

> [!WARNING]
> **当前实际状态**：`src/host/export/adapter.ts` 尚未创建，`src/host/main.ts` 动态导入失败后将 `jobs` 服务留空，因此 `POST /api/v1/export` 会返回 `503 { code: "missing_sdk" }`；BGM / SE / TTS 音轨混流（`rustExporter.mixWav` 与 `TtsPipeline`）也尚未接入宿主主导出流程。渲染器本身的无头导出已通过独立脚本完成 1080p 30 fps 真实音视频验证。

## 宿主启动顺序

`src/host/main.ts` 按如下顺序初始化：

1. `loadBandoriConfig()`：读取 `.env`、YAML 配置、GPU/内存预设与 `BANDORI_*` 细粒度环境变量；若绑定 `0.0.0.0` 且无 `apiKey`，输出安全警告。
2. `createAssetCache()` + `createCatalogService()`：初始化 `cache/` 路径并加载 `cache/catalog/*.json`（缺失时以空数组启动）。
3. 加载可选的 `cache/rag/corpus.sq8.bin`（`'BDTH'` 索引）。
4. 初始化 `LlmClient` 与 `TtsClient`（当前启动时未挂载 `bangOneshotRegistry` 音色表，需由调用方或后续接线传入）。
5. 生成每进程随机 64-hex WebSocket 桥接令牌（与 HTTP Bearer 鉴权完全独立）。
6. 尝试动态导入 `./export/adapter.js` 中的 `createExportBridgeAdapter`（当前不存在，降级为 `null`）。
7. 创建并启动 Express 5 服务，注册 `SIGINT` / `SIGTERM` 优雅停机排空。
