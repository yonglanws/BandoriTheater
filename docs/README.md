# 文档总览

[返回项目首页](../README.md)

这里按你当前想做的事把文档分了类。仓库遵循 **GNU GPL v3.0 (`GPL-3.0-only`)** 开源，不提交任何专有 Live2D SDK、专有字体或游戏媒体，但内置了从 144 部官方 Bestdori 剧本挖掘的非版权语义字典，配置好 LLM 和自备 SDK/字体后即可完成资源目录同步、剧本生成与渲染验证。

## 按场景选文档

### 我是第一次部署 / 想先跑起来

1. 看 [首页三分钟上手](../README.md#三分钟上手) 或 [Docker 部署](../README.md#docker-部署) 完成安装和自备 SDK/字体放置。
2. 需要调整端口、并发、GPU 预设、环境变量、`.env` 覆盖顺序或安全加固，看 [部署指南](deployment.md)。
3. 遇到 `503 missing_sdk`、无后缀 `GET` API 返回 HTML、Chromium 启动失败或字体缺失，看 [故障排除](troubleshooting.md)。

### 我想用 AI 生成邦多利风格剧本

配置 `BANDORI_LLM_*` 后，调用 `POST /api/v1/story/generate` 即可触发多场长剧本 Harness（`longStory.ts`）或基础分阶段流水线（`staged.ts`）。关于语义 RAG（`'BDTH'`）、双人同屏上限、禁用镜头策略、日文 TTS 翻译与 19 条官方 Linter 规则，看 [AI 剧本生成与长剧本 Harness](ai-script.md)。

### 我想了解素材抓取、跨包 Live2D 与 TTS

关于 Bestdori 礼貌限速、区域回退、SPA HTML 兜底拦截、`*_general` 跨包解析、Ave Mujica（`bandId: 46`）覆盖层、`scripts/assets/cli.mjs` 子命令及 Irodori / GPT-SoVITS 配置，看 [Bestdori 资源获取与缓存](assets.md)。

### 我要对接 API 或编写/导入剧本 JSON

- 接口路由、请求/响应 DTO、鉴权、限流、SSE、WebSocket `/bridge/*` 与当前未注册接口说明，看 [API 参考](api.md)。
- `bandori.story-script/1` 结构、10 种 `StoryBeat`、舞台坐标与 19 键官方 GBP 导入映射，看 [故事文件格式与 GBP 导入](story-format.md)。

### 我想研究 Live2D 演出、画质编码或二次开发

- 60 Hz 虚拟时钟、Cubism 2.1 `beforeModelUpdate` 驱动细节、GBP CN 实测 UI tokens、WebGL2 BT.709 PBO 管线与 Rust 7-crate 工作区，看 [导出管线与 Live2D 渲染](export-modes.md)。
- 整体模块边界、数据流与请求时序 Mermaid 图，看 [系统架构指南](architecture.md)。
- 目录结构、构建/检查/测试命令、CI 工作流与已知待办，看 [开发与验证](development.md)。

## 文档清单

| 文档 | 内容 |
| --- | --- |
| [系统架构指南](architecture.md) | 整体架构 Mermaid 图、模块边界、AI 编剧与渲染/导出数据流、当前接线状态 |
| [API 参考](api.md) | 全部 `/api/v1` 路由、已实现 vs 契约预留差异、鉴权/限流/CORS、SSE 与 `/bridge/*` |
| [AI 剧本生成与长剧本 Harness](ai-script.md) | LLM/RAG 配置、`BDTH` 索引、4 阶段长剧本管线、双人同屏、日文 TTS 翻译与 19 条 Linter |
| [Bestdori 资源获取与缓存](assets.md) | Bestdori 客户端、跨包 Live2D 解析、Ave Mujica 覆盖层、目录/语义字典、CLI 与 TTS |
| [故事文件格式与 GBP 导入](story-format.md) | 最小完整 `StoryScript` 示例、10 种 `StoryBeat`、19 键 GBP 导入与 16 种特效 |
| [导出管线与 Live2D 渲染](export-modes.md) | `VirtualClock`、Cubism 2.1 驱动、实测 UI tokens、BT.709 PBO、Rust 7-crate 工作区与编码 |
| [部署指南](deployment.md) | 自备 SDK/字体、Docker 部署、全量 `BANDORI_*` 环境变量表、预设与安全提示 |
| [故障排除](troubleshooting.md) | 按症状快速定位常见报错与当前版本已知缺陷 |
| [开发与验证](development.md) | 源码结构、构建/测试命令、CI 门禁、已知待办与 GPLv3/清洁室规范 |
| [第三方声明](../THIRD_PARTY_NOTICES.md) | GPLv3 开源依赖、部署者自备组件与只读研究参考 |

## 历史调研与审查归档

- `docs/research/`（`00-blueprint.md` 至 `05-bandori-official-story-grammar.md`）：项目立项阶段对 SekaiTheater、NotesTheater、`webgal-mygo`、Bestdori Live2D 与官方剧本语法的行为规范调研笔记（仅记录行为规范，不复制异协议源码）。
- `docs/review/`（`01-official-story-parity-audit.md`、`02-code-and-feature-review.md`）：早期阶段对 54 部官方剧本与代码质量的审查快照。**注意**：其中关于 UI 外观（如全屏标题卡、选项丝带、听者压暗）和部分文件状态的描述早于后续国服 UI 重写与双人上限改动，当前行为请以本目录正式文档与源码为准。

## 配置与格式的最终依据

- [config.example.yaml](../config.example.yaml)：完整 YAML 配置样例及注释
- [.env.example](../.env.example)：完整环境变量模板
- [src/common/configSchema.ts](../src/common/configSchema.ts)：Zod 配置默认值、预设与 60 项细粒度 `BANDORI_*` 映射
- [src/common/apiSchema.ts](../src/common/apiSchema.ts)：REST + SSE DTO 与路由常量
- [src/common/storySchema.ts](../src/common/storySchema.ts)：`bandori.story-script/1` 的 Zod 校验规则
- [src/host/config/loader.ts](../src/host/config/loader.ts)：YAML、`.env`、预设与环境变量合并逻辑

> [!NOTE]
> 代码实际加载顺序为 **细粒度 `BANDORI_*` env（含 `.env` 注入值）> 预设（`BANDORI_GPU_PROFILE` / `BANDORI_MEMORY_PROFILE`）> `config.yaml` > Zod 默认值**，即 `.env` 中非空变量会覆盖 `config.yaml` 中对应项。详见 [部署指南](deployment.md#环境变量覆盖表)。
