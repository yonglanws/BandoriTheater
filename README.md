<div align="center">

# BandoriTheater

**Clean-room headless BanG Dream! / MyGO!!!!! / Ave Mujica 16:9 story video generator**

[![Node](https://img.shields.io/badge/Node-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Rust](https://img.shields.io/badge/Rust-1.98-000000?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![WebGL2](https://img.shields.io/badge/WebGL2-BT.709%20I420%2FNV12-orange)](https://www.khronos.org/webgl/)
[![Live2D](https://img.shields.io/badge/Live2D-Cubism%202.1-ff3b72)](https://www.live2d.com/)

</div>

---

## 中文文档

**BandoriTheater** 是一个以清洁室（clean-room）方式实现的 BanG Dream! / MyGO!!!!! / Ave Mujica 16:9 无头剧情视频生成工具。架构吸收了 `SekaiTheater` 与 `NotesTheater` 的渲染/导出/并发优化，界面令牌参考公开规范 `webgal-mygo`（MyGO Theme v3.2.1，未复制 MPL 源码）。

### 核心特性

- **Cubism 2.1 Live2D 舞台运行时**：动态加载用户自备的 `live2d.min.js`（可选 Cubism 4 Core），支持 `beforeModelUpdate` 驱动的确定性口型同步（`lipSyncMode: 0/1/2`）、3–6 s 自动眨眼、呼吸、动作/表情触发以及 `ColorMatrixFilter` 监听角色压暗（无 alpha 透底重影）。
- **5 槽位舞台与 `ev346` 三人位加宽**：支持单人 `(4)`、双人 `(3, 7)`、三人 `(3, 4, 7)` ±95 px 偏移以及 9 槽扩展坐标。
- **9 乐队动态主题 UI**：基于 CSS 变量动态切换 9 支乐队配色（含 MyGO!!!!! `#3388BB` / `#FF5081` 与 Ave Mujica `#881144`），内置纯净 SVG 半色调网点、流星铭牌与弹跳流星继续指示器，无 `OPPOSans-R` 依赖。
- **Bestdori 资源解析与 Ave Mujica 覆盖层**：按需下载并 magic-byte 校验 PNG / MP3 / `.moc` / `.asset` JSON，自动解析 `*_general/texture_00.png` 跨包引用，叠加 **Ave Mujica (`bandId: 46`, `337..341`)** 覆盖层。
- **19 键 GBP 导入器与 16 种特效**：完整解析官方 Bestdori 剧本 `{ Base: {...} }`（54 部官方剧本实测 `54/54` 导入成功、`0` 失败），映射全部 16 种 `specialEffectData`（含 `effectType: 7` 背景切换、`effectType: 8` 地点字幕条、`00_Muon` 静音哨兵、`900000` 双人联合台词）。
- **平滑运镜与 60 Hz 确定性时钟**：`VirtualClock` + `CameraController`（Focus / Zoom / Pan / Track / Shake / Dolly，显式 `durationSec: 0` 硬切）。
- **WebGL2 BT.709 YUV PBO 导出与 Rust 工作区**：`native/bandori-export-rs` 7-crate Rust 2024 工作区（`bandori-core`、`bandori-media`、`bandori-pipe`、`bandori-audio`、`bandori-bridge`、`bandori-cli`、`bandori-napi`）与 FFmpeg BT.709 限幅编码封装。
- **SQ8 BDV1 RAG + 3 阶段 AI Harness + 19 规则 Linter**：`Sq8VectorIndex`（带 BM25/CJK 回退）、三阶段隔离生成（规划 → 资产锁定 → 剧本写作与确定性修复），以及 `BandoriOfficialLinter`（19 条规则）。
- **REST + SSE API & 可插拔 TTS**：默认绑定 `127.0.0.1:9882`，支持 SHA-256 + `timingSafeEqual` Bearer 鉴权、滑动窗口限流、strict CORS 与可插拔 TTS（`none` / `gpt-sovits` / `irodori`）。

### 当前已知限制（详见审查报告）

- `src/host/export/adapter.ts`（`createExportBridgeAdapter`）尚未实现：`src/host/main.ts` 动态加载失败时 `POST /api/v1/export` 会返回 `503 missing_sdk`。渲染器画面与 MP4 编码可独立运行验证。
- 无头导出的 BGM / SE / TTS 音轨自动混流（`mixWav` 与 `TtsPipeline` 模块已存在）尚未接入主导出流程。
- 详见 [01-official-story-parity-audit.md](docs/review/01-official-story-parity-audit.md) 与 [02-code-and-feature-review.md](docs/review/02-code-and-feature-review.md)。

### 快速开始

#### 1. 环境要求

- **Node.js** `>= 22`（推荐 24）
- **Rust** `1.98+`（Edition 2024，用于编译 `native/bandori-export-rs`）
- **Chrome / Chromium**（Direct Chromium 启动，无需 Playwright 运行时）

#### 2. 准备用户自备运行时与字体（不会提交到 Git）

仓库遵循 clean-room 规范，不包含任何 Live2D SDK、字体或游戏素材，请自行放入已忽略的 `cache/` 目录：

- **Live2D Cubism 2.1 SDK**（必需，用于 GBP `.moc` 模型）：`cache/sdk/live2d.min.js`
- **Live2D Cubism 4 Core**（可选，仅 `.moc3` 模型使用）：`cache/sdk/live2dcubismcore.min.js`
- **UI 字体（SIL OFL 1.1）**：`cache/fonts/JiangChengYuanTi_500W.ttf`（可选回退：`ResourceHanRoundedCN-Regular.ttf`、`SourceHanSerifCN-Regular.ttf`；禁止使用专有字体 `OPPOSans-R.ttf`）

#### 3. 安装、构建与测试

```bash
npm ci
npm run build:web
npm run build:host
cargo build --release --manifest-path native/bandori-export-rs/Cargo.toml

# 运行完整验证门禁
npm run typecheck
npm run lint
npm run format:check
npm test
npm run test:rust
```

#### 4. 启动服务

```bash
cp config.example.yaml config.yaml
npm start
# 默认监听 http://127.0.0.1:9882
```

### API 路由一览（`/api/v1`，默认 `127.0.0.1:9882`）

定义见 [src/common/apiSchema.ts](src/common/apiSchema.ts)：

| 分类       | 路径                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 健康检查   | `GET /api/v1/health`                                                                                                                    |
| 资源目录   | `GET /api/v1/catalog/{summary,bands,characters,outfits,backgrounds,bgm,se,models/:bundleKey}`、`POST /api/v1/catalog/refresh`           |
| 剧本与 GBP | `POST /api/v1/story/{generate,revise,validate,import-gbp,export-gbp}`、`GET /api/v1/story/:id`                                          |
| 导出与任务 | `POST /api/v1/export`、`GET /api/v1/jobs`、`GET /api/v1/jobs/:id`、`GET /api/v1/jobs/:id/events`（SSE）、`POST /api/v1/jobs/:id/cancel` |
| 文件与清理 | `GET /api/v1/files`、`GET /api/v1/download/:filename`、`POST /api/v1/cleanup`、`GET /api/v1/cleanup/stats`                              |

### 常用 `BANDORI_*` 环境变量

全部环境变量定义见 [src/common/configSchema.ts](src/common/configSchema.ts) 与 [src/host/config/loader.ts](src/host/config/loader.ts)（优先级：细粒度环境变量 > 预设 > `config.yaml` > `.env` > Zod 默认值）：

| 变量                                                                                                                                                      | 说明                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `BANDORI_HOST` / `BANDORI_PORT` / `BANDORI_API_KEY`                                                                                                       | 监听地址（默认 `127.0.0.1`）、端口（默认 `9882`）、Bearer 鉴权密钥 |
| `BANDORI_CORS_ORIGINS` / `BANDORI_RATE_LIMIT_MAX`                                                                                                         | 允许的 CORS 来源、每 60 s 写操作限流上限                           |
| `BANDORI_CONFIG_PATH` / `BANDORI_ENV_FILE` / `BANDORI_CACHE_DIR` / `BANDORI_OUTPUT_DIR`                                                                   | 配置文件、`.env`、缓存目录、输出目录                               |
| `BANDORI_CUBISM2_SDK_PATH` / `BANDORI_CUBISM4_SDK_PATH` / `BANDORI_FONT_PATH`                                                                             | 自备 Live2D SDK 与字体路径                                         |
| `BANDORI_CHROME_PATH` / `BANDORI_DIRECT_CHROMIUM` / `BANDORI_DEV_SHM_MIN_MB`                                                                              | Chromium 可执行文件、启动模式与 `/dev/shm` 阈值（默认 256 MiB）    |
| `BANDORI_WIDTH` / `BANDORI_HEIGHT` / `BANDORI_FPS` / `BANDORI_CODEC` / `BANDORI_CRF` / `BANDORI_ENCODER`                                                  | 视频输出分辨率、帧率、编码器与画质                                 |
| `BANDORI_GPU_PROFILE` / `BANDORI_MEMORY_PROFILE` / `BANDORI_PBO_RING_SIZE` / `BANDORI_RENDER_CONCURRENCY`                                                 | GPU / 内存预设、PBO 槽位数（2–4）与并发度                          |
| `BANDORI_USE_RUST_EXPORTER` / `BANDORI_USE_RUST_NAPI` / `BANDORI_RUST_CLI_PATH` / `BANDORI_RUST_NAPI_PATH` / `BANDORI_FFMPEG_PATH`                        | Rust 导出器与 FFmpeg 路径配置                                      |
| `BANDORI_LLM_BASE_URL` / `BANDORI_LLM_API_KEY` / `BANDORI_LLM_MODEL` / `BANDORI_LLM_FALLBACK_MODELS` / `BANDORI_AI_PIPELINE`                              | LLM 服务与 AI 管线（`staged` / `agent` / `single`）                |
| `BANDORI_RAG_ENABLED` / `BANDORI_EMBEDDING_BASE_URL` / `BANDORI_EMBEDDING_MODEL` / `BANDORI_RERANK_BASE_URL` / `BANDORI_RERANK_MODEL`                     | SQ8 向量检索与重排                                                 |
| `BANDORI_TTS_PROVIDER` / `BANDORI_TTS_BASE_URL` / `BANDORI_TTS_API_KEY` / `BANDORI_TTS_CONCURRENCY` / `BANDORI_TTS_LOOKAHEAD` / `BANDORI_TTS_TIMBRE_LOCK` | 可插拔 TTS 配置                                                    |
| `BANDORI_REGION_FALLBACK` / `BANDORI_ASSETS_MIN_INTERVAL_MS` / `BANDORI_ASSETS_MAX_CONCURRENT` / `BANDORI_FILE_RETENTION_HOURS`                           | Bestdori 请求礼貌限速、区域回退与产物清理                          |

### Bestdori 资源说明

- **背景变形还原**：官方背景 `bg00001..bg03910` 为 `1024×1024` 变形压缩（anamorphic）PNG-8，渲染器会自动还原至 `1920×1080`（16:9）消除拉伸。
- **剧情 BGM 路径**：官方剧情 BGM 位于 `sound/scenario/bgm/{lowercase}_rip/{File}.mp3`（如 `sound/scenario/bgm/04_nobiri` → `04_Nobiri.mp3`），调用 `AssetCache.ensureBgm({ key, bundlePath, fileName })` 获取。
- **Ave Mujica 覆盖层**：Bestdori `characters/all.5.json` 与 `costumes/all.5.json` 未包含 Ave Mujica（`bandId: 46`），由 `src/host/assets/aveMujicaOverlay.ts` 补齐 `337..341`（初华、睦、海铃、若麦、祥子）。

### 许可与清洁室声明

本项目采用 **MIT License**，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。仓库**不分发**任何专有 SDK、字体或受版权保护的游戏素材；`docs/research/` 仅记录行为规范分析，未复制任何 GPL/AGPL/MPL 源码。

---

## English Summary

**BandoriTheater** is a clean-room, MIT-licensed headless BanG Dream! / MyGO!!!!! / Ave Mujica 16:9 story video generator.

- **Runtime**: Cubism 2.1 Live2D (`pixi.js@7.4.3` + `pixi-live2d-display-lipsyncpatch/cubism2`) with `beforeModelUpdate` lip-sync, 3–6 s auto-blink, breathing, `ColorMatrixFilter` listener dimming, smooth camera, 16 GBP effects, and 9-band MyGO Theme v3.2.1 UI tokens.
- **Assets & IR**: Bestdori fetcher with SPA-fallback rejection, magic-byte validation, cross-bundle `*_general/texture_00.png` resolution, Ave Mujica (`337..341`) overlay, `1024×1024` anamorphic background un-squeeze, and a 19-key GBP scenario importer (`54/54` official episodes imported with `0` failures).
- **AI & Quality**: SQ8 BDV1 RAG index, 3-stage isolated AI harness with deterministic locks, and 19-rule `BandoriOfficialLinter`.
- **Export**: Deterministic 60 Hz `VirtualClock`, WebGL2 BT.709 I420/NV12 PBO pipeline, and 7-crate Rust 2024 `native/bandori-export-rs` workspace.
- **Known Gaps**: `src/host/export/adapter.ts` is not yet wired into `main.ts` (`POST /api/v1/export` returns `503 missing_sdk`), and headless BGM/SE/TTS audio muxing is not yet integrated into the main export loop. See [docs/review/](docs/review/02-code-and-feature-review.md).
- **Clean-room**: No Live2D SDKs, fonts (`OPPOSans-R` excluded), or game assets are committed. Supply `cache/sdk/live2d.min.js` and SIL OFL fonts (`cache/fonts/JiangChengYuanTi_500W.ttf`) locally.
