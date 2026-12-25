# Bestdori 资源获取与缓存

[返回文档总览](README.md) · [返回项目首页](../README.md)

仓库不提交任何受版权保护的游戏媒体。所有 Live2D 模型、背景、BGM、SE 与官方剧本均在运行时按需从 [Bestdori](https://bestdori.com/) 礼貌拉取到已忽略的 `cache/` 目录，并经过路径安全、SPA 兜底拦截与文件魔数（magic-byte）校验。

## Bestdori 客户端策略（`src/host/assets/bestdoriClient.ts`）

- **URL 规则**：
  - API：`/api/{path}`
  - Explorer 索引：`_info.json` 与分包 `{bundle}.json`
  - 媒体资源：`/assets/{region}/{bundlePath}_rip/{fileName}`（`_rip` 后缀为必需项，所有分段经 `pathSafety.ts` 校验与 URI 编码）
- **区域回退链**：默认 `cn → jp → en → tw → kr`（`kr` 置于最后，因其已冻结在 MyGO/Ave Mujica 之前）。
- **SPA 兜底拦截**：Bestdori 对不存在或漏写 `_rip` 的路径会返回 `200 text/html`。`assertNotSpaFallback()` 会检查 MIME（`text/html` / `application/xhtml+xml`）并嗅探前 128 字节是否含 `<!doctype html` / `<html`，一旦命中抛出 `SpaFallbackError`（**不重试、不计入熔断**）。
- **HTTP 状态与熔断**：
  - `429`、`5xx`、网络错误与超时（默认 `30_000 ms`）：可重试（最多 `maxRetries: 4`，指数退避 `min(30_000, round(500 * 2^attempt + rand*250))`，尊重 `Retry-After`）并计入熔断器。
  - **其余非 2xx（含 `403`、`404`、`410`）**：视为资源不可用/缺失，**不重试且 `breaker: false` 不触发熔断**。
  - 熔断器默认连续 `5` 次熔断级失败后打开 `60_000 ms`。
- **礼貌限速**：令牌桶 + 信号量，默认 `minIntervalMs: 200`（≤5 req/s）、`maxConcurrent: 3`、突发容量 `min(6, max(1, ceil(1000 / minIntervalMs)))`（默认 `5`）。

## 缓存完整性与 Magic-Byte 校验（`src/host/assets/assetCache.ts`）

| 资源类型 | 路径规则 | 校验规则 |
| --- | --- | --- |
| Live2D 模型 | `buildData.asset` + 依赖贴图/动作/表情 | `.moc` 需匹配 `moc\x0b`（Cubism 2.1），拒绝 `MOC3`；写完 `.complete.json` 并镜像 `{catalogDir}/models/{bundleKey}.json` |
| 背景图 | `bg{ID}` → `bg/scenario{floor(n/10)}`（缩略图 `story/bg/background{floor(n/100)}`） | 校验 8 字节 PNG 签名 `89 50 4E 47 0D 0A 1A 0A`；官方背景为 `1024×1024` 变形压缩 PNG，渲染器自动还原为 `16:9` |
| 剧情 / 歌曲 BGM | 剧情 `sound/scenario/bgm/{lowercase}` → `{ExactCase}.mp3`；歌曲 `sound/bgmNNN` | 校验 `ID3` 头或 MPEG 帧同步 `0xFF >=0xE0` |
| 音效（SE） | `{seBundleName}:{seName}` | 校验 MP3 magic bytes |
| 官方剧本 | `ensureScenario(region, pathKey)`（单区域固定） | 去空白后以 `{` 开头并可解析为非数组 JSON 对象 |

所有缓存命中均会复检魔数，损坏时自动重拉；写盘使用 `atomicFs.ts` 原子临时文件 + 重命名；所有路径分段经 `pathSafety.ts` 拦截 `..`、盘符、反斜杠、控制字符与超长分段（>255）。

## 跨包 Live2D 解析与 `.moc3` 守卫（`src/host/assets/live2dResolver.ts`）

Bestdori 的大量角色服装包不重复存放公共贴图或动作，而是跨包引用 `*_general` 包：

- **`_general` 推导**：例如 `337_casual-2023` → `['337_general']`；`bili_036_...` → `['bili_036_general', '036_general']`。
- **候选包优先级**：`buildData` 引用包 → 推导的 `_general` 包 → 服装包本身（去重）。动作/表情分组优先选取服装包内实际存在的文件，再退回 `buildData` 公共引用。
- **相对路径合成**：生成的 `model.synthesized.json` 使用相对 POSIX 路径（如 `../036_general/texture_00.png`），直接兼容 PixiJS / Cubism 2.1 加载器。
- **跨区域救援**：主服装包锁定命中的区域，但共享 `_general` 文件缺失时允许向 `regionFallback` 其余区域兜底补拉。
- **`ensureModelManifest(bundleKey)`**：仅拉取 `buildData.asset`（与可选 explorer 列表），**不下载 `.moc` 或贴图**，快速镜像真实动作/表情列表到 `cache/catalog/models/{bundleKey}.json` 供 AI 编剧使用。若检测到 `model.fileName` 以 `.moc3` 结尾，立即抛出 `InvalidAssetBytesError`（当前运行时仅支持 Cubism 2.1 `.moc`）。

## Ave Mujica 覆盖层（`src/host/assets/aveMujicaOverlay.ts`）

Bestdori 的 `characters/all.5.json` 与 `costumes/all.5.json` 尚未完整收录 **Ave Mujica（`bandId: 46`，`#881144`，默认区域 `jp`）**。`applyAveMujicaOverlay()` 以**非破坏、只追加（push-only）**方式补齐以下资源（上游一旦收录同名条目，自动以上游为准）：

| 角色 ID | 名称 | 代表色 | 默认服装包 | 覆盖包数 |
| --- | --- | --- | --- | --- |
| `337` | 三角初华（Uika） | `#BB9955` | `337_casual-2023` | 6 服装 + `337_general` |
| `338` | 若叶睦（Mutsumi） | `#779977` | `338_casual-2023` | 4 服装 + `338_general` |
| `339` | 八幡海铃（Umiri） | `#335566` | `339_casual-2023` | 4 服装 + `339_general` |
| `340` | 祐天寺若麦（Nyamu） | `#AA4477` | `340_casual-2023` | 2 服装 + `340_general` |
| `341` | 丰川祥子（Sakiko） | `#7799CC` | `341_casual-2023` | 5 服装 + `341_general` |

总计补齐 **5** 个 `_general` 包与 **21** 个服装包（含校服、常服、`event_297_story_01`、`sumimi` 与初中校服等）。

## 目录构建与语义字典（`catalogBuilder.ts` & `semanticsLoader.ts`）

`buildCatalog()` 合并 Bestdori `bands/all.{1,5}`、`characters/all.{5,1}`、`costumes/all.{5,1}`、`songs/all.{5,1}` 与前两个区域的 `_info.json` 索引，排除 NPC `335`/`336` 及 `>=1000`（保留 `601` 奥泽美咲映射至 `015_general`），输出以下文件到 `cache/catalog/`：

- `bands.json`、`characters.json`、`outfits.json`、`backgrounds.json`、`bgm.json`（强制保留 `00_muon` 静音哨兵）、`se.json`（默认上限扫描 250 个 SE 包）、`summary.json`（统计 `models/` 目录下镜像文件数）。
- 本机已实测同步结果：`bands: 117`、`characters: 46`、`outfits: 2,809`、`backgrounds: 1,252`、`bgm: 1,235`、`se: 1,072`。

`loadDefaultCatalogSemantics()` 加载 `src/host/assets/semantics/` 下的挖掘 JSON 并叠加人工精选覆盖：

- **BGM**：若键含大写字母且未显式指定 `exactFileName`，自动推导为 `${key}.mp3`，并同时建立原键与小写键索引；叠加 `17` 条核心精选语义时保留已挖掘的 `exactFileName`。
- **SE**：以 `30` 条常用语义打底，按精确键 `bundle:se` 叠加挖掘结果。
- **背景**：叠加 `7` 条核心修正（如将 `bg00064` 标注为「黑屏转场（慎选）」、`bg01000` 为「RiNG 排练室」、修正 `bg00065` 为「江户川乐器店」）。

## 离线预拉取 CLI（`scripts/assets/cli.mjs`）

运行前需先执行 `npm run build:host`（脚本从 `out-host/host/assets/index.js` 导入）。全局选项：`--cache <dir>`（默认 `cache/assets`）、`--catalog-dir <dir>`（默认 `cache/catalog`）、`--help`。

```bash
# 同步目录并解析 BGM 精确大小写文件名（支持隐藏开关 --resolve-bgm）
node scripts/assets/cli.mjs catalog --resolve-bgm

# 预拉取 Live2D 模型（自动拉取 _general 依赖与写入 models/*.json）
node scripts/assets/cli.mjs fetch-model 036_casual-2023

# 预拉取背景图
node scripts/assets/cli.mjs fetch-bg bg00001

# 预拉取剧情 BGM（支持裸名 / scenario:<key> / song:bgmNNN）
node scripts/assets/cli.mjs fetch-audio bgm 03_normal
node scripts/assets/cli.mjs fetch-audio bgm song:bgm001

# 预拉取音效（格式 <seBundleName>:<seName>）
node scripts/assets/cli.mjs fetch-audio se event257:SE_DOOR_HOME_OPEN

# 按单区域拉取官方 GBP .asset 剧本
node scripts/assets/cli.mjs fetch-story cn eventstory/event190/ScenarioEvent190-01
```

## TTS 语音合成与 `bangOneshotRegistry`

配置项：`tts.provider`（`none` / `gpt-sovits` / `irodori`，默认 `none`）、`baseUrl`、`apiKey`、`concurrency`（默认 `4`；`gpt-sovits` 运行时强制封顶 `2`）、`lookahead`（默认 `4`，管线内钳制 `≥1`）、`timbreLockMode`（`normal` / `off`）。

- **`irodori`（server-54 嵌套载荷）**：调用 `POST {baseUrl}/v1/audio/speech`，顶层 `{ model: "irodori-tts", input, response_format: "wav", speed }`，参考音色与情绪参数嵌套在 `irodori` 对象内：`{ ref_wav, ref_wavs?, lora_adapter?, caption, speaker_kv_scale, speaker_kv_min_t: 0.9, num_steps?, cfg_scale_speaker?, cfg_scale_caption?, cfg_scale_text? }`（注：发送的是服务端本地路径 `ref_wav`，非上传音频字节；当 `config.tts.apiKey` 非空时自动附带 `Authorization: Bearer` 请求头）。
- **`gpt-sovits`**：调用 `POST {baseUrl}/tts`，携带 `text`、`text_lang: "ja"`、`ref_audio_path`、`prompt_text`、`prompt_lang`、`media_type: "wav"`、`streaming_mode: false`、`speed_factor`。
- **`none` 与兜底静音**：未配置或重试失败时 `synthesize()` 永不抛错，而是返回有效 48 kHz 16-bit 单声道静音 WAV（时长 `clamp(0.35 + chars * 0.11, 0.5, 30)` 秒）。
- **`bangOneshotRegistry.ts`**：映射角色 ID `1..35` 到罗马音目录与 6 个常见艺名别名（`Misaki`、`CHU²`、`LAYER`、`LOCK`、`MASKING`、`PAREO`），默认配方 `main120_cap7`（`numSteps: 24, cfgScaleSpeaker: 7, cfgScaleCaption: 3, cfgScaleText: 3`）。设置 `BANDORI_TTS_ONESHOT_CONFIG`（或 `tts.oneshotConfigPath`）后，宿主 `main.ts` 启动时会自动加载并注入 `TtsClient` 与导出适配器 `adapter.ts`。
- **缓存与跳过规则**：缓存至 `<cacheDir>/tts/{sha256[:32]}.wav`；`TtsPipeline` 自动跳过 `lipSyncMode === 0`（无声）、`lipSyncMode === 2`（内心独白旁路）、空文本与非语言拍。
