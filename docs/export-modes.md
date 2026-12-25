# 导出管线、Live2D 渲染与性能调优

[返回文档总览](README.md) · [返回项目首页](../README.md)

本文档汇总 `BandoriTheater` 的 60 Hz 确定性时钟、Cubism 2.1 Live2D 驱动细节、国服实测 UI 规范、WebGL2 BT.709 PBO 采集与 7-crate Rust 导出工作区。

## 60 Hz 确定性时钟（`src/renderer/engine/virtualClock.ts`）

- 逻辑时间轴固定 `60 Hz`（`VIRTUAL_FRAME_MS = 1000 / 60`），`nowMs` 取 `storyMillis(frame)` 保证 `30` 步精确等于 `500 ms`。
- 定时器使用按 `(dueFrame, seq)` 排序的二叉最小堆，惰性取消；单帧最多触发 `SAME_FRAME_TIMER_CAP = 1024` 个回调，防止死循环卡死渲染。
- `stepAsync()` 通过复用的 `MessageChannel` 让出宏任务（规避 `setTimeout(0)` 的 ~4 ms 钳制），保障合成器与 PBO fence 顺利推进。
- 视频输出帧率可选 `24 / 25 / 30 / 60`（默认 `30 fps`），虚拟时钟始终保持 `60 Hz`。

## Live2D Cubism 2.1 运行时细节（`src/renderer/live2d/live2dRuntime.ts`）

- **按需动态加载**：先检测 `window.Live2D`，确认加载后再动态 `import('pixi-live2d-display-lipsyncpatch/cubism2')`（避免 SDK 缺失时模块作用域直接报错）。`window.Live2DCubismCore` 独立探测（预留未来 `.moc3`）。均缺失时退化为清洁室胸像占位符，保证无头测试安全运行。
- **`UtSystem` 时钟锁定**：Monkey-patch 全局 `UtSystem.getUserTimeMSec = () => Math.round(live2dVirtualNowMs)`，防止慢速软渲染下动作按真实挂钟被快进吞帧。
- **60 Hz 子步进**：`internalModel.update(dt)` 钳制 `totalDt` 到 `[0, 200] ms`，按 `1000/60` 拆分子步推进。
- **`0.72×` 慢速播放与终帧保持**：`DEFAULT_MOTION_SPEED = 0.72`，`shouldRequestIdleMotion = () => false`；非 `idle` 动作设 `setLoop(false)` 与 `getDurationMSec = () => -1`，通过 `WeakMap` 记录起始时间并钳制在 `realDurationMs - 40`，确保角色自然停在动作终帧而不瞬间弹回或重复抽动。
- **平滑过渡**：非 `idle` 动作 `fadeIn >= 1100 ms`、`idle` `fadeIn >= 1400 ms`、`fadeOut` 默认 `1000 ms`；切换动作不调用 `stopAllMotions()`，实现自然 crossfade。
- **Cubism 2 表达式混合模式**：`fadeIn/Out = 650 ms`，严格按表达式定义区分 `mult`（`1 + (val - 1) * weight`）、`set`（线性插值）与 `add`（叠加）。
- **`beforeModelUpdate` 口型与眨眼**：
  - `lipSyncMode: 1` 按攻击速率 `0.38` / 释放速率 `0.18` 平滑开合口型；`0` 与 `2`（内心独白）强制闭嘴 `0`。
  - 自动眨眼周期 `3000–6000 ms`、单次 `160 ms`、确定性 Mulberry32 种子 `(characterId * 2654435761) >>> 0`；当表达式/动作已将眼睛闭合至 `<= 0.35` 时跳过眨眼覆盖，保留 `sad01` 等情绪眼型。
  - 确定性呼吸周期 `3200–4200 ms`。
- **人物进退场渐显渐隐**：`beginFadeIn` 默认 `280 ms`（ease-out cubic），`beginFadeOut` 默认 `240 ms`（ease-in quad）。
- **国服实测 UI 规范（`src/renderer/theme/tokens.ts`）**：
  - 主题 `gbp-cn-1`，统一官方粉 **`#FF3B76`**，对话框白色半透明 `rgba(255, 255, 255, 0.89)`（1080p 下宽 `1580`、高 `184`、距底 `42`、圆角 `26`、字号 `40` / 行高 `56`）。
  - 斜角名牌高 `64`、`border: 3px` 白色描边、流星装饰（`METEOR_MOTIF` 48° 斜切）。
  - 地点字幕条（`effectType: 8`）宽 `660`、高 `64`、倾斜 `-1.4deg`、淡入淡出各 `320 ms`。
  - 打字机默认 `92 ms/char`；回忆黑边高 `74 px`（1080p）/ `49 px`（720p）。
  - **刻意排除**全屏标题卡、倾斜选项丝带、AUTO 按钮等非纯净视频元素。

> [!NOTE]
> 渲染器仍保留 `src/renderer/camera/cameraController.ts`（`Focus / Zoom / PanV2 / Track / Shake / Dolly`，`Focus distance: 0` 会重置 `x/y/zoomMul`），供官方 GBP 导入与手工剧本使用；AI 编剧默认不输出任何镜头节拍。此外，`layoutType === 1`（`move`）在当前 `player.ts` 中暂为瞬移而非按 `moveSpeedType` 缓动滑动。

## WebGL2 BT.709 打包采集（`src/renderer/engine/gpuYuv420.ts`）

- 同上下文 WebGL2 着色器直接将 RGBA 转换为 **BT.709 限幅范围（TV range）** 打包格式（Y `16..235`、U/V `16..240`，`kr=0.2126, kg=0.7152, kb=0.0722`，色度先做 `2×2` RGB 均值）：
  - 输出 FBO 尺寸 `(floor(W/4), floor(H*3/2))`（RGBA8），单次 `readPixels` 即得到 FFmpeg rawvideo 精确字节流。
  - **I420** 要求 `W % 8 === 0 && H % 4 === 0`；**NV12** 要求 `W % 4 === 0 && H % 2 === 0`。
- **异步 PBO 环**：槽位数 `clampPboRingSize` 范围 `2..4`（默认 `4`）；入队时仅调用一次 `fenceSync` + `gl.flush()`；等待阶段用 `MessageChannel` 轮询 `clientWaitSync(fence, 0, 0)` 最多 `1000` 次（**绝不再次 `gl.flush()`** 以防 ANGLE-Vulkan 饿死 fence），超时后单次 `1 ms` 阻塞兜底。
- **四层 BT.709 防护（`src/host/export/ffmpeg.ts`）**：① WebGL 着色器 TV 矩阵；② rawvideo 输入/输出均带 `-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv`；③ 滤镜链强制 `setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709` 置于 `scale=` 之前（规避 FFmpeg 7.0.2 回归）；④ 封装注入 `h264_metadata` / `hevc_metadata` VUI BSF（`video_full_range_flag=0`）。

## Direct Chromium 与 7-crate Rust 工作区

### 浏览器池（`src/host/pool/`）

- **HTTP-only DevTools**：直接拉起完整 Chromium 并通过 `PUT /json/new?` / `GET /json/close/<id>` 控制，彻底绕过 Playwright `Network.enable` 引发的二进制 WS base64 编码开销。发现顺序：`BANDORI_CHROME_PATH` → Playwright 缓存 `chromium-*`（绝不使用 `chromium_headless_shell`）→ 系统 Chrome → Edge → Chromium。
- **`/dev/shm` 单一阈值**：仅在 Linux 上当总量 `< render.devShmMinMb`（默认 `256 MiB`）或 `statfs` 失败时追加 `--disable-dev-shm-usage`。
- **内存护栏与回收**：Linux 取 `/proc/meminfo` `MemAvailable` 与 cgroup v1/v2 可用额度的较小值；默认 `workerRecycleExports: 5`、`browserRecycleExports: 30`。

### 原生 Rust 2024 工作区（`native/bandori-export-rs/`）

7 个 crate（`rust-version = "1.98"`, `edition = "2024"`, `resolver = "3"`, `license = "GPL-3.0-only"`）：

- `bandori-core`：BT.709 常量、错误码、故事规划与分段切分（`MIN_SEGMENT_FRAMES = 900`, `GOP_FRAMES = 240`）
- `bandori-media`：FFmpeg 探测、编码器参数、滤镜链与 `concat-mix` 合流
- `bandori-pipe`：原始帧有界会话、中止与回收管理
- `bandori-audio`：WAV 读写、多轨混音、闪避（ducking）与口型包络提取
- `bandori-bridge`：`/bridge/*` 帧协议解析与令牌鉴权
- `bandori-cli`：命令行后端 `bandori-export-rs`（单行 JSON stdout，协议版本 `1`，默认超时 `120 s`）
- `bandori-napi`：可选 Node-API 插件 `bandori-export-napi.node`

`src/host/export/rustExporter.ts` 按 **`napi` → `cli` → `none`（JS FFmpeg）** 逐级回退。

### 编码器与分段并发

- 默认 **`crf: 30`**、`codec: "h264"`、`encoder: "auto"`；QSV/VAAPI/AMF 自动选用 `nv12`，其余使用 `yuv420p`；所有 HEVC 输出自动附带 `-tag:v hvc1`。
  - **QSV**：`veryfast -async_depth 4 [-low_power 1] -global_quality crf`
  - **VAAPI**：`-rc_mode CQP -qp crf`（默认 `/dev/dri/renderD128`）
  - **NVENC**：`p4 -rc vbr -cq crf -b:v 0`
  - **AMF**：`-rc cqp -qp_i/-qp_p`
  - **libx264**：`veryfast -x264-params aq-mode=3:deblock=2,2:rc-lookahead=20`
  - **libx265**：`medium` + `log-level=error` + `hvc1`
- **并行分段门禁（`segmentCoordinator.ts`）**：需同时满足 `totalFrames >= 1800`、`exportJobs > 1`、`useRustExporter !== false`、内存护栏通过、`idleWorkers >= 2`、`floor(idleWorkers / (1 + queuedPeers)) >= 2` 及 `snippetCount >= 4`（若提供）。

> [!NOTE]
> `src/host/export/adapter.ts` 已完整打通 `POST /api/v1/export` → Bestdori 资产物化 → Irodori / GPT-SoVITS TTS 配音与 RMS 口型对齐 → Direct Chromium 渲染（完整 WebGL Live2D + CSS/SVG 对话框 UI）→ FFmpeg 4 层 BT.709 编码与 BGM/SE/TTS 混流。已实测通过 `1,259` 帧（`41.97s`）`1920×1080` `30fps` `yuv420p(tv, bt709)` + `48 kHz` 双声道 AAC（`-18.1 dB mean / -1.9 dB max`）。
