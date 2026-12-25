# 故事文件格式与 GBP 导入

[返回文档总览](README.md) · [返回项目首页](../README.md)

`BandoriTheater` 使用统一的中间表示 **`StoryScript`**（格式标识 `bandori.story-script/1`，Zod 定义见 [src/common/storySchema.ts](../src/common/storySchema.ts)），同时服务 AI 剧本生成、官方 Bestdori GBP 剧本导入、19 条规则 Linter 与无头渲染器。

## 最小完整示例

```json
{
  "format": "bandori.story-script/1",
  "id": "demo-ring-01",
  "title": "排练室的傍晚",
  "language": "cn",
  "meta": {
    "bandIds": [45],
    "era": "modern_s3",
    "source": "manual",
    "allowEnsembleWide": false
  },
  "appearCharacters": [
    { "characterId": 36, "costumeType": "036_casual-2023", "displayName": "灯", "bandId": 45 },
    { "characterId": 37, "costumeType": "037_casual-2023", "displayName": "爱音", "bandId": 45 }
  ],
  "initial": {
    "bgId": "bg01000",
    "bgBundle": "bg/scenario100",
    "bgm": "03_Normal",
    "bgmVolume": 0.4
  },
  "beats": [
    { "id": "b1", "kind": "telop", "text": "RiNG · 排练室", "durationSec": 2.4, "position": "top-left" },
    { "id": "b2", "kind": "layout", "layoutType": 2, "characterId": 36, "sideTo": 3, "blocking": false },
    { "id": "b3", "kind": "layout", "layoutType": 2, "characterId": 37, "sideTo": 7, "blocking": false },
    {
      "id": "b4",
      "kind": "say",
      "speakerId": 36,
      "displayName": "灯",
      "body": "……今天也一起练习吧。",
      "lipSyncMode": 1,
      "motions": [{ "characterId": 36, "motionName": "nnf03", "expressionName": "default", "timingSyncValue": 0 }],
      "closeWindow": false,
      "hideWindowOnStart": false,
      "offscreen": false
    }
  ]
}
```

## 顶层字段与校验不变量

- `format`：固定 `"bandori.story-script/1"`。
- `id`、`title`、`language`（`'cn' | 'jp' | 'en'`，默认 `'cn'`）。
- `meta`：`bandIds[]`、`era`（`'classic' | 'modern_s3' | '2026' | 'custom'`）、`source`（`'ai' | 'gbp_import' | 'manual'`）、`scenarioSceneId?`、`storyType`（默认 `0`）、`targetDurationSec?`、`allowEnsembleWide`（默认 `false`）、`createdAt?`、`prompt?`。
- `appearCharacters[]`：`characterId`、`costumeType`、`displayName?`、`bandId?`、`accentColor?`。
- `initial`：`bgId`、`bgBundle`、`bgm: string | null`（`null` 表示静音，对应官方 `"00_Muon"`）、`bgmVolume`。
- **Schema 跨节拍不变量**：拒绝重复 `beats[].id`、越界 `choice.selectedIndex` 以及不存在的 `choice.options[].targetBeatId`。

## 全部 10 种 `StoryBeat` 速查

| `kind` | 关键字段与用途 |
| --- | --- |
| `say` | `speakerId`、`displayName`、`body`、`lipSyncMode`（`0` 无声 / `1` 正常开口 / `2` 独白闭嘴）、`motions[]`、`voice?`（含 `textOverride` 日文配音、`ttsCaption`、`ttsSpeed`、`ttsSpecialScene`）、`closeWindow`、`hideWindowOnStart`、`inlineSound?`、`offscreen`、`waitAfterSec?` |
| `layout` | `layoutType`（`0` 动作 / `1` 移动 / `2` 登场 / `3` 退场）、`characterId`、`costumeType?`、`sideFrom`、`sideTo`、`sideFromOffsetX`、`sideToOffsetX`、`depthType`（`0` 前排 / `1` 后排）、`moveSpeedType`（`0/1/2`）、`motionName?`、`expressionName?`、`delaySec`、`blocking` |
| `wait` | `durationSec`（阻塞停顿或转场间隔） |
| `effect` | `effectType`（`1..16`）、`stringVal`、`stringValSub`、`animationTriggerName`、`durationSec`、`blocking` |
| `sound` | `channel`（`'bgm' | 'se'`）、`bgm: string | null`、`seBundleName?`、`se?`、`volume`、`durationSec`、`blocking` |
| `titleCard` | `title`、`subtitle?`、`durationSec`、`themeColor?`、`style`（`band` / `chapter` / `black`）。*注：当前国服实机精简 UI 渲染器刻意不绘制全屏标题卡* |
| `telop` | `text`、`subtext?`、`durationSec`（默认 `2.4`）、`position`（`top-left` / `center`） |
| `choice` | `options[]`（`label`、`targetBeatId?`）、`selectedIndex`、`holdSec`、`enterMs`。*注：当前国服实机精简 UI 渲染器刻意不绘制选项丝带* |
| `emotionIcon` | `characterId`、`icon`（`sweat` / `exclaim` / `question` / `heart` / `anger` / `sparkle` / `music` / `gloom` / `idea` / `dots`）、`durationSec`、`offsetX?`、`offsetY?` |
| `camera` | `command`（`Focus` / `Zoom` / `PanV2` / `Track` / `Shake` / `Dolly`）、`durationSec?`（显式 `0` 为硬切）、`ease?`、`noWait?`、`sharpBg?`。**AI 编剧默认禁用；保留供 GBP 导入和手工剧本使用** |

## 乐队、角色与特殊说话人哨兵

- **9 支主流乐队（`BAND_PROFILES`，`src/common/bandori/bands.ts`）**：
  - Poppin'Party（`1`，ID `1–5`）、Afterglow（`2`，`6–10`）、Hello, Happy World!（`3`，`11–15`）、Pastel\*Palettes（`4`，`16–20`）、Roselia（`5`，`21–25`）、RAISE A SUILEN（`18`，`31–35`）、Morfonica（`21`，`26–30`）、MyGO!!!!!（`45`，`36–40`）、Ave Mujica（`46`，`337–341`）。
- **45 位标准角色**：Bestdori ID `1..40` + Ave Mujica `337..341`；GBP 常见 NPC ID `200..299` 可通过 Linter/导入器识别。
- **特殊哨兵**：`speakerId: 0` = NPC / 合唱；`speakerId: 900000`（`DUO_SPEAKER_ID`）= 双人联合台词；`bgm: null` ↔ 官方 `"00_Muon"` 静音。

## 舞台槽位与人数规则

底层坐标支持 9 槽位（核心 5 槽位 `1 Left (0.166)` / `3 LeftInside (0.332)` / `4 Center (0.500)` / `7 RightInside (0.668)` / `5 Right (0.834)`，外延 `0/2/6/8`）：

- **AI 编剧默认策略**：最多同时在场 **2 人** — 单人站 `(4)`，双人站 `(3, 7)`；第 3 人说话前自动安排退场切换。
- **官方 GBP 导入兼容**：保留 `ev346` 等三人同框原始偏移（槽位 `3/4/7` 的 `-95 / 0 / +95` 逻辑 px）。
- **官方亮度**：国服 GBP 实机同台角色保持全亮（`SPEAKER_BRIGHTNESS = 1`, `LISTENER_BRIGHTNESS = 1`），默认不压暗听者。

## 官方 GBP 导入器（`src/common/bandori/gbpImporter.ts`）

`importGbpScenario()` 支持 JSON 字符串、`{ Base: {...} }` 或扁平对象，校验并保留 **19 个已验证 `Base` 键**：`m_GameObject`、`m_Enabled`、`m_Script`、`m_Name`、`scenarioSceneId`、`storyType`、`appearCharacters`、`firstLayout`、`firstBgm`、`firstBackground`、`firstBackgroundBundleName`、`snippets`、`talkData`、`selectableData`、`layoutData`、`specialEffectData`、`soundData`、`needBundleNames`、`includeSoundDataBundleNames`。

### `actionType` 映射

| `actionType` | 语义 | IR 映射 |
| --- | --- | --- |
| `0` | wait | `wait` |
| `1` | talk | `say`（`delay > 0` 时前置 `wait`；整句括号自动强制 `lipSyncMode: 2`；空名牌映射 `"？？？"`） |
| `2` / `4` | layout / motion | `layout` |
| `3` | selectable | 暂不映射为 `choice`，产生告警并跳过 |
| `5` | 预留未观测 | 跳过并告警 |
| `6` | specialEffect | `effect`（保留 `effectType 1..16` 与 `stringVal` / `stringValSub` / `duration` / `animationTriggerName`） |
| `7` | sound | `sound`（若同时包含 BGM 与 SE，拆为两个节拍） |

### 全部 16 种 `specialEffectData` 映射

| `effectType` | 名称 | 默认时长 | 说明 |
| --- | --- | --- | --- |
| `1` / `2` | `blackIn` / `blackOut` | `0.5s` | 黑屏淡入 / 淡出 |
| `3` / `4` | `whiteIn` / `whiteOut` | `0.5s` / `1.0s` | 白屏淡入 / 淡出 |
| `5` / `6` | `shakeScreen` / `shakeWindow` | `0.5s` | 画面抖动 / 对话框抖动 |
| `7` | `changeBackground` | — | `stringVal` = 资源包，`stringValSub` = `bgId` |
| `8` | `telop` | `2.4s` | 地点字幕条（`stringVal`）；导入时保留为 `effectType: 8` |
| `9` / `10` | `flashbackIn` / `flashbackOut` | `0.5s` | 回忆黑边淡入 / 淡出 |
| `11` | `reserved11` | — | 保留原始字段 |
| `12` / `13` / `14` | `transitionClear` / `Reset` / `sceneOverlayReset` | — | 转场与遮罩清理 |
| `15` / `16` | `startEffectPrefab` / `stopEffectPrefab` | — | 预设特效启停 |

> [!NOTE]
> `gbpImporter.ts` 目前按 `characterId` 对 `appearCharacters` 去重，若同一剧集中出现中场换装，当前仅预加载首次出现的服装；如需反向导出 GBP JSON（`POST /api/v1/story/export-gbp`），目前仅在 `apiSchema.ts` 声明了 DTO，尚未实现路由。
