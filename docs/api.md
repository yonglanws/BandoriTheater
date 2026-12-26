# API 参考

[返回文档总览](README.md) · [返回项目首页](../README.md)

默认监听 `http://127.0.0.1:9882`，所有 HTTP API 均挂载在 `/api/v1` 前缀下，DTO 与校验规则见 [src/common/apiSchema.ts](../src/common/apiSchema.ts)。

## 基本约定

- **鉴权**：配置 `server.apiKey`（或 `BANDORI_API_KEY`）后，除 `GET /api/v1/health` 外所有 `/api/v1/*` 接口要求 `Authorization: Bearer <key>`，后端采用 SHA-256 + `crypto.timingSafeEqual` 常量时间比对。密钥为空时不强制鉴权（但绑定 `0.0.0.0` 时启动日志会发出警告）。
- **限流**：共享按 IP（`req.ip`）的 60 秒滑动窗口，默认上限 `10` 次（`server.rateLimitMax`），仅作用于 `POST /api/v1/story/generate`、`POST /api/v1/story/revise` 和 `POST /api/v1/export`。限流在鉴权之后、请求体校验之前执行；超限返回 `429 rate_limited` 并附带 `Retry-After`、`X-RateLimit-Limit`、`X-RateLimit-Remaining`。
- **CORS**：仅当 `server.corsOrigins`（`BANDORI_CORS_ORIGINS`）非空时按白名单严格匹配放行。
- **请求体上限**：JSON 请求体默认上限 `8mb`，超限返回 `413 invalid_request`；格式错误或 Zod 校验失败返回 `400 invalid_request`。
- **统一错误码（`ApiError.code`）**：`unauthorized`、`rate_limited`、`queue_full`、`not_found`、`draining`、`invalid_request`、`conflict`、`missing_sdk`、`internal_error`。

## 已实现全量路由

> [!NOTE]
> 所有 `/api/v1/*` 路由均先于 SPA 静态回退中间件注册，且 `/api/v1/*` 未命中路径一律返回 JSON `404 not_found`（绝不会被 `dist/renderer/index.html` 遮蔽）。`GET /api/v1/download/:filename` 已支持 HTTP `Range`（`206 Partial Content`）与 dot-prefixed 宿主路径（如 `.cache`、`.gemini`），并拒绝以 `.` 开头的请求文件名。

## 接口一览

### 健康检查与资源目录

| 方法与路径 | 鉴权 | 限流 | 查询 / 路径参数 | 说明与返回值 |
| --- | --- | --- | --- | --- |
| `GET /api/v1/health` | 开放（未鉴权时字段脱敏） | 否 | — | 返回 `HealthResponse`：`status`（`ok` / `degraded` / `draining`）、`version`、`authenticated`（`true` 完整 / `false` 脱敏）、`draining`、`activeExports`、`queuedExports`、`pendingExports`、`renderPool`、`rustExporter`、`assets`（含 `cubism2SdkPresent` / `fontPresent`）、`llm`、`tts`、`videoConfig`；没有顶层 `cubism2SdkPresent`/`fontPresent`/`rag`/`queue` 字段。未认证脱敏响应也是 HTTP 200（`authenticated: false`、`assets.cacheDir: ""`） |
| `GET /api/v1/catalog/summary`（别名 `/status`） | Bearer | 否 | — | `{ counts: { bands, characters, outfits, backgrounds, bgm, se, models }, regions, lastSyncedAt }` |
| `GET /api/v1/catalog/bands` | Bearer | 否 | — | `BandCatalogEntry[]` |
| `GET /api/v1/catalog/characters` | Bearer | 否 | `bandId`、`q` | `CharacterCatalogEntry[]`（非数字 `bandId` 会被忽略） |
| `GET /api/v1/catalog/outfits`（别名 `/costumes`） | Bearer | 否 | `characterId`、`category` | `OutfitCatalogEntry[]` |
| `GET /api/v1/catalog/backgrounds` | Bearer | 否 | `timeOfDay`、`mood`、`q` | `BackgroundCatalogEntry[]` |
| `GET /api/v1/catalog/bgm`（别名 `/bgms`） | Bearer | 否 | `kind`、`mood`、`bandId` | `BgmCatalogEntry[]` |
| `GET /api/v1/catalog/se`（别名 `/ses`） | Bearer | 否 | `category`、`q` | `SeCatalogEntry[]` |
| `GET /api/v1/catalog/models/:bundleKey` | Bearer | 否 | `:bundleKey` | `ModelManifestEntry`；非法 ID 返回 `400`，未知返回 `404` |
| `POST /api/v1/catalog/refresh` | Bearer | 否 | — | 等待同步重建目录后返回 `{ started: boolean, lastSyncedAt: string \| null }`；已在刷新时返回 `409 conflict` |

### 剧本生成、校验与 GBP 导入

| 方法与路径 | 鉴权 | 限流 | 请求体 | 当前状态与返回 |
| --- | --- | --- | --- | --- |
| `POST /api/v1/story/generate` | Bearer | 是 | `{ prompt, bandIds?, language?, targetDurationSec?, mode? }` | 已实现。返回 `200 { story, diagnostics, ragHits }`（`diagnostics[].severity` 为 `"ERROR"`/`"WARN"`/`"INFO"`）。`mode`（`staged`/`agent`/`single`）单次覆盖宿主 `ai.pipeline`（详见 [AI 剧本生成](ai-script.md)）；客户端断连会中止服务端 LLM 请求且不缓存剧本。未配置 LLM 时返回 `503 missing_sdk`；排空时返回 `503 draining` |
| `POST /api/v1/story/validate`（别名 `/lint`） | Bearer | 否 | `{ story }` | 已实现。运行 `StoryScriptSchema` + 19 条官方 Linter，原稿不通过时执行确定性修复，返回 `200 { valid, diagnostics, repairedDiagnostics?, repairedStory? }`：`diagnostics` 为**原稿**诊断，`valid` 为修复稿是否通过 lint，`repairedStory` 仅在原稿需修复时返回（不检查 draining） |
| `POST /api/v1/story/import-gbp` | Bearer | 否 | `{ gbpJson: string \| object }` | 已实现。解析官方 Bestdori GBP 剧本返回 `200 { story, warnings }`（不检查 draining） |
| `POST /api/v1/story/revise` | Bearer | 是 | `{ story, instruction }` | 已实现。经 LLM 按指令修订、禁用镜头、自动修复并复检，返回 `200 { story, diagnostics }`；客户端断连会中止 LLM 请求（未配置 LLM 返回 `503 missing_sdk`） |
| `GET /api/v1/story/:id` | Bearer | 否 | `:id` | 已实现。从内存缓存（上限 200）或 `cache/stories/<id>.json` 读取已生成/修订/导入的剧本 |
| `POST /api/v1/story/export-gbp` | Bearer | 否 | `{ story }` | 已实现。反向导出 19 键官方 GBP `{ Base: { ... } }`（`bgm: null` → `"00_Muon"`，`telop` → `effectType: 8`） |

### 导出、任务、SSE 与文件下载

| 方法与路径 | 鉴权 | 限流 | 说明 |
| --- | --- | --- | --- |
| `POST /api/v1/export` | Bearer | 是 | 请求体 `{ story, video?, priority? }`（含 `width % 4 === 0` / `height % 4 === 0` 校验）；返回 `202 { jobId, status: "queued", statusUrl, eventsUrl, cancelUrl }`（队列上限默认 64，满则返回 `429 queue_full`）。已接入 `src/host/export/adapter.ts` 完成全链路渲染与音轨混流 |
| `GET /api/v1/jobs` | Bearer | 否 | `{ jobs: JobStatus[], activeCount, queuedCount }`（无导出适配器时返回空数组与 0） |
| `GET /api/v1/jobs/:id` | Bearer | 否 | 返回 `JobStatus`（`queued` / `preparing` / `rendering` / `encoding` / `completed` / `failed` / `cancelled`），未知或无服务返回 `404` |
| `GET /api/v1/jobs/:id/events` | Bearer | 否 | SSE 进度流（`text/event-stream`、`X-Accel-Buffering: no`），支持 `Last-Event-ID` 请求头或 `?lastEventId=` 查询参数（请求头优先）进行环形缓冲回放 |
| `POST /api/v1/jobs/:id/cancel` | Bearer | 否 | 返回 `{ jobId, cancelled, status }`；排队任务同步取消，运行中任务异步收尾，终态任务返回 `cancelled: false` |
| `GET /api/v1/download/:filename` | Bearer | 否 | 安全校验（拒绝 `/`、`.` 开头文件名与符号链接逃逸）后通过 `res.sendFile(resolved, { dotfiles: 'allow' })` 下载，支持 HTTP `Range`（`206 Partial Content`） |
| `GET /api/v1/files` | Bearer | 否 | 列出 `outputDir` 产物（跳过子目录与隐藏文件，按修改时间倒序，支持 `?page=&pageSize=`） |
| `POST /api/v1/cleanup` | Bearer | 否 | `{ retentionHours? }`；清理超过保留期的产物并返回 `{ removed, bytesFreed, stats }` |
| `GET /api/v1/cleanup/stats` | Bearer | 否 | 返回 `{ files, bytes, retentionHours, oldestMtime? }` |

## 非 API 静态资源与内部 WebSocket

- **`GET|HEAD /cache/assets/*`**：无需鉴权，从 `<assets.cacheDir>/assets/*` 提供文件，含 `realpath` 越界防护。
- **`GET|HEAD /*`**：无需鉴权，提供 `dist/renderer` 静态文件，并对非 `/api/*` 的无扩展名路径回退至 `index.html`（`/api/v1` 未命中路径由独立中间件提前返回 JSON `404 not_found`）。
- **WebSocket `/bridge/rs-stream` 与 `/bridge/ws`**：供本机渲染器与宿主通信，**严禁暴露到公网**。升级请求必须携带宿主启动时生成的随机 64-hex 临时令牌（请求头 `x-bandori-bridge-token` 或 `?token=`），与 HTTP `BANDORI_API_KEY` 相互独立；未匹配或缺失返回 `401`/`403`。

## 常见状态码

| 状态码 | `code` | 含义 |
| --- | --- | --- |
| `200` / `202` | — | 成功 / 导出任务已入队 |
| `400` | `invalid_request` | JSON 解析失败、Zod 校验未通过或路径 ID 不安全 |
| `401` | `unauthorized` | 未提供或 Bearer 密钥错误（带 `WWW-Authenticate: Bearer realm="bandori-theater"`） |
| `404` | `not_found` | 未找到资源、任务或未注册的 `/api/v1/*` 路径 |
| `409` | `conflict` | 目录刷新任务已在运行 |
| `413` | `invalid_request` | 请求体超过 `8mb` |
| `429` | `rate_limited` / `queue_full` | 超过每 IP 60 s 滑动窗口限流（含 `Retry-After`）/ 导出队列已满 |
| `500` | `internal_error` | 服务端未捕获异常（对外固定返回 `Internal server error`，详细错误只写服务端日志） |
| `503` | `draining` / `missing_sdk` | 服务正在优雅停机排空 / LLM、修订服务或导出适配器未配置 |
