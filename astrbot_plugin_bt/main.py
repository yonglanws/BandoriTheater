"""AstrBot 插件：把聊天指令对接到 BandoriTheater 无头剧情视频宿主。"""

from __future__ import annotations

import asyncio
import importlib
import math
import re
import statistics
import tempfile
import time
from pathlib import Path
from typing import Any

import astrbot.api.message_components as Comp
from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.star import Context, Star

try:
    from astrbot.core.star.filter.command import GreedyStr
except ImportError:

    class GreedyStr(str):  # type: ignore[no-redef]
        """兼容旧版 AstrBot。"""


from .core.client import (
    AI_MODES,
    BandoriHostClient,
    HostError,
    normalize_base_url,
    safe_download_name,
)

PLUGIN_NAME = "astrbot_plugin_bt"
DEFAULT_API_URL = "http://127.0.0.1:9882"
DEFAULT_ETA_SEC = 240.0
STALE_VIDEO_MAX_AGE_SEC = 24 * 3600.0


def _load_star_tools() -> Any:
    for mod_name in ("astrbot.core.star.star_tools", "astrbot.api.star"):
        try:
            mod = importlib.import_module(mod_name)
            tools = getattr(mod, "StarTools", None)
            if tools is not None and hasattr(tools, "get_data_dir"):
                return tools
        except Exception:  # noqa: BLE001
            continue
    return None


_STAR_TOOLS: Any = _load_star_tools()


def _cfg(config: Any, key: str, default: Any) -> Any:
    try:
        val = config.get(key, default)
    except Exception:  # noqa: BLE001
        try:
            val = getattr(config, key, default)
        except Exception:  # noqa: BLE001
            return default
    return default if val is None else val


def _num_cfg(
    config: Any,
    key: str,
    default: float,
    minimum: float,
    maximum: float,
    cast: type = float,
) -> Any:
    raw = _cfg(config, key, default)
    try:
        val = cast(raw)
        if isinstance(val, float) and not math.isfinite(val):
            raise ValueError("non-finite")
    except (TypeError, ValueError, OverflowError):
        val = cast(default)
    return min(maximum, max(minimum, val))


def _as_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        num = int(value)
    except (TypeError, ValueError):
        return default
    return max(0, num)


def _data_dir(context: Context) -> Path:
    """Resolve a persistent plugin data directory without writing into plugin source."""

    candidates: list[Path] = []
    if _STAR_TOOLS is not None:
        get_fn = getattr(_STAR_TOOLS, "get_data_dir", None)
        if callable(get_fn):
            try:
                val = get_fn()
                if val:
                    candidates.append(Path(val))
            except TypeError:
                try:
                    val = get_fn(PLUGIN_NAME)
                    if val:
                        candidates.append(Path(val))
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass

    try:
        get_ctx = getattr(context, "get_data_dir", None)
        if callable(get_ctx):
            val = get_ctx()
            if val:
                candidates.append(Path(val))
    except Exception:  # noqa: BLE001
        pass

    for base in candidates:
        try:
            target = (
                base
                if base.name in {PLUGIN_NAME, "BandoriTheater"}
                else base / PLUGIN_NAME
            )
            resolved = target.resolve()
            resolved.mkdir(parents=True, exist_ok=True)
            return resolved
        except Exception:  # noqa: BLE001
            continue

    # Last-resort fallbacks outside plugin source tree (cwd data/ then OS temp).
    for fallback in (
        (Path.cwd() / "data" / "plugin_data" / PLUGIN_NAME).resolve(),
        (Path(tempfile.gettempdir()) / PLUGIN_NAME).resolve(),
    ):
        try:
            fallback.mkdir(parents=True, exist_ok=True)
            return fallback
        except Exception:  # noqa: BLE001
            continue
    raise RuntimeError("无法创建插件数据目录")


def _extract_prompt(event: Any, prompt_arg: str) -> str:
    fallback = str(prompt_arg or "").strip()
    raw = ""
    try:
        get_msg = getattr(event, "get_message_str", None)
        if callable(get_msg):
            raw = str(get_msg() or "").strip()
    except Exception:  # noqa: BLE001
        raw = ""
    if raw:
        m = re.match(r"^\s*/?bt生成(?:\s+([\s\S]*))?$", raw, re.IGNORECASE)
        if m:
            return (m.group(1) or "").strip()
    return fallback


def _safe_unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


class BandoriTheaterPlugin(Star):
    """BandoriTheater 指令对接插件。"""

    def __init__(self, context: Context, config: AstrBotConfig):
        super().__init__(context)
        self.config = config
        try:
            self.base_url = normalize_base_url(_cfg(config, "bt_api_url", DEFAULT_API_URL))
        except HostError as exc:
            logger.warning("[%s] invalid bt_api_url, using default: %s", PLUGIN_NAME, exc.message)
            self.base_url = normalize_base_url(DEFAULT_API_URL)
        self.api_key = str(_cfg(config, "api_key", "") or "").strip()
        self.story_timeout = float(_num_cfg(config, "story_timeout", 600, 30, 7200))
        self.export_timeout = float(_num_cfg(config, "export_timeout", 1800, 60, 86400))
        self.poll_interval = float(_num_cfg(config, "poll_interval_seconds", 3.0, 0.5, 30))
        self.max_prompt_chars = int(_num_cfg(config, "max_prompt_chars", 500, 20, 10000, int))
        self.max_concurrent = int(
            _num_cfg(config, "max_concurrent_requests", 1, 1, 8, int)
        )
        self.max_queue_size = int(_num_cfg(config, "max_queue_size", 8, 0, 200, int))
        self.user_cooldown_seconds = float(
            _num_cfg(config, "user_cooldown_seconds", 30.0, 0.0, 3600.0)
        )
        raw_mode = str(_cfg(config, "mode", "") or "").strip().lower()
        self.mode: str | None = raw_mode if raw_mode in AI_MODES else None
        self.target_duration_sec = float(
            _num_cfg(config, "target_duration_sec", 0.0, 0.0, 3600.0)
        )
        raw_lang = str(_cfg(config, "default_language", "cn") or "cn").strip().lower()
        self.default_language = raw_lang if raw_lang in {"cn", "jp", "en"} else "cn"

        self._sem = asyncio.Semaphore(self.max_concurrent)
        self._queued_or_running = 0
        self._last_user_submit: dict[str, float] = {}
        self._active_job_ids: set[str] = set()
        self._recent_durations: list[float] = []
        self._terminated = False

        self._data_dir = _data_dir(context)
        self._out_dir = self._data_dir / "videos"
        try:
            self._out_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            logger.warning("[%s] videos dir not ready: %s", PLUGIN_NAME, type(exc).__name__)
        self.host = BandoriHostClient(self.base_url, self.api_key)

    async def terminate(self) -> None:
        if self._terminated:
            return
        self._terminated = True
        for job_id in list(self._active_job_ids):
            await self._best_effort_cancel_remote(job_id)
        self._active_job_ids.clear()
        await self.host.close()

    def _estimate_eta_sec(self) -> float:
        if not self._recent_durations:
            return DEFAULT_ETA_SEC
        return max(30.0, float(statistics.median(self._recent_durations[-10:])))

    @staticmethod
    def _sender_key(event: Any) -> str:
        try:
            get_sender = getattr(event, "get_sender_id", None)
            if callable(get_sender):
                val = str(get_sender() or "").strip()
                if val:
                    return val
        except Exception:  # noqa: BLE001
            pass
        val = str(getattr(event, "unified_msg_origin", "") or "").strip()
        return val or "default"

    async def _best_effort_cancel_remote(self, job_id: str | None) -> None:
        if not job_id:
            return

        async def _do_cancel() -> None:
            try:
                await self.host.cancel_job(job_id)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                pass

        task = asyncio.create_task(_do_cancel())
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=6.0)
        except BaseException:  # noqa: BLE001
            # Never mask original CancelledError / timeout; shielded task finishes in background
            # and handles its own exceptions internally.
            pass

    def _clean_stale_videos(self) -> None:
        try:
            if not self._out_dir.is_dir():
                return
            now = time.time()
            for idx, entry in enumerate(self._out_dir.iterdir()):
                if idx >= 200:
                    break
                try:
                    if entry.is_file() and now - entry.stat().st_mtime > STALE_VIDEO_MAX_AGE_SEC:
                        entry.unlink(missing_ok=True)
                except OSError:
                    continue
        except OSError:
            pass

    async def cmd_status(self, event: AstrMessageEvent):
        try:
            health = await self.host.health()
        except HostError as exc:
            yield event.plain_result(f"BandoriTheater 宿主不可用：{exc.message[:160]}")
            return
        except Exception:  # noqa: BLE001
            logger.exception("[%s] health check failed", PLUGIN_NAME)
            yield event.plain_result("BandoriTheater 宿主不可用：请求异常，请查看插件日志")
            return

        status = str(health.get("status") or "unknown")
        assets = health.get("assets") if isinstance(health.get("assets"), dict) else {}
        llm = health.get("llm") if isinstance(health.get("llm"), dict) else {}
        tts = health.get("tts") if isinstance(health.get("tts"), dict) else {}
        rust = health.get("rustExporter") if isinstance(health.get("rustExporter"), dict) else {}
        rust_pool = health.get("renderPool") if isinstance(health.get("renderPool"), dict) else {}

        active = _as_int(health.get("activeExports"))
        queued = _as_int(health.get("queuedExports"))
        pending = _as_int(health.get("pendingExports"), active + queued)

        authenticated = health.get("authenticated")
        redacted = authenticated is False or (
            "cacheDir" in assets and str(assets.get("cacheDir") or "") == ""
        )

        eta = round(self._estimate_eta_sec())
        title_line = f"BandoriTheater 状态：{status}"
        if redacted:
            title_line += "（未认证脱敏视图）"
        lines = [
            title_line,
            f"在途：{active} | 排队：{queued} | 待执行合计：{pending}",
        ]
        if redacted:
            lines.append("未认证或密钥不匹配，渲染依赖详情已脱敏（请检查插件 api_key）")
        else:
            llm_txt = "已配置" if llm.get("configured") else "未配置"
            tts_provider = str(tts.get("provider") or "none")
            tts_txt = f"{tts_provider}（{'就绪' if tts.get('configured') else '未启用/未就绪'}）"
            rust_mode = str(rust.get("mode") or "unknown")
            rust_txt = f"{rust_mode}（{'可用' if rust.get('available') else '不可用'}）"
            sdk_txt = "就绪" if assets.get("cubism2SdkPresent") else "缺失"
            font_txt = "就绪" if assets.get("fontPresent") else "缺失"
            pool_txt = f"{_as_int(rust_pool.get('busy'))}/{_as_int(rust_pool.get('concurrency'), 1)}"
            lines.append(f"LLM：{llm_txt} | TTS：{tts_txt} | Rust：{rust_txt}")
            lines.append(f"Cubism2 SDK：{sdk_txt} | 字体：{font_txt} | 渲染池：{pool_txt}")
        lines.append(f"预计执行耗时：约 {eta} 秒（不含排队）")
        yield event.plain_result("\n".join(lines))

    async def _execute_task(self, text: str) -> tuple[str, float, Path, int]:
        async with self._sem:
            exec_started = time.monotonic()
            story_resp = await self.host.generate_story(
                text,
                language=self.default_language,
                timeout=self.story_timeout,
                mode=self.mode,
                target_duration_sec=(self.target_duration_sec or None),
            )
            story = story_resp.get("story")
            if not isinstance(story, dict):
                raise HostError("宿主未返回有效剧本")

            diags = story_resp.get("diagnostics")
            has_error_diag = isinstance(diags, list) and any(
                isinstance(d, dict) and str(d.get("severity", "")).upper() == "ERROR"
                for d in diags
            )
            if has_error_diag:
                validation = await self.host.validate_story(story)
                repaired = validation.get("repairedStory") if isinstance(validation, dict) else None
                if isinstance(validation, dict) and validation.get("valid") and isinstance(repaired, dict):
                    story = repaired
                else:
                    first_msg = next(
                        (
                            str(d.get("message"))
                            for d in diags
                            if isinstance(d, dict) and str(d.get("severity", "")).upper() == "ERROR"
                        ),
                        "剧本校验未通过",
                    )
                    raise HostError(f"剧本校验未通过：{first_msg[:120]}", code="validation_failed")

            accepted = await self.host.submit_export(story)
            job_id = str(accepted.get("jobId") or "") if isinstance(accepted, dict) else ""
            if not job_id:
                raise HostError("宿主未返回导出 jobId")

            self._active_job_ids.add(job_id)
            completed = False
            local_path: Path | None = None
            try:
                job = await self.host.wait_for_job(
                    job_id,
                    poll_interval=self.poll_interval,
                    timeout=self.export_timeout,
                )
                if not isinstance(job, dict) or job.get("status") != "completed":
                    err = (job.get("error") if isinstance(job, dict) else None) or (
                        job.get("status") if isinstance(job, dict) else "unknown"
                    )
                    raise HostError(f"视频渲染未完成：{str(err)[:160]}", code="job_not_completed")
                completed = True

                output_file = str(job.get("outputFile") or "").strip() or str(
                    job.get("downloadUrl") or ""
                ).strip()
                if not output_file:
                    raise HostError("导出任务缺少 outputFile")
                local_name = safe_download_name(output_file)
                if not local_name.lower().endswith(".mp4"):
                    local_name = f"{local_name}.mp4"
                self._out_dir.mkdir(parents=True, exist_ok=True)
                local_path = Path(
                    await self.host.download_file(output_file, self._out_dir / local_name)
                )

                warn_count = 0
                diag_url = job.get("diagnosticsUrl")
                if diag_url and hasattr(self.host, "fetch_diagnostics"):
                    try:
                        diag = await self.host.fetch_diagnostics(str(diag_url))
                        warnings = diag.get("warnings") if isinstance(diag, dict) else None
                        if isinstance(warnings, list):
                            warn_count = len(warnings)
                    except Exception:  # noqa: BLE001
                        pass

                elapsed = max(0.0, time.monotonic() - exec_started)
                self._recent_durations.append(elapsed)
                del self._recent_durations[:-20]
                title = str(story.get("title") or "未命名剧情")
                return title, elapsed, local_path, warn_count
            except BaseException:
                if not completed:
                    await self._best_effort_cancel_remote(job_id)
                raise
            finally:
                self._active_job_ids.discard(job_id)

    @filter.command("bt生成")
    async def cmd_generate(self, event: AstrMessageEvent, prompt: GreedyStr = GreedyStr("")):
        text = _extract_prompt(event, str(prompt or ""))
        if not text:
            yield event.plain_result("用法：/bt生成 <场景描述>")
            return
        if len(text) > self.max_prompt_chars:
            yield event.plain_result(f"提示词过长（上限 {self.max_prompt_chars} 字）")
            return

        user_key = self._sender_key(event)
        now = time.monotonic()
        if self.user_cooldown_seconds > 0:
            last = self._last_user_submit.get(user_key)
            if last is not None and now - last < self.user_cooldown_seconds:
                wait_s = max(1, math.ceil(self.user_cooldown_seconds - (now - last)))
                yield event.plain_result(f"操作太频繁啦，请约 {wait_s} 秒后再试")
                return

        capacity = max(1, self.max_concurrent + self.max_queue_size)
        if self._queued_or_running >= capacity:
            yield event.plain_result("当前排队任务已满，请稍后再试")
            return

        self._queued_or_running += 1
        self._last_user_submit[user_key] = now
        reservation_open = True

        def _release_reservation() -> None:
            nonlocal reservation_open
            if reservation_open:
                reservation_open = False
                self._queued_or_running -= 1

        local_path: Path | None = None
        try:
            eta = round(self._estimate_eta_sec())
            # Yield BEFORE acquiring semaphore so slow downstream sends never hold the lock;
            # reservation is still released by `finally` if generator closes at this yield.
            yield event.plain_result(
                f"已受理邦邦剧情任务（预计执行约 {eta} 秒，排队时间另计），生成中……"
            )

            try:
                title, elapsed, local_path, warn_count = await self._execute_task(text)
            finally:
                # Always release queue reservation before producing / yielding the final message.
                _release_reservation()

            warn_suffix = f"，含 {warn_count} 条演出警告" if warn_count else ""
            result = event.chain_result(
                [
                    Comp.Plain(f"《{title}》渲染完成（耗时 {round(elapsed)} 秒）{warn_suffix}"),
                    Comp.Video.fromFileSystem(str(local_path)),
                ]
            )
            self._clean_stale_videos()
            yield result
        except asyncio.CancelledError:
            raise
        except HostError as exc:
            logger.warning("[%s] task failed (%s): %s", PLUGIN_NAME, exc.code, exc.message)
            yield event.plain_result(f"生成失败：{exc.message[:200]}")
        except Exception:  # noqa: BLE001
            logger.exception("[%s] unexpected error", PLUGIN_NAME)
            yield event.plain_result("生成异常，请查看插件日志")
        finally:
            _release_reservation()
            if local_path is not None:
                _safe_unlink(Path(local_path))
                _safe_unlink(Path(str(local_path) + ".part"))
