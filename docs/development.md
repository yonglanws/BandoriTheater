# 开发与验证

[返回文档总览](README.md) · [返回项目首页](../README.md)

## 源码结构

```text
BandoriTheater/
├── src/
│   ├── common/                  # 共享 Zod 契约、DTO、配置映射、bridge 协议、60 Hz timing
│   │   └── bandori/             # 9 乐队、45 标准角色、19 键官方 GBP 导入器
│   ├── host/
│   │   ├── main.ts              # 宿主入口与优雅停机
│   │   ├── api/                 # Express 5 路由、鉴权、限流、SSE 环、WS 桥接
│   │   ├── config/              # YAML + .env + 预设 + BANDORI_* 加载器
│   │   ├── assets/              # Bestdori 客户端、缓存、Live2D 跨包解析、Ave Mujica 覆盖层
│   │   │   └── semantics/       # 从 144 部官方剧本挖掘的非版权语义字典 JSON
│   │   ├── rag/                 # 'BDTH' SQ8 连续内存索引 + BM25/CJK 回退 + GBP 切片
│   │   ├── ai/                  # staged / longStory / catalogSelection / ttsText / 19 规则 Linter
│   │   ├── tts/                 # GPT-SoVITS / Irodori 客户端、前瞻管线、bangOneshotRegistry
│   │   ├── pool/                # Direct Chromium 启动器与内存护栏 Worker 池
│   │   └── export/              # FFmpeg 4 层 BT.709、rustExporter、segmentCoordinator（待补 adapter.ts）
│   └── renderer/
│       ├── main.ts / player.ts  # 渲染器入口与剧本播放器
│       ├── engine/              # VirtualClock 60 Hz + WebGL2 BT.709 I420/NV12 PBO
│       ├── live2d/              # Cubism 2.1 动态运行时 + 5 槽位舞台数学
│       ├── camera/              # 平滑运镜控制器（GBP / 手工剧本保留）
│       ├── effects/             # 16 种 GBP 特效与情绪图标矢量规范
│       ├── ui/ & theme/         # GBP CN 实测 DOM/SVG 叠加层与 CSS 令牌
│       └── capture/             # 原生定时器备份、SDK 懒加载、WS 桥接客户端
├── native/bandori-export-rs/    # Rust 2024 7-crate 工作区（core/media/pipe/audio/bridge/cli/napi）
├── scripts/assets/              # cli.mjs（资源抓取）与 build-rag.mjs（构建 BDTH 索引）
├── tests/unit/                  # Vitest 单元测试（9 个测试文件 + fixtures）
└── docs/                        # 正式文档 + research/ 调研归档 + review/ 审查快照
```

## 构建与检查

在仓库根目录执行（Windows PowerShell 请使用 `npm.cmd` / `npx.cmd`）：

```bash
# 类型检查（宿主 + 渲染器；测试文件单独检查）
npm run typecheck
npm run typecheck:test

# 代码规范与格式
npm run lint
npm run format:check

# 构建（前端渲染器 + Node 宿主 + Rust 原生工作区）
npm run build:web
npm run build:host
cargo build --release --manifest-path native/bandori-export-rs/Cargo.toml
```

*(注：`package.json` 的 `build`、`build:rust` 与 `verify:contracts` 引用了尚未创建的辅助脚本，目前请分别调用上述真实命令。)*

## 自动化测试

```bash
# TypeScript 单元测试（Vitest）
npm test

# Rust 7-crate workspace 单元测试
npm run test:rust

# 同时跑全量测试
npm run test:all
```

GitHub Actions 工作流（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）在 `ubuntu-24.04` 上并行运行两组门禁：

- **Node 24**：`npm ci` → `npm run typecheck` → `npx eslint --max-warnings=0 .` → `npx prettier --check .` → `npx vitest run` → `npm run build:web && npm run build:host`
- **Rust 1.98**：`cargo test --manifest-path native/bandori-export-rs/Cargo.toml`

## 后续演进方向

- **P1**：打通 WebGL2 BT.709 离屏渲染与 DOM 叠加层合成（替换当前 `Page.captureScreenshot` 管道），进一步提升 CPU/GPU 渲染吞吐量；并按剧本长度接入 `segmentCoordinator.ts` 多 Browser 并行分段。
- **P1**：在 `gbpImporter.ts` 中保留并预加载同一剧集内的中场换装服装包；扩展 `story.get` 支持可选清理策略。
- **P2**：在 `src/host/main.ts` 中补接 `agent` / `single` AI 管线模式切换，并在 `adapter.ts` 接入 `rustExporter.mixWav`（MP3 先解码或扩展 Symphonia）实现全链路 Rust 混音。

## 开源协议与清洁室原则

- 本项目全部自有源码（含 Node/TS 与 Rust 7-crate 工作区）采用 **[GNU GPL v3.0 (`GPL-3.0-only`)](../LICENSE)** 许可；详见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
- **严禁提交** `cache/`、`output/`、`dist/`、`out-host/`、`target/`、`*.node`、`.env`、`config.yaml`、`live2d*.min.js`、`*.ttf`、`*.otf`、`OPPOSans-R`、`.moc*`、`.mtn`、`.asset`、`.mp3`、`.wav`、`.mp4` 及任何密钥。
- `docs/research/` 仅记录行为规范分析，开发与 PR 提交不得从非兼容协议项目中直接复制源码。
