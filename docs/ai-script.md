# AI 剧本生成与长剧本 Harness

[返回文档总览](README.md) · [返回项目首页](../README.md)

`BandoriTheater` 的 AI 编剧子系统位于 `src/host/ai/` 与 `src/host/rag/`，目标是让大模型生成**台词长度、停顿节奏、动作表情、BGM/SE/背景切换、人物称呼与日文配音**均贴近《BanG Dream! 少女乐团派对！》官方剧本的 `bandori.story-script/1` JSON。

## 基础配置

只需任意 OpenAI 兼容接口（可写入 `config.yaml` 或 `.env`）：

```yaml
ai:
  baseUrl: 'https://api.example.com/v1' # BANDORI_LLM_BASE_URL
  apiKey: ''                            # BANDORI_LLM_API_KEY（仅放 .env）
  model: 'your-model'                   # BANDORI_LLM_MODEL
  fallbackModels: []                    # BANDORI_LLM_FALLBACK_MODELS（逗号分隔）
  pipeline: 'staged'                    # BANDORI_AI_PIPELINE（可被请求体 mode 单次覆盖）
  stageModels: {}                       # BANDORI_LLM_STAGE_MODELS（JSON：stage -> 模型或覆盖对象）
  enablePolish: true                    # BANDORI_AI_ENABLE_POLISH
  enableVoiceDirection: true            # BANDORI_AI_ENABLE_VOICE_DIRECTION
  enableDirectorReview: true            # BANDORI_AI_ENABLE_DIRECTOR_REVIEW
  personaDir: 'personas/bandori'        # BANDORI_PERSONA_DIR（内置 47 张人设卡已生效）
  maxTokens: 16384
  timeoutMs: 180000
  maxRetries: 2

rag:
  enabled: true                         # BANDORI_RAG_ENABLED
  magic: 'BDTH'                         # 固定域魔数（非 PJSK / ONV1）
  embeddingBaseUrl: ''                  # BANDORI_EMBEDDING_BASE_URL（留空回退 ai.baseUrl）
  embeddingModel: 'qwen3-embedding-8b'  # BANDORI_EMBEDDING_MODEL
  embeddingDimensions: 0                # BANDORI_EMBEDDING_DIMENSIONS（0 = 模型默认）
  rerankEnabled: true                   # BANDORI_RAG_RERANK_ENABLED
  rerankBaseUrl: ''                     # BANDORI_RERANK_BASE_URL（留空回退 embeddingBaseUrl -> ai.baseUrl）
  rerankModel: 'bge-reranker-v2-m3'     # BANDORI_RERANK_MODEL
  candidatePool: 32
```

> [!IMPORTANT]
> Embedding / Rerank 端点留空时**并非立即纯词法**：宿主按 `embeddingBaseUrl || ai.baseUrl`、`rerankBaseUrl || embeddingBaseUrl`（再回退 `ai.baseUrl`）解析端点（`src/host/main.ts`），API Key 同理回退。因此只要配置了 `ai.baseUrl`，宿主就会尝试调用该兼容端点的 `/embeddings` 与 `/rerank`；若该网关不提供相应接口或失败熔断，检索会自动降级为 BM25 + CJK 词法（Rerank 失败回退召回排序），不会中断生成。

### 请求管线选择、取消与校验契约

`POST /api/v1/story/generate` 的管线优先级为 **`request.mode` > `config.ai.pipeline` > `'staged'`**（`src/host/main.ts` `buildStoryService`）：

| 实际管线 | 触发条件 | 行为与 `targetDurationSec` |
| --- | --- | --- |
| `single` | `mode: "single"` 或 `ai.pipeline: "single"` | `generateSingleBandoriStory` 单次 LLM 直出剧本；支持 `targetDurationSec`、变体人设上下文与去重/布局兜底 |
| `agent` | `mode: "agent"` 或 `ai.pipeline: "agent"` | `generateAgentBandoriStory` 11 工具循环；仅在 lint 通过（含确定性修复）时允许 finalize，`done` 同样过门禁；支持 `targetDurationSec` |
| `staged`（默认） | 未指定或 `mode: "staged"` | 目录有 `backgrounds` 与 `outfits` 时走 `generateLongBandoriStory`（长剧本 4 阶段 harness），否则走 `generateStagedStory`；两者均接收 `targetDurationSec` |

- **取消与断连**：客户端在响应完成前断开 HTTP 连接时，`server.ts` 通过 `res` `close`（且 `!res.writableEnded`）触发 `AbortSignal`，传入 `generate` / `revise` 的全部 LLM 请求（含 TTS 翻译批次）；取消/断连后不再执行 `rememberStory` 落盘。优雅停机 `llm.abortAll()` 也会中止在途请求。
- **手动校验**：`POST /api/v1/story/validate`（别名 `/story/lint`）返回 `{ valid, diagnostics, repairedDiagnostics?, repairedStory? }`——`diagnostics` 始终是**提交原稿**的 lint 诊断（不会被修复吞掉）；原稿存在 ERROR 时执行确定性修复，`valid` 表示修复稿是否通过，`repairedStory` 为修复后的剧本（原稿已通过时不返回 `repairedStory`）。Zod 不通过时返回 `valid: false`。
- **人设卡（`personaDir` 生效）**：默认 `personas/bandori` 共 47 张卡（45 名角色 + 初中祥子 + 墨提斯变体）。解析时自动清洗聊天媒介/句数上限/禁换行/括号动作描写禁令与 `你不是AI` 元信息句，保留真实 OOC 与角色心理；`parseMarkdownSections` 记录三级标题的 `parentTitles`，`## 安全与防御协议` 本身及 `身份防御`/`注入防御` 子节不进 lore，`核心禁忌` 经片段级清洗后保留角色禁忌。`era: 'jhs'` / 提示词含「初中·白祥」或「墨提斯」时选择对应变体，并贯穿 polish / voice / review / revise / 称呼表。

## 官方语义基线与 `'BDTH'` SQ8 向量检索

### 内置非版权语义字典（`src/host/assets/semantics/`）

从 **144** 部官方 Bestdori 剧本（138 CN + 6 JP，共 `8,186` 条 CN 台词、`345` 条 JP 台词）统计挖掘并随仓库提交（不含台词原文）：

| 文件 | 作用 |
| --- | --- |
| `mined-backgrounds.json` | 186 个背景 ID 的场景标签、时段与地点字幕（`telop`）提示 |
| `mined-bgm.json` | 132 组剧情/歌曲 BGM 情绪与精确大小写 `.mp3` 文件名线索 |
| `mined-se.json` | 133 条官方常见音效语义 |
| `mined-motions.json` | 120 种 Live2D 动作与 29 种表情分布 |
| `official-targets.json` | 官方剧本量化目标：每集台词 P50 `59`（P25–P75：`53–65`）、地点条 P50 `2`、背景切换 P50 `1`、BGM 切换 P50 `2`、音效 P50 `2`、省略号占比 P50 `37.5%`、CN 单句 P50 `19` 字（P95 `42`）、JP 单句 P50 `25` 字（P95 `47`） |

### 构建本地 RAG 索引（`cache/rag/corpus.sq8.bin`）

```bash
# 1. 拉取官方 .asset 剧本到 cache/assets/scenario/
node scripts/assets/cli.mjs fetch-story cn eventstory/event190/ScenarioEvent190-01

# 2. 编译宿主后构建 `'BDTH'` SQ8 连续内存索引（先 build:host 让 build-rag 读到最新 out-host）
npm run build:host
node scripts/assets/build-rag.mjs                  # 词法构建（纯本地，不请求远端 Embedding）
node scripts/assets/build-rag.mjs --embed --out cache/rag/corpus.sq8.bin  # 同时计算向量
```

`build-rag.mjs` 先读取宿主配置再严格解析 CLI（未知参数、缺值、`--out --embed` 这类把下一个旗标当值的情况都会立即非零退出）。支持的旗标：`--out`、`--scenario-dir`、`--persona-dir`、`--lore-dir`（可多次）、`--dialogue-dir`（可多次）、`--dialogue-stride`、`--max-dialogue-chunks-per-char`、`--embed`、`--no-personas`、`--no-directing`。未传 `--out` 时输出路径优先取 `rag.cachePath`，否则为 `<assets.cacheDir>/rag/corpus.sq8.bin`（与宿主 `main.ts` 读取路径一致）；`--embed` 要求 `embeddingBaseUrl || ai.baseUrl` 非空，否则在收集文件前直接报错。场景 chunk ID 带 `${region}:` 前缀并做全局去重，跨区同 ID 不会互相覆盖。

`'BDTH'` 二进制格式（小端序）：16 字节头（魔数 `"BDTH"` + `uint16 version=1` + `uint16 quantType=2` + `uint32 count` + `uint32 dims`）+ `count * 4` 字节 `Float32` 行缩放因子 + `count * dims` 字节 `Int8` 对称量化矩阵 + 可选 UTF-8 记录 JSON。增量向量缓存（`embed-cache.sq8.bin`）为**单文件自包含格式**（内嵌 records，一次 `atomicWriteFile` 落盘，旧 `.index.json` sidecar 仅作遗留清理不再读取），支持陈旧哈希裁剪、断点 checkpoint 复用与维度变化迁移；尾部记录残缺/条数不符、`scale` 非有限负数都会拒绝加载而不误配向量。检索侧要求同维度向量记录的 `metadata.embeddingModel` 与当前 `embeddingClient.model` 一致才启用 dense 命中，否则只用词法。未配置远端 Embedding 或矩阵 `dims=1`（占位全零向量）时，自动无缝回退到确定性 **BM25（`k1=1.2, b=0.75`）+ CJK unigram/bigram** 词法检索。

## 核心生成流水线

### 1. 长剧本 4 阶段 Harness（`src/host/ai/longStory.ts`）

默认参数：`maxScenes`（默认 `6`，范围 `1..8`）、`targetLines`（默认 `56`，范围 `16..130`）、默认乐队 `[45]`（MyGO!!!!!，若无法从提示词推断）、总参演角色上限 `5` 位。

1. **Pass 1 — 规划与理解契约**：拆分场景与 `lineBudget`，生成 `plotBeats`、`backstory`、`knowledgeBoundaries`、`pairwiseAddress`（互称约束）、`quotedLines`、`avoidList`。
2. **Pass 2 — 纯台词写作（`l1..lN`）**：与分镜 ID 彻底隔离，防止 JSON 损坏污染台词质量；若篇幅不足自动触发定向扩写。
3. **Pass 3 — 按行 ID 分镜与真实资产合并**：调用 `catalogSelection.ts` 提供两层语义筛选候选，调用 `assetCache.ensureModelManifest(bundleKey)` 获取**真实服装级** `.mtn`/`.exp.json` 列表，用无歧义 Levenshtein `nearestCanonical` 修正轻微拼写偏差，并按 `l1..lN` 原文合并。
4. **Pass 4 — 官方 Linter + 确定性修复 + 日文 TTS 翻译导演**：执行 `repairStoryScriptDeterministically` 与 19 规则校验，随后调用 `attachJapaneseTtsDirection()` 批量翻译并标注情绪导演参数。

### 2. 基础分阶段流水线（`src/host/ai/staged.ts`）

当目录缺少 `backgrounds` 或 `outfits` 时使用：Stage 1 规划 → Stage 2 确定性资产与选角锁定（含「聊起某人」否定语境屏蔽、显式服装关键词、无 BGM 请求识别）→ Stage 3 范例检索与草稿写作 → Stage 4 确定性修复 + 最多 2 轮仅针对 `ERROR` 的有界 LLM 修复（拒绝丢失 >25% 节拍或未降低错误数的改写）。注意 `staged.ts` 不执行日文 TTS 翻译。

## 舞台人数上限与禁用镜头策略

为了保证画面简洁稳定，AI 编剧默认遵循两项硬约束：

- **最多同时在场 2 人**：`DEFAULT_MAX_ON_STAGE = 2`（`prompts.ts`），`longStory.ts` 硬上限 `MAX_SIMULTANEOUS_ON_STAGE = 2`（单人槽位 `4`，双人槽位 `(3, 7)`）。当第 3 位角色开口说话时，合并器先让已有角色 `layoutType: 3` 退场再入场；缺席角色的心声独白自动标记 `offscreen: true`；新场景 `telop` 前自动给上一场末句补 `closeWindow: true`；并强制 `meta.allowEnsembleWide = false`。
- **AI 生成禁用镜头节拍**：Prompt 显式声明 `Camera (DISABLED)`，固定 `1.0×` 全幅舞台；`staged.ts` 的 `coerceDraftBeat` 与 `longStory.ts` 的 `mergeLongStory` 均不会输出 `kind: "camera"` 节拍（`revise` / `single` / `agent` 合并同样过滤 `camera`）。渲染器仍保留 `CameraController` 以支持官方 GBP 导入和手工剧本。
- **AI 生成禁用浮动表情贴纸**：`longStory` 与 `polish`（`directorReview`）已移除 `emotion` / `emotionIcon` 注入与解析，提示词显式声明贴纸禁用（与 GBP CN 144 集实测零贴纸基线一致）；渲染器与官方 GBP 导入仍支持 `emotionIcon` 节拍。

## 日文 TTS 翻译与情绪导演（`src/host/ai/ttsText.ts`）

中文 `body` 仅用于画面字幕，发给 Irodori-TTS 的配音文本严格放在 `beat.voice.textOverride`：

- **日文安全校验（`isJapaneseSpeechText`）**：拒绝纯中文以及「`你们的歌を…`」等半中半日混杂输出（已移除中日合法常用汉字 `来/点/着/里` 避免误杀），纯标点沉默拍（`……`）放行，纯汉字超过 2 字无假名时拒绝。
- **失败补救**：首次批量翻译（每批 14 句）未通过日文校验的句子会进入单次定向 rescue（每批 8 句）；仍失败的句子记录于 `ttsReport.failedBeatIds` 并输出日志告警。
- **6 种情绪与 caption 净化**：情绪仅限 `平静` / `开心` / `生气` / `伤心` / `害羞` / `惊讶`；`sanitizeTtsCaption()` 剔除干扰参考音色的年龄/性别词并截断至 `96` 字；`specialScene` 占比上限 `15%`（避免过度切换音色情绪）。
- **语速锁**：普通场景 `ttsSpeed` 钳制在 `0.92–1.08`，`specialScene: true` 时放宽到 `0.85–1.18`。

## 19 条官方 Linter 规则（`src/host/ai/bandoriLinter.ts`）

| # | 规则 ID | 默认级别 | 检查内容 |
| --- | --- | --- | --- |
| 1 | `LINE_LEN_JP` | WARN / ERROR | 日语单句 >52 WARN / >75 ERROR；乐奈（38）/ 睦（338）短句角色 >22 WARN |
| 2 | `LINE_LEN_CN` | WARN / ERROR | 中文单句 >42 WARN / >65 ERROR；寡言角色 >18 WARN |
| 3 | `LINE_BREAK_MAX` | WARN / ERROR | 换行 >2 次 ERROR；单行 >26 CN / >28 JP 字符 WARN |
| 4 | `VALID_ASSETS` | ERROR | 角色（含 NPC `200..299` 与 `0`）、背景、BGM、SE、服装有效性 |
| 5 | `VALID_MOTION_EXPR` | ERROR | 动作/表情必须位于目标服装模型的真实清单内 |
| 6 | `SPEAKER_VISIBLE` | ERROR | `lipSyncMode: 1` 说话人必须仍在场（跳过双人、`offscreen: true` 与空镜） |
| 7 | `STAGE_CROWDING` | ERROR / WARN | 超过 `maxOnStage`（Linter 独立默认 3，AI 调用传入 2）或 3 人未带 ±50 偏移 |
| 8 | `MOTION_CONSEC_DEDUP` | WARN | 同角色连续重复非 `idle` 动作 |
| 9 | `EXPR_DEFAULTS_OK` | INFO | 记录 `default` 表情占比（官方约 89.7% 烘培在 `.mtn` 内，不作为错误） |
| 10 | `NO_ZERO_GAP_ACTION` | ERROR | 阻塞淡入淡出/换背景（`effectType` 1–4、7）或阻塞位移（`layoutType === 1 && blocking !== false`）后接台词须留足够 `wait` |
| 11 | `MONOLOGUE_LIPSYNC` | ERROR / WARN | 括号独白须用 `lipSyncMode: 2`；`mode: 0` 不得带语音；无声 NPC 建议 `mode: 0` |
| 12 | `SCENE_PACING` | WARN | 长集（≥40 句）缺地点条 / BGM 切换 / 关窗停顿，或单背景 >45 句 |
| 13 | `ERA_MOTION_TONE` | WARN | MyGO/Ave Mujica 或紧张纪元下 `nnf*`/`sad*`/`serious*` 动作占比 <20% |
| 14 | `VOICE_PRONOUN_JP` | WARN | 日语第一/第二人称及口吻漂移 |
| 15 | `VOICE_HONORIFICS` | WARN | 角色间固定称呼与敬称漂移 |
| 16 | `BANDORI_RHYTHM` | INFO | ≥40 句长集缺省略号（<15%）、反应节拍或 `closeWindow` |
| 17 | `DUO_SENTINEL` | ERROR / WARN | 双人名牌须用 `900000`、≥3 人合唱须用 `0`；双人缺双动作 WARN |
| 18 | `MIDLINE_MOTION_SAFETY` | WARN | 句中动作 `delaySec >= estimatedVoiceSec - 0.5` |
| 19 | `BOUNDS_SELECTABLE` | ERROR | `choice.selectedIndex` 越界或 `targetBeatId` 不存在 |

`repairStoryScriptDeterministically()` 可无副作用自动修复初始资产、动作映射、零间隔 `wait`、选项越界、独白 `lipSyncMode`、多余换行、双人/合唱哨兵及连续动作去重，但**不会**自动改动舞台拥挤度或离场说话人。
