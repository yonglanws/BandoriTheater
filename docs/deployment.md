# 部署指南

[返回文档总览](README.md) · [返回项目首页](../README.md)

## 环境要求

- **Node.js ≥ 22**（推荐 24）
- **Rust 1.98+**（Edition 2024，可选；用于编译 `native/bandori-export-rs`）
- **Chrome / Edge / Chromium**（完整版浏览器，**不可**使用 `chromium_headless_shell`）
- **FFmpeg**（可由 `BANDORI_FFMPEG_PATH` 指定，否则自动回退 `ffmpeg-static` 或系统 `PATH`）

### 必须自备的外部组件（不随仓库分发）

```text
cache/
├── sdk/
│   ├── live2d.min.js              # 必需：Live2D Cubism 2.1 SDK（GBP .moc）
│   └── live2dcubismcore.min.js    # 可选：Cubism 4 Core（预留 .moc3）
└── fonts/
    └── JiangChengYuanTi_500W.ttf  # 推荐：SIL OFL 1.1 中日文圆体
    # 可选回退：ResourceHanRoundedCN-Regular.ttf / SourceHanSerifCN-Regular.ttf
    # 严禁使用专有字体 OPPOSans-R.ttf（无授权且缺假名）
```

## Docker 部署

仓库提供多阶段 `Dockerfile`（Node 24 构建 + Rust 1.98 编译 + Ubuntu 24.04 运行时，内置 `tini`、`ffmpeg`、`intel-media-va-driver`、`mesa-va-drivers`、`fonts-noto-cjk`，默认非特权用户 `bandori` `uid 10001`）与单服务 `docker-compose.yml`：

```bash
cp config.example.yaml config.yaml   # 单文件只读挂载前必须先创建文件
cp .env.example .env                 # 在 .env 中填写 BANDORI_API_KEY、LLM / TTS 密钥等
docker compose up -d --build
```

- 浏览器镜像内使用 Playwright 完整 Chromium（`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`，非 Ubuntu snap 壳也非 `headless_shell`），通常无需设置 `BANDORI_CHROME_PATH`；特殊环境可用 `BANDORI_CHROME_PATH` 显式覆盖。
- 默认挂载 `./cache:/app/cache`、`./output:/app/output`、`./config.yaml:/app/config/config.yaml:ro`；镜像内已包含 `personas/`（47 张内置人设卡）与 `scripts/assets/build-rag.mjs`。
- Compose 通过 `env_file: [.env]` 注入 `.env` 里的全部 `BANDORI_*` 变量；`environment:` 中的容器路径与监听项（如 `BANDORI_CONFIG_PATH=/app/config/config.yaml`、`BANDORI_CACHE_DIR=/app/cache`）优先级高于 `env_file`。
- 默认端口映射仅绑定宿主机回环 `'127.0.0.1:9882:9882'`。需要局域网/公网访问时改为 `'9882:9882'`，并**务必**在 `.env` 中设置强随机 `BANDORI_API_KEY`。
- 仓库提供 `.dockerignore`，排除 `node_modules`、`cache`、`output`、`out-host`、`dist`、`native/**/target`、`.env`、`config.yaml` 等，避免宿主机依赖与密钥/缓存混入镜像。
- 默认 `shm_size: 2gb`（远高于 `256 MiB` 阈值，Chromium 无需启用 `--disable-dev-shm-usage`），`mem_limit: 8g`、`stop_grace_period: 150s`、`MALLOC_ARENA_MAX=2`、`MALLOC_MMAP_THRESHOLD_=131072`。

## 宿主机安装与构建

```bash
npm ci
npm run build          # = build:web && build:host && build:rust（scripts/build-rust-exporter.mjs）
# 或者只构建需要的部分：
# npm run build:web && npm run build:host
# cargo build --release --manifest-path native/bandori-export-rs/Cargo.toml

cp config.example.yaml config.yaml
cp .env.example .env
npm start
```

### systemd 部署（`deploy/bandori-host.service`）

模板中的 `User` / `Group` 为占位符（`YOUR_USER` / `YOUR_GROUP`），安装前按文件顶部注释替换并校准 `ExecStart` 的 `node` 绝对路径（`command -v node`），确保 `cache/`、`output/` 归运行用户所有且 `.env` / `config.yaml` 权限为 `600`。

- 单元通过 `EnvironmentFile=-/opt/BandoriTheater/.env` 加载密钥，**不再**在 `Environment=` 中写死 `BANDORI_ENCODER` / `BANDORI_RENDER_CONCURRENCY` / `BANDORI_EXPORT_JOBS`（systemd 的 `Environment=` 会覆盖 `EnvironmentFile`，曾导致 `.env` 调优被静默忽略）。
- 默认 `UMask=0077`、`TimeoutStopSec=180`（覆盖优雅停机 15 s LLM 中止 + 120 s 导出排空的默认预算并留余量；若自定义了更长的排空预算请同步调大）。

## 环境变量覆盖表

### 真实加载优先级

> [!IMPORTANT]
> 实际实现（`src/host/config/loader.ts`）先合并进程环境变量与 `.env`，再将预设和细粒度 `BANDORI_*` 变量叠加在 `config.yaml` 之上，因此实际优先级为：**进程细粒度 `BANDORI_*` / `.env` 中非空 `BANDORI_*` > 预设（`BANDORI_GPU_PROFILE` / `BANDORI_MEMORY_PROFILE`）> `config.yaml` > Zod 默认值**。不想覆盖 `config.yaml` 的项请在 `.env` 中留空或注释。

### 预设与控制变量（4 项）

| 变量 | 可选值 / 作用 |
| --- | --- |
| `BANDORI_CONFIG_PATH` | YAML 配置文件路径（默认 `config.yaml`；若来自 `.env` 则相对 `.env` 目录解析） |
| `BANDORI_ENV_FILE` | `.env` 文件路径（默认 `./.env`，仅从进程环境读取） |
| `BANDORI_GPU_PROFILE` | `auto`（无改动）/ `nvidia` / `intel` / `amd` / `cpu`（设置 `video.encoder`） |
| `BANDORI_MEMORY_PROFILE` | `low`（`concurrency=1, pbo=2, workerRecycle=2, browserRecycle=5`）/ `balanced`（`1, 4, 5, 30`）/ `high`（`2, 4, 10, 30`） |

### 细粒度变量（75 项，均定义于 `src/common/configSchema.ts`）

#### 服务（`server`）

| 变量 | 对应配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BANDORI_HOST` | `server.host` | `'127.0.0.1'` | 监听地址 |
| `BANDORI_PORT` | `server.port` | `9882` | 监听端口 |
| `BANDORI_API_KEY` | `server.apiKey` | `''` | Bearer 鉴权密钥（空 = 开放） |
| `BANDORI_CORS_ORIGINS` | `server.corsOrigins` | `[]` | 逗号分隔 CORS 白名单 |
| `BANDORI_RATE_LIMIT_MAX` | `server.rateLimitMax` | `10` | 每 IP 60 s 写操作上限 |

#### 视频（`video`）

| 变量 | 对应配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BANDORI_WIDTH` / `BANDORI_HEIGHT` | `video.width` / `video.height` | `1920` / `1080` | 须为 4 的倍数 |
| `BANDORI_FPS` | `video.fps` | `30` | 仅支持 `24` / `25` / `30` / `60` |
| `BANDORI_CRF` | `video.crf` | `30` | `0..51`（统一单一信源） |
| `BANDORI_CODEC` | `video.codec` | `'h264'` | `h264` / `hevc` |
| `BANDORI_ENCODER` | `video.encoder` | `'auto'` | `auto` / `nvidia` / `intel` / `amd` / `videotoolbox` / `cpu` |
| `BANDORI_MAX_OUTPUT_MBPS` | `video.maxOutputMbps` | `6.5` | 输出码率参考上限 |
| `BANDORI_FFMPEG_PATH` | `video.ffmpegPath` | `''` | 显式 FFmpeg 路径 |
| `BANDORI_VAAPI_DEVICE` | `video.vaapiDevice` | `'/dev/dri/renderD128'` | Linux VAAPI 节点 |
| `BANDORI_BG_ASPECT` | `video.backgroundDisplayAspect` | `1.7777778` | 背景反变形显示宽高比 |

#### 渲染与导出（`render` / `export`）

| 变量 | 对应配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BANDORI_RENDER_CONCURRENCY` | `render.concurrency` | `1` | 浏览器 Worker 并发数 |
| `BANDORI_PBO_RING_SIZE` | `render.pboRingSize` | `4` | 环境变量自动钳制 `2..4` |
| `BANDORI_DEV_SHM_MIN_MB` | `render.devShmMinMb` | `256` | Linux `/dev/shm` 阈值（`0` 禁用） |
| `BANDORI_DIRECT_CHROMIUM` | `render.directChromium` | `true` | 直连 HTTP DevTools |
| `BANDORI_WORKER_PIPE` | `render.workerPipe` | `false` | Worker 分块管道开关 |
| `BANDORI_CHROME_PATH` | `render.chromePath` | `''` | 显式 Chromium 可执行文件 |
| `BANDORI_CUBISM2_SDK_PATH` | `render.cubism2SdkPath` | `'cache/sdk/live2d.min.js'` | Cubism 2.1 SDK 路径 |
| `BANDORI_CUBISM4_SDK_PATH` | `render.cubism4SdkPath` | `''` | 可选 Cubism 4 Core 路径 |
| `BANDORI_FONT_PATH` | `render.fontPath` | `'cache/fonts/JiangChengYuanTi_500W.ttf'` | SIL OFL 字体路径 |
| `BANDORI_WORKER_RECYCLE_EXPORTS` | `render.workerRecycleExports` | `5` | Worker 回收导出次数 |
| `BANDORI_BROWSER_RECYCLE_EXPORTS` | `render.browserRecycleExports` | `30` | 浏览器整体回收次数 |
| `BANDORI_MIN_FREE_MEMORY_MB` | `render.minFreeMemoryMb` | `0` | 内存护栏阈值（`0` 禁用） |
| `BANDORI_USE_RUST_EXPORTER` | `export.useRustExporter` | `true` | 启用原生 Rust 导出器 |
| `BANDORI_USE_RUST_NAPI` | `export.useRustNapi` | `true` | 优先加载 NAPI `.node` |
| `BANDORI_RUST_NAPI_PATH` | `export.rustNapiPath` | `''` | 显式 NAPI 插件路径 |
| `BANDORI_RUST_CLI_PATH` | `export.rustCliPath` | `''` | 显式 CLI 二进制路径 |
| `BANDORI_EXPORT_JOBS` | `export.exportJobs` | `1` | `>1` 且 ≥1,800 帧启用并行分段 |
| `BANDORI_OUTPUT_DIR` | `export.outputDir` | `'output'` | 成片输出目录 |
| `BANDORI_FILE_RETENTION_HOURS` | `export.fileRetentionHours` | `24` | 产物保留小时数 |

#### 资源、AI、RAG 与 TTS（`assets` / `ai` / `rag` / `tts`）

| 变量 | 对应配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BANDORI_CACHE_DIR` | `assets.cacheDir` | `'cache'` | 缓存根目录 |
| `BANDORI_REGION_FALLBACK` | `assets.regionFallback` | `cn,jp,en,tw,kr` | 逗号分隔区域回退顺序 |
| `BANDORI_ASSETS_MAX_CONCURRENT` | `assets.maxConcurrent` | `3` | Bestdori 最大并发请求 |
| `BANDORI_ASSETS_MIN_INTERVAL_MS` | `assets.minIntervalMs` | `200` | 最小请求间隔（ms） |
| `BANDORI_ASSETS_MAX_RETRIES` | `assets.maxRetries` | `4` | 可重试错误最大重试次数 |
| `BANDORI_ASSETS_CB_FAILURES` | `assets.circuitBreakerFailures` | `5` | 连续失败触发熔断次数 |
| `BANDORI_ASSETS_CB_COOLDOWN_MS` | `assets.circuitBreakerCooldownMs` | `60000` | 熔断冷却时长（ms） |
| `BANDORI_ASSETS_MANIFEST_TTL_HOURS` | `assets.manifestTtlHours` | `24` | 清单缓存 TTL（小时） |
| `BANDORI_LLM_BASE_URL` | `ai.baseUrl` | `''` | OpenAI 兼容 LLM 接口根地址 |
| `BANDORI_LLM_API_KEY` | `ai.apiKey` | `''` | LLM API Key（仅放 `.env`） |
| `BANDORI_LLM_MODEL` | `ai.model` | `''` | 主模型名 |
| `BANDORI_LLM_FALLBACK_MODELS` | `ai.fallbackModels` | `[]` | 逗号分隔备选模型 |
| `BANDORI_LLM_STAGE_MODELS` | `ai.stageModels` | `{}` | JSON 字符串：`stage -> 模型字符串或 {model, fallbackModels, temperature, maxTokens}`；env 覆盖按 stage 键合并，保留 YAML 中其他 stage（含对象内字段级合并），支持 `'*'` 通配 |
| `BANDORI_AI_PIPELINE` | `ai.pipeline` | `'staged'` | 默认管线 `staged` / `agent` / `single`（HTTP 请求体 `mode` 可单次覆盖） |
| `BANDORI_PERSONA_DIR` | `ai.personaDir` | `'personas/bandori'` | 人设目录（已生效，默认内置 47 卡：45 角色 + 初中祥子 + 墨提斯；自动清洗聊天格式约束） |
| `BANDORI_AI_ENABLE_POLISH` | `ai.enablePolish` | `true` | 长 harness 台词润色开关 |
| `BANDORI_AI_ENABLE_VOICE_DIRECTION` | `ai.enableVoiceDirection` | `true` | 长 harness TTS 情绪导演开关 |
| `BANDORI_AI_ENABLE_DIRECTOR_REVIEW` | `ai.enableDirectorReview` | `true` | 长 harness 导演复审开关 |
| `BANDORI_RAG_ENABLED` | `rag.enabled` | `true` | 启用 `'BDTH'` RAG |
| `BANDORI_EMBEDDING_BASE_URL` | `rag.embeddingBaseUrl` | `''` | 向量接口地址；留空回退 `ai.baseUrl`（再空才不建远端 Embedding 客户端） |
| `BANDORI_EMBEDDING_API_KEY` | `rag.embeddingApiKey` | `''` | 向量接口 Key；留空回退 `ai.apiKey` |
| `BANDORI_EMBEDDING_MODEL` | `rag.embeddingModel` | `'qwen3-embedding-8b'` | 向量模型名（缓存按模型名隔离，换模型不复用旧向量） |
| `BANDORI_EMBEDDING_DIMENSIONS` | `rag.embeddingDimensions` | `0` | 向量维度（`0` = 模型默认维度） |
| `BANDORI_EMBEDDING_QUERY_INSTRUCT` | `rag.embeddingQueryInstruct` | `''` | 查询指令前缀（留空时 Qwen3 自动补默认指令） |
| `BANDORI_RAG_RERANK_ENABLED` | `rag.rerankEnabled` | `true` | 是否启用远端重排（失败/熔断自动回退词法+RRF） |
| `BANDORI_RERANK_BASE_URL` | `rag.rerankBaseUrl` | `''` | 重排接口地址；留空回退 `embeddingBaseUrl` -> `ai.baseUrl` |
| `BANDORI_RERANK_API_KEY` | `rag.rerankApiKey` | `''` | 重排接口 Key；留空回退 `embeddingApiKey` -> `ai.apiKey` |
| `BANDORI_RERANK_MODEL` | `rag.rerankModel` | `'bge-reranker-v2-m3'` | 重排模型名 |
| `BANDORI_RERANK_ENDPOINT_PATH` | `rag.rerankEndpointPath` | `'/rerank'` | 重排接口路径 |
| `BANDORI_RAG_CANDIDATE_POOL` | `rag.candidatePool` | `32` | 召回候选池大小 |
| `BANDORI_RAG_INCLUDE_PERSONAS` | `rag.includePersonas` | `true` | 自动将人设卡语料并入检索索引（内存补齐） |
| `BANDORI_RAG_LORE_DIRS` | `rag.loreDirs` | `[]` | 逗号分隔的额外 lore 目录（供构建脚本/语料收集参考） |
| `BANDORI_RAG_DIALOGUE_DIRS` | `rag.dialogueDirs` | `[]` | 逗号分隔的额外台词语料目录 |
| `BANDORI_RAG_CACHE_PATH` | `rag.cachePath` | `''` | 显式 SQ8 索引路径（留空用 `<cacheDir>/rag/corpus.sq8.bin`） |
| `BANDORI_TTS_PROVIDER` | `tts.provider` | `'none'` | `none` / `gpt-sovits` / `irodori` |
| `BANDORI_TTS_BASE_URL` | `tts.baseUrl` | `''` | TTS 服务地址（非空且 `provider != none` 时启用） |
| `BANDORI_TTS_API_KEY` | `tts.apiKey` | `''` | TTS 密钥（非空时自动附带 `Authorization: Bearer`） |
| `BANDORI_TTS_ONESHOT_CONFIG` | `tts.oneshotConfigPath` | `''` | 可选 `plugin_config_oneshot_bang.json` 路径（自动加载 `bangOneshotRegistry`） |
| `BANDORI_TTS_CONCURRENCY` | `tts.concurrency` | `4` | TTS 并发上限（`gpt-sovits` 运行时封顶 `2`） |
| `BANDORI_TTS_LOOKAHEAD` | `tts.lookahead` | `4` | 前瞻预合成窗口（管线内 ≥1） |
| `BANDORI_TTS_TIMBRE_LOCK` | `tts.timbreLockMode` | `'normal'` | `normal` / `off` 语速锁 |

另有不进入 `BANDORI_ENV_SPECS`、由适配器直接读取的环境变量：`BANDORI_SWIFTSHADER=1` 强制 Chromium 使用 ANGLE SwiftShader WebGL 回退；当 `video.encoder` 为 `auto` 或 `cpu`（软件编码族）时默认自动附带 SwiftShader 参数，`nvidia`/`intel` 等硬件编码且未设该变量时不强制软件 WebGL。

## 安全提示

- 绑定到 `0.0.0.0` 或经反向代理对外提供服务时，**必须**设置 `BANDORI_API_KEY` 并限制 `BANDORI_CORS_ORIGINS`。
- 反向代理**严禁**转发 `/bridge/*`（`/bridge/rs-stream` 与 `/bridge/ws` 仅限本机渲染器连接）。
- 切勿提交 `.env`、`config.yaml`、`cache/`、`output/` 或任何包含 API Key 的文件。
