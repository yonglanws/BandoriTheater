# 故障排除

[返回文档总览](README.md) · [返回项目首页](../README.md)

## 常见现象速查

| 现象 | 常见原因 | 对应章节 |
| --- | --- | --- |
| `POST /api/v1/export` 返回 `503 missing_sdk` | `src/host/export/adapter.ts` 尚未实现 | [§1](#1-post-apiv1export-返回-503-missing_sdk) |
| `GET /api/v1/health` 等接口返回 HTML | `dist/renderer/index.html` 触发 SPA 回退遮蔽 | [§2](#2-无后缀-get-api-返回-200-html) |
| `npm run build` / `build:rust` / `verify:contracts` 报错找不到脚本 | `package.json` 引用了尚未创建的 `.mjs` 脚本 | [§3](#3-构建命令报错找不到-scripts-文件) |
| Bestdori 下载报 `SpaFallbackError` 或 `403` | 路径缺 `_rip`、资源在该区不存在或被 WAF 拒绝 | [§4](#4-bestdori-拉取失败spafallbackerror--403) |
| Docker 内 Chromium 无法启动或崩溃 | Ubuntu 24.04 snap 过渡壳或 `/dev/shm` 不足 | [§5](#5-chromium-启动失败或内存崩溃) |
| `.moc3` 报错 `InvalidAssetBytesError` | 当前运行时仅支持 Cubism 2.1（`.moc`） | [§6](#6-live2d-模型或字体缺失moc3-报错) |
| `POST /api/v1/story/generate` 提示 TTS 未翻译或 `503` | LLM 未配置，或翻译含简化字/纯汉字未通过校验 | [§7](#7-ai-剧本生成与日文-tts-预检报错) |
| `config.yaml` 修改后不生效 | `.env` 中的非空 `BANDORI_*` 变量覆盖了 YAML | [§8](#8-configyaml-配置修改不生效) |

## 1. `POST /api/v1/export` 无法启动导出

确保已执行 `npm run build` 生成 `out-host/host/export/adapter.js` 与 `dist/renderer/index.html`，并确认本机已安装完整版 Chrome / Edge / Chromium（可用 `BANDORI_CHROME_PATH` 显式指定）。

## 2. 若无后缀 `GET /api/v1/*` 异常返回 HTML

确保运行的是最新构建产物（`out-host/host/api/server.js`），其中 SPA 静态回退中间件已位于 `/api/v1/*` 路由和 API 404 处理器之后。

## 3. 原生 Rust 构建或契约校验

现在可以直接执行：

```bash
npm run build
npm run build:rust        # 支持 --debug / --no-napi
npm run verify:contracts
```

## 4. Bestdori 拉取失败（`SpaFallbackError` / `403`）

- **`SpaFallbackError`**：说明请求的 URL 被 Bestdori 前端 SPA 兜底返回了 HTML，最常见原因是不存在该资源路径或漏掉了 `_rip` 后缀（该错误不会重试，也不会触发熔断）。
- **HTTP `403` / `404` / `410`**：默认不重试且不触发熔断（`breaker: false`），会自动沿着 `BANDORI_REGION_FALLBACK`（默认 `cn → jp → en → tw → kr`）尝试下一个区服。
- **HTTP `429` 或 `CircuitOpenError`**：触发礼貌限速或连续 5 次熔断，请适当调高 `BANDORI_ASSETS_MIN_INTERVAL_MS`（如 `350`–`500`）并降低 `BANDORI_ASSETS_MAX_CONCURRENT`（如 `1`–`2`），等待 60 秒冷却后重试。
- **BGM 大小写错误（404）**：Bestdori 剧情 BGM 目录为全小写而 `.mp3` 文件名常为首字母大写（如 `04_nobiri` → `04_Nobiri.mp3`），运行 `node scripts/assets/cli.mjs catalog --resolve-bgm` 可预解析精确文件名。

## 5. Chromium 启动失败或内存崩溃

- **Docker 内启动失败**：Ubuntu 24.04 `apt` 安装的 `chromium` 是 snap 过渡壳，不能在容器内直接运行。请安装完整 Chromium 或 Google Chrome `.deb` 并设置 `BANDORI_CHROME_PATH`。
- **切勿使用 `chromium_headless_shell`**：仅支持完整版 Chromium（`--headless=new`）。
- **Linux `/dev/shm` 不足**：容器默认 `/dev/shm` 常为 `64 MiB`，请设置 `shm_size: 2gb`（`docker-compose.yml` 已配置）；低于 `BANDORI_DEV_SHM_MIN_MB`（默认 `256 MiB`）时会自动附加 `--disable-dev-shm-usage`。
- **低内存主机**：设置 `BANDORI_MEMORY_PROFILE=low`（将 `pboRingSize` 降为 `2`、`workerRecycleExports` 降为 `2`、`browserRecycleExports` 降为 `5`），并按需设置 `BANDORI_MIN_FREE_MEMORY_MB`。

## 6. Live2D 模型或字体缺失 / `.moc3` 报错

- **画面只有胸像占位符**：检查 `cache/sdk/live2d.min.js` 是否存在且可被浏览器加载；确认 `BANDORI_CUBISM2_SDK_PATH` 指向正确路径。
- **`Cubism 4 (.moc3) manifests are not yet supported`**：当前 `live2dResolver.ts` 与 `ensureModelManifest()` 仅支持 Cubism 2.1 `.moc` 模型，遇到 `.moc3` 会主动拦截。
- **缺字或日文假名显示方块**：确认 `cache/fonts/JiangChengYuanTi_500W.ttf` 已放置且 `BANDORI_FONT_PATH` 正确（切勿替换为专有 `OPPOSans-R.ttf`）。

## 7. AI 剧本生成与日文 TTS 预检报错

- **`503 missing_sdk: LLM is not configured`**：同时设置 `BANDORI_LLM_BASE_URL` 与 `BANDORI_LLM_MODEL`（以及对应的 `BANDORI_LLM_API_KEY`）。
- **`JP TTS untranslated` 告警**：某些句子在主翻译 + 单次定向 rescue 后仍含简体字或纯汉字无假名（被 `isJapaneseSpeechText()` 拦截）；不会让接口崩溃，但日志会打印对应 `beatId`，可检查模型指令遵循能力或换用更强翻译模型。
- **配音全为静音 WAV**：宿主 `main.ts` 目前构造 `TtsClient` 时未传入音色表，`tts.provider: "none"` 或 `baseUrl` 为空时会安全退回静音 WAV；若要直连 server-54 Irodori，请确保载荷包含嵌套 `irodori` 对象且 `ref_wav` 为服务端本地可读路径（并注意当前 `TtsClient` 尚未发送 `Authorization` 头）。

## 8. `config.yaml` 配置修改不生效

代码中 `.env` 与进程环境变量同级叠加在 `config.yaml` **之上**。检查 `.env` 是否保留了对应 `BANDORI_*` 非空默认值（如 `BANDORI_HOST=127.0.0.1`、`BANDORI_FPS=30`）；不需要覆盖 `config.yaml` 的项请注释或留空。
