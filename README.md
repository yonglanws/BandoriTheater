<div align="center">

# BandoriTheater

**无头纯 API 的 BanG Dream! / MyGO!!!!! / Ave Mujica 风格 Live2D 剧情视频渲染服务**

_Headless HTTP API server for BanG Dream! / MyGO!!!!! / Ave Mujica 16:9 Live2D story video rendering & AI scriptwriting_

[![Node](https://img.shields.io/badge/Node-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Rust](https://img.shields.io/badge/Rust-1.98-000000?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![WebGL2](https://img.shields.io/badge/WebGL2-BT.709%20I420%2FNV12-orange)](https://www.khronos.org/webgl/)
[![Live2D](https://img.shields.io/badge/Live2D-Cubism%202.1-ff3b72)](https://www.live2d.com/)

<a href="#它能做什么">它能做什么</a> ·
<a href="#docker-部署">Docker 部署</a> ·
<a href="#三分钟上手">三分钟上手</a> ·
<a href="#常用接口">常用接口</a> ·
<a href="#常用命令">常用命令</a> ·
<a href="#文档导航">文档导航</a> ·
<a href="#english-summary">English</a> ·
<a href="#相关项目与协议">相关项目与协议</a>

</div>

> [!IMPORTANT]
> **GPL-3.0 协议与资源边界**：本项目采用 **[GNU GPL v3.0 (`GPL-3.0-only`)](LICENSE)** 开源，架构参考并吸收了 [SekaiTheater](https://github.com/yonglanws/SekaiTheater) 与 [NotesTheater](https://github.com/yonglanws/NotesTheater) 的渲染、导出与 AI Harness 经验。仓库遵循清洁室原则，**不包含**专有 Live2D SDK、专有字体或任何受版权保护的 BanG Dream! 游戏媒体；运行时需由部署者自行提供 `cache/sdk/live2d.min.js` 与 SIL OFL 字体，素材按需从 Bestdori 获取。

## 它能做什么

给它一句场景描述，或导入一份官方 Bestdori GBP 剧本（`{ Base: {...} }`），它就能结合真实 Bestdori 素材目录与官方语义字典，自动完成 **策划与人物关系契约 → 纯台词写作 → 按行 ID 编排分镜 → 19 条官方规则 Linter 与确定性修复 → 日语配音文案与情绪导演**，输出符合 `bandori.story-script/1` 规范的剧本 JSON；搭配独立渲染管道可输出贴合国服《BanG Dream! 少女乐团派对！》实机观感的 16:9 Live2D MP4 视频。

核心特点：

- **Bestdori 按需抓取与跨包 Live2D 解析**：支持 `cn → jp → en → tw → kr` 区域回退、礼貌令牌桶限速（默认 `200 ms` 间隔 / `3` 并发）、SPA HTML 兜底拦截与 magic-byte 校验；自动解析跨包 `*_general/texture_00.png` 与 `.mtn`/`.exp.json`，内置 **Ave Mujica（`bandId: 46`，`337..341`）** 非破坏性覆盖层（补齐 5 套 `_general` + 21 套服装）。已实测构建目录：**46** 角色条目、**2,809** 服装、**1,252** 背景、**1,235** BGM（含歌曲）、**1,072** SE。
- **官方语义挖掘与 `'BDTH'` SQ8 向量检索**：仓库内置从 **144** 部官方 Bestdori 剧本（138 CN + 6 JP，`8,186` 条 CN 台词）挖掘的非版权语义字典（`mined-backgrounds.json`、`mined-bgm.json`、`mined-se.json`、`mined-motions.json`、`official-targets.json`）及 19 键官方 GBP 导入器（映射全部 16 种 `specialEffectData`、`00_Muon` 静音哨兵与 `900000` 双人台词）；`cache/rag/corpus.sq8.bin` 使用 `'BDTH'` SQ8 连续内存索引并支持确定性 BM25 + CJK bigram 词法回退。
- **多场长剧本 Harness（默认双人同屏 / 固定全幅镜头）**：内置 4 阶段长剧本管线（`longStory.ts`）：① 规划 + 理解契约 → ② 纯台词写作（`l1..lN`）→ ③ 行 ID 分镜与真实服装清单绑定 → ④ 19 规则 Linter 审查、确定性修复与日文 TTS 翻译导演。AI 默认限制**最多同时在场 2 人**（单人槽位 `4`、双人槽位 `3/7`），并默认**禁用镜头切换节拍**（固定 `1.0×` 全幅舞台；渲染器保留 `CameraController` 以兼容 GBP 导入与手工剧本）。
- **贴合国服实机的 Cubism 2.1 舞台运行时**：锁定 `UtSystem` 至 60 Hz `VirtualClock`、`0.72×` 慢速播放并保持 `.mtn` 终帧姿势、`beforeModelUpdate` 驱动口型（含 `lipSyncMode: 2` 内心独白闭嘴）与 3–6 s 确定性眨眼、Cubism 2 表达式 `mult`/`set`/`add` 混合模式，以及实测 1080p 对话框、斜角粉色名牌（`#FF3B76`）与地点字幕条（`effectType: 8`）。
- **WebGL2 BT.709 PBO 采集与 7-crate Rust 导出工作区**：内置同上下文 WebGL2 打包着色器（I420 / NV12，BT.709 限幅范围，2–4 槽异步 PBO 环）与 4 层 BT.709 防护；`native/bandori-export-rs` 采用 Rust 2024 7-crate 工作区（`bandori-core` / `-media` / `-pipe` / `-audio` / `-bridge` / `-cli` / `-napi`），支持 NAPI → CLI → JS FFmpeg 逐级回退及硬件编码（NVENC / QSV / VAAPI / AMF / VideoToolbox / CPU）。
- **可插拔 TTS 与日文配音校对**：支持 `none`、`gpt-sovits` 与 `irodori`（兼容 OpenAI `/v1/audio/speech` + 嵌套 `irodori` 载荷与 `main120_cap7` 配方），支持 `BANDORI_TTS_ONESHOT_CONFIG` 自动加载 `bangOneshotRegistry.ts`（ID `1..35` 映射）、Bearer 鉴权、`timbreLockMode` 语速锁与前瞻滑动窗口预合成，并已接入宿主导出混流。
- **开箱即用的全链路导出 API**：`src/host/export/adapter.ts` 已完整打通 `POST /api/v1/export` → Bestdori 资产物化 → Irodori / GPT-SoVITS 配音与 RMS 口型对齐 → Direct Chromium 渲染（完整 WebGL Live2D + CSS/SVG 对话框 UI）→ FFmpeg 4 层 BT.709 编码与 BGM/SE/TTS 混流 → SSE 实时进度与 HTTP `Range` 断点下载。已实测通过 `1,259` 帧（`41.97s`）`1920×1080` `30fps` `yuv420p(tv, bt709)` + `48 kHz` 双声道 AAC 端到端出片。

## Docker 部署

仓库提供多阶段 `Dockerfile`（Node 24 构建 + Rust 1.98 原生工作区编译 + Ubuntu 24.04 运行时与 `tini`、FFmpeg、VAAPI 驱动、`fonts-noto-cjk`）与单服务 `docker-compose.yml`：

```bash
git clone https://github.com/yonglanws/BandoriTheater.git
cd BandoriTheater

# Compose 以单文件只读挂载 config.yaml，必须先创建文件（否则 Docker 会建出目录）
cp config.example.yaml config.yaml
cp .env.example .env

# 启动（默认 shm_size: 2gb，高于 Chromium 256 MiB 阈值）
docker compose up -d --build
```

> [!WARNING]
> **部署安全提示**：`Dockerfile` 已改为安装完整版 Playwright Chromium（`/ms-playwright`，避免 Ubuntu 24.04 snap 过渡壳）。`docker-compose.yml` 支持通过 `.env` 注入 `BANDORI_HOST`、`BANDORI_PORT` 与 `BANDORI_API_KEY`；公网或局域网部署务必配置强 Bearer 密钥并套反向代理（禁止暴露 `/bridge/*`），详见 [部署指南](docs/deployment.md#安全提示)。

## 三分钟上手

宿主机直接运行需要 **Node.js ≥ 22**（推荐 24）、**Rust 1.98+**（编译原生导出器，可选）以及本机 Chrome / Edge / Chromium。

### 1. 准备用户自备运行时与字体（已 gitignore）

```text
cache/
├── sdk/
│   ├── live2d.min.js              # 必需：Live2D Cubism 2.1 SDK（GBP .moc 模型）
│   └── live2dcubismcore.min.js    # 可选：Cubism 4 Core（仅将来 .moc3 用）
└── fonts/
    └── JiangChengYuanTi_500W.ttf  # 推荐：SIL OFL 1.1 中日文圆体（禁止 OPPOSans-R）
```

### 2. 安装、构建与启动

以下命令在仓库根目录执行（Windows PowerShell 请使用 `npm.cmd` / `;`）：

```bash
git clone https://github.com/yonglanws/BandoriTheater.git
cd BandoriTheater
npm ci

# 一键构建前端渲染器、Node 宿主与原生 Rust 工作区
npm run build
npm run verify:contracts

# 准备配置
cp config.example.yaml config.yaml
cp .env.example .env   # 按需填入 BANDORI_LLM_BASE_URL / BANDORI_LLM_API_KEY / BANDORI_LLM_MODEL

# （可选）同步 Bestdori 资源目录到 cache/catalog/
node scripts/assets/cli.mjs catalog --resolve-bgm

# 启动宿主（默认监听 http://127.0.0.1:9882）
npm start
```

> [!TIP]
> 也可以分开执行 `npm run build:web`、`npm run build:host`、`npm run build:rust`（`--debug` / `--no-napi` 可选）。

## 常用接口

默认监听 `http://127.0.0.1:9882`（刻意避开 SekaiTheater / NotesTheater 的 `9881`）：

```bash
# 健康检查
curl http://127.0.0.1:9882/api/v1/health

# 导入官方 Bestdori GBP 剧本并转换至 bandori.story-script/1
curl -sS -X POST http://127.0.0.1:9882/api/v1/story/import-gbp \
  -H "Content-Type: application/json" \
  -d '{"gbpJson": {"Base": {"scenarioSceneId": "demo", "firstBackground": "bg00001", "firstBackgroundBundleName": "bg/scenario0", "firstBgm": "03_Normal", "snippets": []}}}'

# 校验并尝试确定性修复剧本 JSON
curl -sS -X POST http://127.0.0.1:9882/api/v1/story/validate \
  -H "Content-Type: application/json" \
  -d @./validate-request.json

# AI 生成多场剧本（需先配置 BANDORI_LLM_BASE_URL / BANDORI_LLM_MODEL / BANDORI_LLM_API_KEY）
curl -sS -X POST http://127.0.0.1:9882/api/v1/story/generate \
  -H "Content-Type: application/json" \
  -d '{"prompt": "放学后的 CiRCLE 排练室，Poppin'\''Party 聊起下次演出", "bandIds": [1]}'
# 提交视频导出任务（异步 202 + SSE 实时进度 + BGM/SE/TTS 混流）
curl -sS -X POST http://127.0.0.1:9882/api/v1/export \
  -H "Content-Type: application/json" \
  -d '{"story": { ... }, "video": {"width": 1920, "height": 1080, "fps": 30, "crf": 30}}'
```

完整路由（含 `revise`、`export-gbp`、`files`、`cleanup` 与 `Range` 断点下载）见 [API 参考](docs/api.md)。

## 常用命令

| 命令                                                         | 作用                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `npm run build`                                              | 一键构建渲染器、Node 宿主与原生 Rust 工作区（CLI + NAPI）                 |
| `npm run build:web` / `build:host` / `build:rust`            | 分别构建 Vite 渲染器 / Node 宿主 / Rust 7-crate 工作区                    |
| `npm run verify:contracts`                                   | 校验 GPL-3.0-only 许可、9 乐队、45 角色、19 规则、`BDTH`、7 crates 与文档 |
| `npm start`                                                  | 启动宿主 HTTP 服务（`node out-host/host/main.js`）                        |
| `npm run typecheck` / `npm run typecheck:test`               | 宿主 + 渲染器 / 测试代码 TypeScript 类型检查                              |
| `npm run lint` / `npm run format:check`                      | ESLint（`--max-warnings=0`）与 Prettier 格式检查                          |
| `npm test` / `npm run test:rust` / `npm run test:all`        | Vitest 单元测试 / Cargo workspace 测试 / 全量测试                         |
| `node scripts/assets/cli.mjs catalog --resolve-bgm`          | 同步 Bestdori 资源目录并解析 BGM 精确大小写文件名                         |
| `node scripts/assets/cli.mjs fetch-model <bundleKey>`        | 预拉取单套 Live2D 模型及跨包 `_general` 依赖                              |
| `node scripts/assets/cli.mjs fetch-bg <bgId>`                | 预拉取单张背景图片                                                        |
| `node scripts/assets/cli.mjs fetch-audio bgm <key>`          | 预拉取剧情或歌曲 BGM                                                      |
| `node scripts/assets/cli.mjs fetch-audio se <bundle>:<se>`   | 预拉取单条音效（SE）                                                      |
| `node scripts/assets/cli.mjs fetch-story <region> <pathKey>` | 拉取官方 GBP `.asset` 剧本到 `cache/assets/scenario/`                     |
| `node scripts/assets/build-rag.mjs`                          | 由已缓存 `.asset` 剧本构建 `cache/rag/corpus.sq8.bin`（`BDTH`）           |

## 文档导航

| 文档                                                                                              | 讲什么                                                                          |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [文档总览](docs/README.md)                                                                        | 按你的目的（部署、AI 编剧、素材抓取、渲染导出、排障）推荐阅读顺序               |
| [系统架构指南](docs/architecture.md)                                                              | 整体数据流 Mermaid 图、模块边界、典型请求时序与当前接线状态                     |
| [API 参考](docs/api.md)                                                                           | 全部 `/api/v1` 接口、已注册与未注册清单、鉴权/限流/CORS、SSE 与 `/bridge/*`     |
| [AI 剧本生成与长剧本 Harness](docs/ai-script.md)                                                  | LLM/RAG 配置、`BDTH` 索引、双人上限与禁用镜头、日文 TTS 翻译、19 规则 Linter    |
| [Bestdori 资源获取与缓存](docs/assets.md)                                                         | 礼貌抓取、区域回退、跨包 `_general` 解析、Ave Mujica 覆盖层、语义字典与 TTS     |
| [故事文件格式与 GBP 导入](docs/story-format.md)                                                   | `bandori.story-script/1` 示例、10 种 `StoryBeat`、19 键 GBP 导入与 16 种特效    |
| [导出管线与 Live2D 渲染](docs/export-modes.md)                                                    | 60 Hz 确定性时钟、Cubism 2.1 驱动细节、WebGL2 BT.709 PBO、Rust 工作区与编码调优 |
| [部署指南](docs/deployment.md)                                                                    | 自备 SDK/字体、Docker 部署、全量 `BANDORI_*` 环境变量表、预设与安全加固         |
| [故障排除](docs/troubleshooting.md)                                                               | 导出与构建、Bestdori 限速/403、Chromium、TTS 与 Linter 排障                     |
| [开发与验证](docs/development.md)                                                                 | 源码结构、构建/测试/CI 门禁、已知待办清单与 GPLv3/清洁室规范                    |
| [第三方声明](THIRD_PARTY_NOTICES.md)                                                              | 运行时依赖许可、部署者自备组件与只读研究参考说明                                |
| [调研归档](docs/research/00-blueprint.md) · [审查报告](docs/review/02-code-and-feature-review.md) | 历史架构蓝图与官方剧本/工程审查记录                                             |

## English Summary

**BandoriTheater** is a headless, API-only BanG Dream! / MyGO!!!!! / Ave Mujica 16:9 Live2D story video rendering and AI scriptwriting server licensed under **GNU GPL v3.0 (`GPL-3.0-only`)**.

- **Bestdori asset pipeline & Ave Mujica overlay**: Polite rate-limited fetching with `cn → jp → en → tw → kr` fallback, SPA-fallback rejection, magic-byte checks, cross-bundle `*_general/texture_00.png` resolution, `.moc3` guard, and non-destructive Ave Mujica (`bandId: 46`, IDs `337..341`) overlay (**46** character entries, **2,809** outfits, **1,252** backgrounds, **1,235** BGM tracks, **1,072** SE cues synced locally).
- **Official GBP parity & `'BDTH'` RAG**: 19-key GBP scenario importer (`00_Muon`, `900000` duo sentinel, 16 `specialEffectData` types), mined non-copyrighted semantics from **144** official episodes (138 CN + 6 JP, `8,186` CN lines), and a contiguous `'BDTH'` SQ8 vector index with deterministic BM25 + CJK-bigram lexical fallback.
- **Long-story AI harness**: 4-pass line-ID authoring (`longStory.ts`), 19-rule `BandoriOfficialLinter` + deterministic repair, JP `ttsText` translation & server-54 Irodori emotion captions, default **max 2 simultaneous onstage actors**, and **camera beats disabled** during AI generation (`CameraController` stays available for GBP imports and manual scripts).
- **Cubism 2.1 stage & Rust export workspace**: 60 Hz `VirtualClock`, `UtSystem` lock, `0.72×` pose-hold playback, `beforeModelUpdate` lip-sync/blink, measured GBP CN overlay tokens (`#FF3B76`), WebGL2 BT.709 I420/NV12 PBO capture, and a 7-crate Rust 2024 workspace (`native/bandori-export-rs`).
- **Verified end-to-end export API**: `src/host/export/adapter.ts` wires `POST /api/v1/export` → Bestdori asset materialization → Irodori / GPT-SoVITS TTS + RMS lip-sync alignment → Direct Chromium full-UI Live2D rendering → FFmpeg 4-layer BT.709 encoding + BGM/SE/TTS audio muxing → SSE progress & HTTP `Range` downloads (`job-my36m2vg-1`: `1,259` frames, `41.97s`, `1080p 30fps yuv420p(tv, bt709)`, `48 kHz` stereo AAC `-18.1 dB mean / -1.9 dB max`, zero warnings).
- **Complete API & CI**: Covers `story/{generate,revise,validate,import-gbp,export-gbp,:id}`, `export`, `jobs/*` (SSE), `files`, `cleanup`, `download/:filename`, SPA fallback isolated cleanly after `/api/v1/*`, `Dockerfile` using full Playwright Chromium (`/ms-playwright`), and `npm run build` / `verify:contracts` / `typecheck:test` all green.
- **License & assets**: **GPL-3.0-only** ([LICENSE](LICENSE)). No proprietary Live2D SDKs, proprietary fonts (`OPPOSans-R` excluded), or copyrighted game media are distributed. Supply `cache/sdk/live2d.min.js` and SIL OFL fonts locally.

## 相关项目与协议

- 开源协议：**[GNU GPL v3.0 (`GPL-3.0-only`)](LICENSE)**（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。
- 姐妹项目：[SekaiTheater](https://github.com/yonglanws/SekaiTheater) · [NotesTheater](https://github.com/yonglanws/NotesTheater)

## 致谢

[Bestdori](https://bestdori.com/) ·
[A-kirami/bestdori-live2d-downloader](https://github.com/A-kirami/bestdori-live2d-downloader) ·
[boomwwww/webgal-mygo](https://github.com/boomwwww/webgal-mygo) ·
[guansss/pixi-live2d-display](https://github.com/guansss/pixi-live2d-display) ·
[SekaiTheater](https://github.com/yonglanws/SekaiTheater) ·
[NotesTheater](https://github.com/yonglanws/NotesTheater)
