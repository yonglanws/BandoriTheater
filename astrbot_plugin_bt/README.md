# astrbot_plugin_bt

BandoriTheater 的 AstrBot 聊天机器人对接插件，协议为 `GPL-3.0-only`。

## 指令

- `/bt生成 <场景描述>`：支持多行场景描述；提交剧本生成与视频渲染任务，回传预估耗时与最终 MP4（并附演出警告数摘要）
- `/bt状态`：查询宿主健康、在途/排队导出任务、LLM/TTS/Rust 导出器与 Cubism2 SDK/字体就绪状态

## 安装

将 `astrbot_plugin_bt/` 放入 AstrBot `data/plugins/` 并安装 `requirements.txt`（`httpx>=0.27.0,<1.0`），在插件设置中填写 `bt_api_url`（默认 `http://127.0.0.1:9882`）与可选 `api_key`。

## 配置与可靠性说明

- `mode` 可选 `staged` / `agent` / `single`（留空使用宿主 `ai.pipeline`），`target_duration_sec` 可指定目标时长（`0` 为宿主默认）。
- `max_concurrent_requests` 限制本地同时执行任务数，`max_queue_size` 限制额外排队数，超出后直接拒绝避免无限积压；`user_cooldown_seconds` 限制单用户提交频率。
- 剧本存在 `ERROR` 诊断时自动调用宿主 `/api/v1/story/validate`，仅在修复稿通过校验后采用 `repairedStory` 提交渲染。
- 排队、下载与发送视频均不占用并发信号量（发送前已释放）；任务超时或用户取消时会通过宿主 `/api/v1/jobs/:id/cancel` 尽力取消远端导出，插件卸载（`terminate`）也会取消在途远端任务。
- 成片原子下载（先写 `.part` 再 `os.replace`），投递完成后自动清理本地临时 MP4，并定期清理超过 24 小时的残留视频；运行数据保存在 AstrBot 插件数据目录而非插件源码目录。

## 离线单元测试

在仓库根目录运行（测试只使用标准库 `unittest` 与 `httpx.MockTransport`，临时文件放在 `cache/` 下自动清理）：

```bash
PYTHONDONTWRITEBYTECODE=1 python -B -m unittest discover -s tests/python -v
```
